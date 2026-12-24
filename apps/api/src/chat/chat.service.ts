import { Inject, Injectable, Logger } from '@nestjs/common';
import type {
  ChatEvent,
  ChatRequest,
  ToolCallChip,
  ToolName,
} from '@contracts/chat';
import type { UsageService } from '@contracts/usage-service';
import { CONVERSATION_STORE, ConversationStore } from './conversation-store';
import { USAGE_SERVICE } from './in-memory-usage-service';
import { isWebSearchEnabled } from './tool-capable-models';
import { OpenrouterService } from '../openrouter/openrouter.service';
import { OpenrouterUpstreamError } from '../openrouter/openrouter-client.types';
import type { OpenrouterMessage } from '../openrouter/openrouter-client.types';
import {
  TOOL_RUNTIME,
  ToolRuntime,
  type ToolActor,
} from '../tools/tool-runtime';
import { MAX_TOOL_ROUNDS, ToolBudget } from '../tools/tool-budget';
import { TaskListsService } from '../tasks/task-lists.service';

/** `Searching…` / `Reading…` / `Preparing…` — the real label arrives with the result. */
function provisionalLabel(name: string): string {
  if (name === 'web_search') {
    return 'Searching…';
  }
  if (name === 'web_fetch') {
    return 'Reading…';
  }
  if (
    name === 'create_calendar_event' ||
    name === 'create_task' ||
    name === 'send_email'
  ) {
    return 'Preparing…';
  }
  return 'Working…';
}

/**
 * Wave 1.5: web search/fetch are model-driven tools, offered when
 * WEB_SEARCH_ENABLED is true. When tools aren't offered this exchange, the
 * prompt is just the first sentence.
 *
 * Wave 2 adds the paragraph about proposals. It is not decoration: a model
 * that thinks `create_calendar_event` created something writes "I've added
 * that to your calendar" above a card the user has not touched.
 */
function buildSystemPrompt(
  toolsOffered: boolean,
  proposalToolsOffered: boolean,
  taskLists: string[] = [],
): string {
  const today = new Date().toISOString().slice(0, 10);
  const base = `You are a helpful assistant in a personal chat app. Today's date is ${today}.`;
  if (!toolsOffered) {
    return base;
  }
  const web =
    `${base}\n` +
    'You can search the web and fetch pages. Use web_search when the answer depends on\n' +
    'current events, prices, releases, versions, or anything you are unsure is still\n' +
    'true. Use web_fetch only on URLs the user gave you or that web_search returned —\n' +
    'never on a URL you guessed. Prefer one search and at most one or two fetches.\n' +
    'Cite the sources you actually used as inline markdown links. If the tools fail or\n' +
    'return nothing useful, say so plainly instead of guessing.';
  if (!proposalToolsOffered) {
    return web;
  }
  const proposals =
    `${web}\n` +
    'You can also propose calendar events, tasks and emails. Those tools do not perform\n' +
    'the action: each one shows the user a card that only they can Confirm. After\n' +
    'calling one, say what you proposed and that it is waiting for their confirmation —\n' +
    'never say you created, added, scheduled or sent anything. Give times as local\n' +
    'wall-clock values like 2026-09-08T15:00:00, with no timezone offset.';
  if (taskLists.length === 0) {
    return proposals;
  }
  // The user's own categories, by their own names. Without these the model
  // has no way to know "the work task" means an existing list, and proposes
  // a new list for a category the user already has.
  return (
    `${proposals}\n` +
    `The user's task lists are: ${taskLists.join(', ')}. When they name one of these —\n` +
    '"the work task", "on my holiday list" — pass it as create_task\'s `list` argument,\n' +
    'spelled as above. Only pass a name that is not on that list when they clearly want\n' +
    'a new category; the card will say it is a new list, and confirming creates it.'
  );
}

/**
 * Drives one POST /api/chat exchange, decoupled from Express so it can be
 * unit-tested without a real HTTP server. The controller owns SSE writes and
 * explicit cancellation.
 */
@Injectable()
export class ChatService {
  private readonly logger = new Logger(ChatService.name);

  constructor(
    @Inject(CONVERSATION_STORE)
    private readonly conversationStore: ConversationStore,
    @Inject(USAGE_SERVICE) private readonly usageService: UsageService,
    private readonly openrouterService: OpenrouterService,
    @Inject(TOOL_RUNTIME) private readonly toolRuntime: ToolRuntime,
    private readonly taskLists: TaskListsService,
  ) {}

