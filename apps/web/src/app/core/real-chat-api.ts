import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import { Observable, from } from 'rxjs';
import type {
  ChatEvent,
  ChatRequest,
  ChatRunStatus,
  ConversationDetail,
  ConversationPage,
  Model,
  ProposalCard,
  SearchHit,
} from '@contracts';

import { ChatApi, ChatApiError } from './chat-api';
import { SseFrameParser } from './sse-frame-parser';

/**
 * `ChatApi` backed by the real `/api/*` endpoints.
 *
 * GET/DELETE calls plus the streaming POST all go through `fetch()` rather
 * than `HttpClient` so this class has no dependency on `provideHttpClient`
 * being registered anywhere (it isn't, today — that's workstream E's call to
 * make in `app.config.ts`, which this workstream doesn't own).
 */
@Injectable()
export class RealChatApi implements ChatApi {
  private readonly router = inject(Router);

  listModels(): Observable<Model[]> {
    return from(this.getJson<Model[]>('/api/models'));
  }

  listConversationPage(cursor?: string): Observable<ConversationPage> {
    const params = new URLSearchParams();
    if (cursor) {
      params.set('cursor', cursor);
    }
    const qs = params.toString();
    return from(this.getJson<ConversationPage>(`/api/conversations${qs ? `?${qs}` : ''}`));
  }

  getConversation(id: string, runId?: string): Observable<ConversationDetail> {
    const query = runId ? `?run=${encodeURIComponent(runId)}` : '';
    return from(
      this.getJson<ConversationDetail>(`/api/conversations/${encodeURIComponent(id)}${query}`, {
        cache: 'no-store',
      }),
    );
  }

  search(q: string): Observable<SearchHit[]> {
    const params = new URLSearchParams({ q });
    return from(this.getJson<SearchHit[]>(`/api/search?${params.toString()}`));
  }

  deleteConversation(id: string): Observable<void> {
    return from(
      this.request(`/api/conversations/${encodeURIComponent(id)}`, { method: 'DELETE' }).then(
        () => undefined,
      ),
    );
  }

  sendChat(request: ChatRequest): Observable<ChatEvent> {
    return new Observable<ChatEvent>((subscriber) => {
      const controller = new AbortController();

      (async () => {
        let response: Response;
        try {
          response = await fetch('/api/chat', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(request),
            signal: controller.signal,
          });
        } catch (err) {
          if (!isAbortError(err)) {
            subscriber.error(err);
          } else {
            subscriber.complete();
          }
          return;
        }

        if (this.redirectIfUnauthenticated(response)) {
          subscriber.complete();
          return;
        }
        if (!response.ok) {
          const payload: unknown = await response.json().catch(() => null);
          const message =
            payload && typeof (payload as { message?: unknown }).message === 'string'
              ? (payload as { message: string }).message
              : `chat request failed (${response.status})`;
          subscriber.error(new ChatApiError(message, response.status));
          return;
        }
        if (!response.body) {
          subscriber.error(new Error('chat response had no body'));
          return;
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        const parser = new SseFrameParser();
        let terminalEventReceived = false;

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            const frames = parser.push(decoder.decode(value, { stream: true }));
            for (const frame of frames) {
              const event = JSON.parse(frame.data) as ChatEvent;
              subscriber.next(event);
              if (event.type === 'done' || event.type === 'error') {
                terminalEventReceived = true;
                subscriber.complete();
                return;
              }
            }
          }
          if (terminalEventReceived) {
            subscriber.complete();
          } else {
            subscriber.error(new Error('chat stream ended before a terminal event'));
          }
        } catch (err) {
          if (!isAbortError(err)) {
            subscriber.error(err);
          } else {
            subscriber.complete();
          }
        }
      })();

      return () => controller.abort();
    });
  }

  getChatRun(requestId: string): Observable<ChatRunStatus | null> {
    return from(this.getRun(requestId));
  }

  cancelChatRun(requestId: string): Observable<void> {
    return from(
      this.request(`/api/chat/runs/${encodeURIComponent(requestId)}`, { method: 'DELETE' }).then(
        () => undefined,
      ),
    );
  }

  acknowledgeChatRun(requestId: string): Observable<void> {
    return from(
      this.request(`/api/chat/runs/${encodeURIComponent(requestId)}/acknowledge`, {
        method: 'POST',
      }).then(() => undefined),
    );
  }

  confirmProposal(id: string): Observable<ProposalCard> {
    return from(this.postProposal(`/api/proposals/${encodeURIComponent(id)}/confirm`));
  }

  discardProposal(id: string): Observable<ProposalCard> {
    return from(this.postProposal(`/api/proposals/${encodeURIComponent(id)}/discard`));
  }

  /**
   * POST with no body, and surface the server's own message on failure —
   * "Google was connected before this permission existed…" is the whole
   * value of a 409 here, and `request()`'s generic message would throw it
   * away.
   */
  private async postProposal(path: string): Promise<ProposalCard> {
    const response = await fetch(path, { method: 'POST' });
    if (this.redirectIfUnauthenticated(response)) {
      throw new Error('authentication required');
    }
    const payload: unknown = await response.json().catch(() => null);
    if (!response.ok) {
      const message =
        payload && typeof (payload as { message?: unknown }).message === 'string'
          ? (payload as { message: string }).message
          : `request to ${path} failed (${response.status})`;
      throw new Error(message);
    }
    return payload as ProposalCard;
  }

  /** Returns true (and navigates) when the response is a 401/403. */
  private redirectIfUnauthenticated(response: Response): boolean {
    if (response.status === 401 || response.status === 403) {
      void this.router.navigateByUrl('/login');
      return true;
    }
    return false;
  }

  private async request(path: string, init?: RequestInit): Promise<Response> {
    const response = await fetch(path, init);
    if (this.redirectIfUnauthenticated(response)) {
      throw new Error(`authentication required (${response.status})`);
    }
    if (!response.ok) {
      throw new Error(`request to ${path} failed (${response.status})`);
    }
    return response;
  }

  private async getJson<T>(path: string, init?: RequestInit): Promise<T> {
    const response = await this.request(path, init);
    return (await response.json()) as T;
  }

  private async getRun(requestId: string): Promise<ChatRunStatus | null> {
    const response = await fetch(`/api/chat/runs/${encodeURIComponent(requestId)}/status`, {
      method: 'POST',
      cache: 'no-store',
    });
    if (this.redirectIfUnauthenticated(response)) {
      throw new Error('authentication required');
    }
    if (response.status === 404) {
      return null;
    }
    if (!response.ok) {
      throw new Error(`chat run request failed (${response.status})`);
    }
    return (await response.json()) as ChatRunStatus;
  }
}

function isAbortError(err: unknown): boolean {
  return err instanceof DOMException && err.name === 'AbortError';
}
