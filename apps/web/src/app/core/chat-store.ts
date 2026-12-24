import { Injectable, computed, inject, signal } from '@angular/core';
import { Observable, Subscription } from 'rxjs';
import {
  MAX_CHAT_IMAGE_COUNT,
  MAX_CHAT_TOTAL_IMAGE_BYTES,
  type ChatEvent,
  type ChatRunStatus,
  type ConversationListItem,
  type Model,
  type ProposalCard,
  type SearchHit,
  type ToolCallChip,
} from '@contracts';

import { CHAT_API, ChatApiError } from './chat-api';
import type { ChatImageAttachment, ChatMessage } from './chat-message';
import { imageDataUrlBytes } from './image-attachments';

/**
 * Holds an *explicit* model choice only — nothing else ever writes it.
 *
 * The key is deliberately not the old `oc-model`. That one was written on
 * every load with whatever model had been resolved, default included, so a
 * browser that had ever opened the app carried an id indistinguishable from
 * a deliberate pick, and it beat the preferred default forever. There is no
 * way to tell those two apart after the fact, so the old key is abandoned
 * (and cleared): everyone falls back to the default once, and from then on
 * only a real choice is stored.
 */
const MODEL_STORAGE_KEY = 'chatty-model-choice';
const LEGACY_MODEL_STORAGE_KEY = 'oc-model';
const ACTIVE_RUN_STORAGE_KEY = 'chatty-active-chat-run';
const RUN_POLL_INTERVAL_MS = 1_000;
const MAX_MISSING_RUN_POLLS = 5;

interface ActiveChatRun {
  requestId: string;
  conversationId: string | null;
  cancelling: boolean;
  terminal: ChatRunStatus | null;
  errorMessage: string | null;
}

/**
 * What a first-time visitor gets, before they have ever picked a model.
 * Without it the default was models[0] — whatever the upstream /models call
 * happened to list first, which is nobody's decision and changes when the
 * provider reorders its catalogue.
 *
 * Only a preference: if the id is not in the live list it falls through to
 * the first available model, so a retired id degrades instead of breaking.
 * Once the user picks anything, their stored choice wins for good.
 */
const PREFERRED_DEFAULT_MODEL_ID = 'mistralai/mistral-5-flash';

/**
 * Signal-based store for the chat feature: conversation list, active
 * conversation's messages, and the in-flight streaming buffer. Provided at
 * the `ChatShell` component level (not `providedIn: 'root'`) so it shares
 * that element injector with the `CHAT_API` token — a root-provided service
 * would be constructed against the root injector and couldn't see a
 * component-level provider. See `chat/chat-shell.ts`.
 */
@Injectable()
export class ChatStore {
  private readonly api = inject(CHAT_API);

  readonly models = signal<Model[]>([]);
  readonly selectedModelId = signal<string>('');

  readonly conversations = signal<ConversationListItem[]>([]);
  /** Keyset cursor for the next page of the conversation list; null when exhausted. */
  readonly conversationsCursor = signal<string | null>(null);
  /** True while the next page is in flight; load-more double-fire guard. */
  readonly isLoadingMore = signal(false);
  readonly hasMoreConversations = computed(() => this.conversationsCursor() !== null);
  readonly activeConversationId = signal<string | null>(null);
  readonly isLoadingConversation = signal(false);

  /** Raw text of the search input; drives everything below. */
  readonly searchQuery = signal('');
  /** Hits for the last fired search; empty when idle. */
  readonly searchHits = signal<SearchHit[]>([]);
  readonly searchError = signal<string | null>(null);
  readonly isSearching = signal(false);
  /** True while a non-empty query is in the box — the sidebar swaps lists on it. */
  readonly isSearchActive = computed(() => this.searchQuery().trim() !== '');

  readonly messages = signal<ChatMessage[]>([]);
  readonly streamingText = signal('');
  readonly isStreaming = signal(false);
  /** Chips for the tool calls made so far this exchange, in call order. */
  readonly streamingToolCalls = signal<ToolCallChip[]>([]);
  /** True while the model's reasoning is streaming and no visible text has arrived yet. */
  readonly streamingThinking = signal(false);

  readonly error = signal<string | null>(null);

  /** Proposal ids with a confirm/discard in flight, so a card can't be double-tapped. */
  private readonly proposalBusy = signal<ReadonlySet<string>>(new Set());