  isKnownModel(model: string): boolean {
    return this.openrouterService
      .getModels()
      .some((candidate) => candidate.id === model);
  }

  isImageCapable(model: string): boolean {
    return this.openrouterService
      .getModels()
      .some(
        (candidate) =>
          candidate.id === model && candidate.imageCapable === true,
      );
  }

  async run(
    accountId: string | undefined,
    body: ChatRequest,
    emit: (event: ChatEvent) => void,
    signal: AbortSignal,
  ): Promise<void> {
    // Auth is B's job (guard in front of this controller). This check is
    // only a safety net for Wave 1, where our own tests run with no
    // guard in front of them — missing accountId here shouldn't happen
    // once B's guard is wired, so it's treated as an upstream-class
    // failure rather than a crash.
    if (!accountId) {
      emit({
        type: 'error',
        code: 'UPSTREAM',
        message: 'Not authenticated',
      });
      return;
    }

    const usageResult = await this.usageService.consume(accountId);
    if (!usageResult.ok) {
      emit({
        type: 'error',
        code: 'LIMIT_EXCEEDED',
        message: 'Daily message limit reached',
      });
      return;
    }

    const { conversationId, assistantMessageId, userMessageId } =
      await this.conversationStore.startExchange({
        accountId,
        conversationId: body.conversationId,
        model: body.model,
        userContent: body.content,
        imageCount: body.images?.length ?? 0,
      });

    emit({ type: 'meta', conversationId, messageId: assistantMessageId });

    let accumulated = '';
    let aborted = false;
    const chips: ToolCallChip[] = [];
    let totalCost: number | null = null;

    const toolsOffered = isWebSearchEnabled();
    // The runtime is the authority on what is offered — it decides from the
    // env flag and from whether a proposal port was wired at bootstrap — so
    // the prompt can never promise a tool the model was not given.
    const proposalToolsOffered =
      toolsOffered &&
      this.toolRuntime
        .definitions()
        .some(
          (definition) => definition.function.name === 'create_calendar_event',
        );

    const actor: ToolActor = {
      accountId: Number(accountId),
      conversationId,
      messageId: assistantMessageId,
    };

    try {
      const history = await this.conversationStore.getHistory({
        accountId,
        conversationId,
        excludeMessageIds: [userMessageId, assistantMessageId],
      });

      // Only asked for when a write tool could actually use it, and never
      // allowed to fail the exchange: titlesForPrompt swallows its own
      // errors and hands back nothing.
      const listTitles = proposalToolsOffered
        ? await this.taskLists.titlesForPrompt(Number(accountId))
        : [];

      const currentUserMessage: OpenrouterMessage = {
        role: 'user',
        content: body.images?.length
          ? [
              ...(body.content.trim()
                ? [{ type: 'text' as const, text: body.content }]
                : []),
              ...body.images.map((url) => ({
                type: 'image_url' as const,
                image_url: { url, detail: 'auto' },
              })),
            ]
          : body.content,
      };
      const messages: OpenrouterMessage[] = [
        {
          role: 'system',
          content: buildSystemPrompt(
            toolsOffered,
            proposalToolsOffered,
            listTitles,
          ),
        },
        ...history.flatMap((h): OpenrouterMessage[] => {
          if (h.role === 'user' && h.imageCount && !h.content.trim()) {
            return [];
          }
          return [{ role: h.role, content: h.content }];
        }),
        currentUserMessage,
      ];

      const budget = new ToolBudget();
      let rounds = 0;

      while (true) {
        if (signal.aborted) {
          aborted = true;
          break;
        }

        // `budget.failuresExhausted` is the second ceiling alongside
        // MAX_TOOL_ROUNDS: rounds bound how long the model may work, this
        // bounds how long it may keep failing. Once it trips, the round is
        // sent with no `tools` key and the model has to answer.
        const sendTools =
          toolsOffered && rounds < MAX_TOOL_ROUNDS && !budget.failuresExhausted;
        let roundText = '';
        let emittedThinking = false;
        let finishReason: string | null = null;
        let toolCalls: { id: string; name: string; arguments: string }[] = [];

        for await (const chunk of this.openrouterService.streamChatCompletion({
          model: body.model,
          messages,
          tools: sendTools ? this.toolRuntime.definitions() : undefined,
          signal,
        })) {
          if (signal.aborted) {
            aborted = true;
            break;
          }
          if (chunk.type === 'delta') {
            roundText += chunk.text;
            accumulated += chunk.text;
            emit({ type: 'delta', text: chunk.text });
          } else if (chunk.type === 'reasoning') {
            if (!emittedThinking) {
              emit({ type: 'thinking' });
              emittedThinking = true;
            }
          } else {
            finishReason = chunk.finishReason;
            toolCalls = chunk.toolCalls ?? [];
            if (chunk.cost !== null) {
              totalCost = (totalCost ?? 0) + chunk.cost;
            }
          }
        }

        if (aborted) {
          break;
        }

        // `!sendTools` forces this round terminal regardless of what the
        // upstream claims: round MAX_TOOL_ROUNDS + 1 was sent with no
        // `tools` key, so a `finish_reason: 'tool_calls'` here can only be
        // a broken or hostile upstream, never a legitimate call — trusting
        // it would loop forever past the budget this check exists for.
        if (
          !sendTools ||
          finishReason !== 'tool_calls' ||
          toolCalls.length === 0
        ) {
          emit({ type: 'done', finishReason: finishReason ?? 'stop' });
          break;
        }

        rounds += 1;
        messages.push({
          role: 'assistant',
          content: roundText,
          tool_calls: toolCalls.map((call) => ({
            id: call.id,
            type: 'function' as const,
            function: { name: call.name, arguments: call.arguments },
          })),
        });

        for (const call of toolCalls) {
          if (signal.aborted) {
            aborted = true;
            break;
          }
          const runningChip: ToolCallChip = {
            callId: call.id,
            name: call.name as ToolName,
            status: 'running',
            label: provisionalLabel(call.name),
            sources: [],
          };
          // Position, not a callId lookup: two calls in one exchange can
          // share an id (or carry none) when the upstream omits them, and
          // a findIndex miss returns -1, which writes chips[-1] into
          // nowhere and leaves the chip stuck on 'running' forever.
          const chipIndex = chips.push(runningChip) - 1;
          emit({ type: 'tool', chip: runningChip });

          const result = await this.toolRuntime.execute(
            { name: call.name, rawArguments: call.arguments },
            budget,
            signal,
            actor,
          );

          const finishedChip: ToolCallChip = {
            ...runningChip,
            status: result.status,
            label: result.label,
            sources: result.sources,
            ...(result.proposal ? { proposal: result.proposal } : {}),
          };
          chips[chipIndex] = finishedChip;
          emit({ type: 'tool', chip: finishedChip });

          messages.push({
            role: 'tool',
            content: result.content,
            tool_call_id: call.id,
          });
        }

        if (aborted) {
          break;
        }
      }
    } catch (err) {
      if (signal.aborted) {
        aborted = true;
      } else if (err instanceof OpenrouterUpstreamError) {
        // The user-facing message stays a fixed string per status; the
        // upstream's own words go to the log, where they are the only clue
        // to a 4xx that is about the request rather than the account.
        this.logger.error(
          `OpenRouter upstream ${err.status}: ${err.body ?? '<no body>'}`,
        );
        if (err.status === 429) {
          emit({
            type: 'error',
            code: 'RATE_LIMIT',
            message: 'Upstream rate limited',
          });
        } else if (err.status >= 500) {
          emit({
            type: 'error',
            code: 'UPSTREAM',
            message: `Upstream error ${err.status}`,
          });
        } else {
          emit({
            type: 'error',
            code: 'UPSTREAM',
            message: `Upstream returned status ${err.status}`,
          });
        }
      } else {
        this.logger.error(
          'Unexpected error streaming from OpenRouter',
          err as Error,
        );
        emit({
          type: 'error',
          code: 'UPSTREAM',
          message: (err as Error)?.message ?? 'Unknown upstream error',
        });
      }
    } finally {
      await this.conversationStore.finalizeAssistantMessage({
        assistantMessageId,
        content: accumulated,
        aborted,
        cost: totalCost,
      });
      // Running chips left over from an abort mid-tool-call are coerced to
      // 'failed' by the store — a running chip means the process died
      // mid-call. Runs unconditionally, including with an empty array.
      await this.conversationStore.saveToolCalls({ assistantMessageId, chips });
    }
  }
}