  /**
   * Proposals in this conversation still waiting on a decision. Derived from
   * the messages already loaded — no fetch, because chat only ever shows one
   * conversation and this count is about the cards on this screen. Today is
   * what counts them across all conversations.
   */
  readonly pendingProposalCount = computed(() => {
    const chips = [
      ...this.messages().flatMap((msg) => msg.toolCalls ?? []),
      ...this.streamingToolCalls(),
    ];
    return chips.filter((chip) => chip.proposal?.confirmable).length;
  });

  /**
   * The line shown under the thread while a response is in flight, or null
   * when there is nothing to say.
   *
   * There used to be no indicator at all for most of an exchange: the only
   * one was "Thinking…", gated on a `thinking` event having arrived with no
   * text yet, and the first delta cleared it for good. That left three
   * stretches where the screen was simply still — before the first event,
   * between tool rounds once text had already streamed, and for any model
   * whose upstream sends no reasoning frames at all. From the outside those
   * are indistinguishable from a hung request.
   *
   * A running tool chip carries its own spinner and its own label
   * ("Searching…", "Reading…"), so this yields to it rather than stacking a
   * second indicator underneath.
   */
  readonly activityLabel = computed<string | null>(() => {
    if (!this.isStreaming()) {
      return null;
    }
    if (this.streamingToolCalls().some((chip) => chip.status === 'running')) {
      return null;
    }
    return this.streamingThinking() ? 'Thinking…' : 'Working…';
  });

  private streamSub?: Subscription;
  private activeRun: ActiveChatRun | null = null;
  private resumeSub?: Subscription;
  private resumeTimer: ReturnType<typeof setTimeout> | undefined;
  private resumeInFlight = false;
  private runSequence = 0;
  private missingRunPolls = 0;
  private cancelInFlight = false;
  private restoreSub?: Subscription;

  /** Debounce timer for the sidebar search (B4). */
  private searchTimer: ReturnType<typeof setTimeout> | undefined;
  /** Monotonic id of the latest search input — stale responses are dropped. */
  private searchSequence = 0;

  constructor() {
    this.activeRun = readActiveRun();
    if (this.activeRun) {
      const run = this.activeRun;
      const conversationId = run.conversationId;
      this.activeConversationId.set(conversationId);
      this.isStreaming.set(true);
      if (conversationId) {
        this.restoreSub = this.api.getConversation(conversationId).subscribe({
          next: (detail) => {
            if (
              this.activeRun?.requestId === run.requestId &&
              this.activeConversationId() === conversationId &&
              this.isStreaming()
            ) {
              this.messages.set(detail.messages);
            }
          },
          error: () => undefined,
        });
      }
    }
    this.loadModels();
    this.loadConversations();
  }

  loadModels(): void {
    this.api.listModels().subscribe({
      next: (models) => {
        this.models.set(models);
        removeLocalStorage(LEGACY_MODEL_STORAGE_KEY);
        const chosen = readLocalStorage(MODEL_STORAGE_KEY);
        const has = (id: string | null) => !!id && models.some((m) => m.id === id);
        // Nothing is written back here: resolving a default is not a choice,
        // and storing it would turn it into one on the next load.
        this.selectedModelId.set(
          has(chosen)
            ? chosen!
            : has(PREFERRED_DEFAULT_MODEL_ID)
              ? PREFERRED_DEFAULT_MODEL_ID
              : (models[0]?.id ?? ''),
        );
      },
      error: () => this.error.set('Failed to load models.'),
    });
  }

  selectModel(id: string): void {
    this.selectedModelId.set(id);
    writeLocalStorage(MODEL_STORAGE_KEY, id);
  }

  loadConversations(): void {
    // Page-1 reset: replaces the list rather than appending. `done` calls
    // this to refresh ordering, so a user who scrolled deep is snapped back
    // to the first page — accepted for v1.
    this.api.listConversationPage().subscribe({
      next: (page) => {
        this.conversations.set(page.items);
        this.conversationsCursor.set(page.nextCursor);
      },
      error: () => this.error.set('Failed to load conversations.'),
    });
  }

  /** Appends the next page via the stored cursor (A4). */
  loadMoreConversations(): void {
    const cursor = this.conversationsCursor();
    if (this.isLoadingMore() || cursor === null) {
      return;
    }
    this.isLoadingMore.set(true);
    this.api.listConversationPage(cursor).subscribe({
      next: (page) => {
        // A page-1 refresh can race an in-flight load-more and push the
        // same row into both lists; @for track would throw on duplicate
        // ids, so appends filter what's already shown.
        this.conversations.update((list) => {
          const seen = new Set(list.map((c) => c.id));
          return [...list, ...page.items.filter((c) => !seen.has(c.id))];
        });
        this.conversationsCursor.set(page.nextCursor);
        this.isLoadingMore.set(false);
      },
      error: () => {
        this.isLoadingMore.set(false);
        this.error.set('Failed to load more conversations.');
      },
    });
  }

  selectConversation(id: string): void {
    if (id === this.activeConversationId() && !this.isStreaming()) {
      return;
    }
    this.restoreSub?.unsubscribe();
    this.restoreSub = undefined;
    this.cancelStreaming();
    this.activeConversationId.set(id);
    this.isLoadingConversation.set(true);
    this.error.set(null);
    this.api.getConversation(id).subscribe({
      next: (detail) => {
        this.messages.set(detail.messages);
        this.isLoadingConversation.set(false);
      },
      error: () => {
        this.isLoadingConversation.set(false);
        this.error.set('Failed to load that conversation.');
      },
    });
  }

  /**
   * The sidebar search input, debounced ~300ms: typing resets the timer,
   * a quiet stretch fires the query. New input clears stale hits; an emptied
   * box returns to the conversation list immediately — no request.
   */
  onSearchInput(query: string): void {
    const sequence = ++this.searchSequence;
    this.searchQuery.set(query);
    this.searchHits.set([]);
    this.searchError.set(null);
    if (this.searchTimer !== undefined) {
      clearTimeout(this.searchTimer);
    }
    const trimmed = query.trim();
    if (!trimmed) {
      this.isSearching.set(false);
      return;
    }
    this.isSearching.set(true);
    this.searchTimer = setTimeout(() => this.runSearch(trimmed, sequence), 300);
  }

  /** Clears the search and returns to the conversation list. */
  clearSearch(): void {
    ++this.searchSequence;
    if (this.searchTimer !== undefined) {
      clearTimeout(this.searchTimer);
    }
    this.searchQuery.set('');
    this.searchHits.set([]);
    this.searchError.set(null);
    this.isSearching.set(false);
  }

  private runSearch(query: string, sequence: number): void {
    this.api.search(query).subscribe({
      next: (hits) => {
        // The query may have changed (or been cleared) while this was in
        // flight — only the newest search may write its results.
        if (sequence !== this.searchSequence || query !== this.searchQuery().trim()) {
          return;
        }
        this.searchHits.set(hits);
        this.searchError.set(null);
        this.isSearching.set(false);
      },
      error: () => {
        if (sequence !== this.searchSequence || query !== this.searchQuery().trim()) {
          return;
        }
        this.isSearching.set(false);
        this.searchError.set('Search is unavailable or still indexing. Please try again later.');
      },
    });
  }

  newConversation(): void {
    this.restoreSub?.unsubscribe();
    this.restoreSub = undefined;
    this.cancelStreaming();
    this.activeConversationId.set(null);
    this.messages.set([]);
    this.streamingText.set('');
    this.error.set(null);
  }

  deleteConversation(id: string): void {
    this.api.deleteConversation(id).subscribe({
      next: () => {
        this.conversations.update((list) => list.filter((c) => c.id !== id));
        if (this.activeConversationId() === id) {
          this.newConversation();
        }
      },
      error: () => this.error.set('Failed to delete that conversation.'),
    });
  }

  send(content: string, images: readonly ChatImageAttachment[] = []): boolean {
    const trimmed = content.trim();
    const modelId = this.selectedModelId();
    const snapshot = images.map((image) => ({ ...image }));
    if ((!trimmed && snapshot.length === 0) || this.isStreaming() || !modelId) {
      return false;
    }
    if (snapshot.length > MAX_CHAT_IMAGE_COUNT) {
      this.error.set(`You can attach up to ${MAX_CHAT_IMAGE_COUNT} images.`);
      return false;
    }
    if (
      snapshot.reduce((total, image) => total + imageDataUrlBytes(image.dataUrl), 0) >
      MAX_CHAT_TOTAL_IMAGE_BYTES
    ) {
      this.error.set('Images must be at most 10 MB in total.');
      return false;
    }
    const selectedModel = this.models().find((model) => model.id === modelId);
    if (snapshot.length > 0 && selectedModel?.imageCapable !== true) {
      this.error.set(
        `Images are not supported by ${selectedModel?.label ?? modelId}. Remove the images or choose a compatible model.`,
      );
      return false;
    }
    this.detachStreaming();
    const requestId = crypto.randomUUID();
    this.activeRun = {
      requestId,
      conversationId: this.activeConversationId(),
      cancelling: false,
      terminal: null,
      errorMessage: null,
    };
    writeActiveRun(this.activeRun);
    this.missingRunPolls = 0;
    this.error.set(null);

    this.clearLocalImages();
    const userMessage: ChatMessage = {
      id: `local-${Date.now()}`,
      role: 'user',
      content: trimmed,
      createdAt: new Date().toISOString(),
      finishReason: null,
      ...(snapshot.length > 0 ? { imageCount: snapshot.length, localImages: snapshot } : {}),
    };
    this.messages.update((msgs) => [...msgs, userMessage]);
    this.streamingText.set('');
    this.streamingToolCalls.set([]);
    this.streamingThinking.set(false);
    this.isStreaming.set(true);

    this.streamSub = this.api
      .sendChat({
        conversationId: this.activeConversationId() ?? undefined,
        model: modelId,
        content: trimmed,
        requestId,
        ...(snapshot.length > 0 ? { images: snapshot.map((image) => image.dataUrl) } : {}),
      })
      .subscribe({
        next: (event) => this.handleEvent(event),
        error: (error: unknown) => this.handleStreamError(error),
        complete: () => {
          if (this.isStreaming()) {
            this.handleStreamInterruption();
          }
        },
      });
    return true;
  }

  detachStreaming(): void {
    this.stopAsyncWork();
  }

  resumeStreaming(): void {
    const run = this.activeRun;
    if (!run) {
      return;
    }
    if (run.cancelling) {
      this.cancelStreaming();
      return;
    }
    this.detachStreaming();
    const sequence = this.runSequence;
    this.isStreaming.set(true);
    this.error.set(null);
    if (run.terminal) {
      this.resolveRun(run.terminal, sequence);
      return;
    }
    this.pollRun(run.requestId, sequence);
  }

  private handleStreamError(error: unknown): void {
    if (error instanceof ChatApiError && error.status >= 400 && error.status < 500) {
      this.failStream(error);
      return;
    }
    this.handleStreamInterruption();
  }

  private handleStreamInterruption(): void {
    if (!this.activeRun) {
      this.failStream();
      return;
    }
    this.resumeStreaming();
  }

  private pollRun(requestId: string, sequence: number): void {
    if (!this.isCurrentRun(requestId, sequence) || this.resumeInFlight) {
      return;
    }
    this.resumeInFlight = true;
    this.resumeSub = this.api.getChatRun(requestId).subscribe({
      next: (status) => {
        this.resumeInFlight = false;
        if (!this.isCurrentRun(requestId, sequence)) {
          return;
        }
        if (!status) {
          if (this.missingRunPolls < MAX_MISSING_RUN_POLLS) {
            this.missingRunPolls += 1;
            this.scheduleResume(requestId);
          } else {
            const run = this.activeRun;
            if (run) {
              this.activeRun = {
                ...run,
                cancelling: true,
                errorMessage: 'Something went wrong sending that message. Please try again.',
              };
              writeActiveRun(this.activeRun);
            }
            this.cancelStreaming();
          }
          return;
        }
        this.missingRunPolls = 0;
        this.updateActiveConversation(status.conversationId);
        if (status.status === 'running') {
          this.scheduleResume(requestId);
          return;
        }
        this.resolveRun(status, sequence);
      },
      error: () => {
        this.resumeInFlight = false;
        if (this.isCurrentRun(requestId, sequence)) {
          this.scheduleResume(requestId);
        }
      },
    });
  }

  private resolveRun(status: ChatRunStatus, sequence: number): void {
    const requestId = status.requestId;
    if (this.activeRun?.requestId === requestId) {
      this.activeRun = { ...this.activeRun, terminal: status };
      writeActiveRun(this.activeRun);
    }
    if (!status.conversationId) {
      this.discardUnconfirmedImageMessage();
      this.clearLocalImages();
      this.acknowledgeAndClear(requestId, () => {
        this.resetStreaming();
        if (status.status === 'error') {
          this.error.set(
            status.message ?? 'Something went wrong sending that message. Please try again.',
          );
        }
      });
      return;
    }

    this.resumeInFlight = true;
    this.resumeSub = this.api.getConversation(status.conversationId, requestId).subscribe({
      next: (detail) => {
        this.resumeInFlight = false;
        if (!this.isCurrentRun(requestId, sequence)) {
          return;
        }
        this.acknowledgeAndClear(requestId, () => {
          this.activeConversationId.set(detail.id);
          this.messages.set(detail.messages);
          this.resetStreaming();
          if (status.status === 'error' && status.message) {
            this.error.set(status.message);
          }
          this.loadConversations();
        });
      },
      error: () => {
        this.resumeInFlight = false;
        if (this.isCurrentRun(requestId, sequence)) {
          this.scheduleResume(requestId);
        }
      },
    });
  }

  private acknowledgeAndClear(requestId: string, complete: () => void): void {
    if (this.activeRun?.requestId !== requestId) {
      return;
    }
    this.stopAsyncWork();
    this.resumeInFlight = true;
    this.resumeSub = this.api.acknowledgeChatRun(requestId).subscribe({
      next: () => {
        this.resumeInFlight = false;
        if (this.activeRun?.requestId !== requestId) {
          return;
        }
        this.clearActiveRun();
        complete();
      },
      error: () => {
        this.resumeInFlight = false;
        if (this.activeRun?.requestId === requestId) {
          this.scheduleResume(requestId);
        }
      },
    });
  }

  private updateActiveConversation(conversationId: string | null): void {
    if (!conversationId) {
      return;
    }
    if (this.activeRun) {
      this.activeRun = { ...this.activeRun, conversationId };
      writeActiveRun(this.activeRun);
    }
    this.activeConversationId.set(conversationId);
  }

  private scheduleResume(requestId: string): void {
    if (this.resumeTimer !== undefined) {
      clearTimeout(this.resumeTimer);
    }
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = undefined;
      if (this.activeRun?.requestId === requestId) {
        this.resumeStreaming();
      }
    }, RUN_POLL_INTERVAL_MS);
  }

  private isCurrentRun(requestId: string, sequence: number): boolean {
    return this.activeRun?.requestId === requestId && this.runSequence === sequence;
  }

  private stopAsyncWork(): void {
    this.runSequence += 1;
    this.streamSub?.unsubscribe();
    this.streamSub = undefined;
    this.resumeSub?.unsubscribe();
    this.resumeSub = undefined;
    this.resumeInFlight = false;
    if (this.resumeTimer !== undefined) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = undefined;
    }
  }

  private clearActiveRun(): void {
    this.restoreSub?.unsubscribe();
    this.restoreSub = undefined;
    this.stopAsyncWork();
    this.cancelInFlight = false;
    this.activeRun = null;
    removeActiveRun();
  }

  private discardUnconfirmedImageMessage(): void {
    if (this.activeRun?.conversationId) {
      return;
    }
    this.messages.update((msgs) => {
      const last = msgs.at(-1);
      return last?.role === 'user' && last.imageCount && last.id.startsWith('local-')
        ? msgs.slice(0, -1)
        : msgs;
    });
  }

  private clearLocalImages(): void {
    this.messages.update((msgs) =>
      msgs.map((message) =>
        message.localImages ? { ...message, localImages: undefined } : message,
      ),
    );
  }

  private resetStreaming(): void {
    this.clearLocalImages();
    this.isStreaming.set(false);
    this.streamingText.set('');
    this.streamingToolCalls.set([]);
    this.streamingThinking.set(false);
  }

  private failStream(error?: unknown): void {
    this.discardUnconfirmedImageMessage();
    this.clearActiveRun();
    this.resetStreaming();
    this.error.set(
      error instanceof Error && error.message
        ? error.message
        : 'Something went wrong sending that message. Please try again.',
    );
  }

  cancelStreaming(): void {
    const run = this.activeRun;
    if (!run) {
      this.resetStreaming();
      return;
    }
    if (this.cancelInFlight) {
      return;
    }
    const requestId = run.requestId;
    this.detachStreaming();
    this.activeRun = { ...run, cancelling: true };
    writeActiveRun(this.activeRun);
    this.isStreaming.set(true);
    this.cancelInFlight = true;
    this.api.cancelChatRun(requestId).subscribe({
      next: () => {
        this.cancelInFlight = false;
        if (this.activeRun?.requestId === requestId) {
          const errorMessage = this.activeRun.errorMessage;
          this.discardUnconfirmedImageMessage();
          this.clearActiveRun();
          this.resetStreaming();
          this.error.set(errorMessage);
        }
      },
      error: () => {
        this.cancelInFlight = false;
        if (this.activeRun?.requestId === requestId) {
          this.error.set('Failed to stop the response on the server. Retrying.');
          this.scheduleResume(requestId);
        }
      },
    });
  }

  isProposalBusy(id: string): boolean {
    return this.proposalBusy().has(id);
  }

  confirmProposal(id: string): void {
    this.runProposalAction(id, this.api.confirmProposal(id));
  }

  discardProposal(id: string): void {
    this.runProposalAction(id, this.api.discardProposal(id));
  }

  /**
   * The server returns the whole updated card, and it is written straight
   * back over the old one — the client never guesses what the new status is.
   */
  private runProposalAction(id: string, action: Observable<ProposalCard>): void {
    if (this.isProposalBusy(id)) {
      return;
    }
    this.setProposalBusy(id, true);
    this.error.set(null);
    action.subscribe({
      next: (card) => {
        this.setProposalBusy(id, false);
        this.applyProposal(card);
      },
      error: (err: unknown) => {
        this.setProposalBusy(id, false);
        // The API port already unwrapped the server's message for these two
        // calls — "reconnect Google" is the whole point of the 409.
        this.error.set((err as Error)?.message ?? 'That could not be completed. Please try again.');
      },
    });
  }

  private setProposalBusy(id: string, busy: boolean): void {
    this.proposalBusy.update((ids) => {
      const next = new Set(ids);
      if (busy) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  }

  private applyProposal(card: ProposalCard): void {
    const replace = (chips: ToolCallChip[]): ToolCallChip[] =>
      chips.map((chip) => (chip.proposal?.id === card.id ? { ...chip, proposal: card } : chip));

    this.messages.update((msgs) =>
      msgs.map((msg) =>
        msg.toolCalls?.some((chip) => chip.proposal?.id === card.id)
          ? { ...msg, toolCalls: replace(msg.toolCalls) }
          : msg,
      ),
    );
    this.streamingToolCalls.update(replace);
  }

  private handleEvent(event: ChatEvent): void {
    switch (event.type) {
      case 'meta': {
        const isNewConversation = this.activeConversationId() === null;
        this.updateActiveConversation(event.conversationId);
        if (isNewConversation) {
          this.loadConversations();
        }
        break;
      }
      case 'delta':
        this.streamingText.update((text) => text + event.text);
        this.streamingThinking.set(false);
        break;
      case 'thinking':
        this.streamingThinking.set(true);
        break;
      case 'tool':
        this.streamingToolCalls.update((chips) => {
          const index = chips.findIndex((c) => c.callId === event.chip.callId);
          if (index === -1) {
            return [...chips, event.chip];
          }
          const next = [...chips];
          next[index] = event.chip;
          return next;
        });
        break;
      case 'done': {
        const run = this.activeRun;
        if (!run) {
          this.failStream();
          break;
        }
        this.resolveRun(
          {
            requestId: run.requestId,
            status: 'done',
            conversationId: run.conversationId,
            message: null,
          },
          this.runSequence,
        );
        break;
      }
      case 'error': {
        const run = this.activeRun;
        if (!run) {
          this.failStream();
          break;
        }
        this.resolveRun(
          {
            requestId: run.requestId,
            status: 'error',
            conversationId: run.conversationId,
            message: event.message,
          },
          this.runSequence,
        );
        break;
      }
      default:
        // Unknown future event type — ignored, not thrown on.
        break;
    }
  }
}

function readActiveRun(): ActiveChatRun | null {
  try {
    const raw = sessionStorage.getItem(ACTIVE_RUN_STORAGE_KEY);
    if (!raw) {
      return null;
    }
    const value = JSON.parse(raw) as Partial<ActiveChatRun>;
    if (
      typeof value.requestId === 'string' &&
      (value.conversationId === null || typeof value.conversationId === 'string')
    ) {
      return {
        requestId: value.requestId,
        conversationId: value.conversationId,
        cancelling: value.cancelling === true,
        terminal: value.terminal ?? null,
        errorMessage: value.errorMessage ?? null,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeActiveRun(run: ActiveChatRun): void {
  try {
    sessionStorage.setItem(ACTIVE_RUN_STORAGE_KEY, JSON.stringify(run));
  } catch {
    return;
  }
}

function removeActiveRun(): void {
  try {
    sessionStorage.removeItem(ACTIVE_RUN_STORAGE_KEY);
  } catch {
    return;
  }
}

function readLocalStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeLocalStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Storage unavailable (private mode, disabled, etc.) — non-fatal.
  }
}

function removeLocalStorage(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Storage unavailable (private mode, disabled, etc.) — non-fatal.
  }
}
