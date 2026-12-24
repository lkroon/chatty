import { InjectionToken } from '@angular/core';
import { Observable } from 'rxjs';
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

export class ChatApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ChatApiError';
  }
}

/**
 * Port for everything the chat UI needs from the backend. The chat shell
 * provides the concrete implementation at the component level; everything
 * else injects `CHAT_API`.
 */
export interface ChatApi {
  listModels(): Observable<Model[]>;
  /**
   * Paginated conversation list — keyset cursor from the previous page's
   * `nextCursor`, absent means first page.
   */
  listConversationPage(cursor?: string): Observable<ConversationPage>;
  getConversation(id: string, runId?: string): Observable<ConversationDetail>;
  /**
   * Semantic search over the account's own messages, best matches first.
   * The backend embeds the query and ranks by cosine distance — the query
   * never has to match any stored text literally.
   */
  search(q: string): Observable<SearchHit[]>;
  deleteConversation(id: string): Observable<void>;
  /**
   * Sends a chat turn and streams back `ChatEvent`s in order: one `meta`,
   * zero or more `delta`, then exactly one of `done`/`error`. Unsubscribing
   * detaches requests with a `requestId`; legacy requests retain disconnect-abort.
   */
  sendChat(request: ChatRequest): Observable<ChatEvent>;
  getChatRun(requestId: string): Observable<ChatRunStatus | null>;
  cancelChatRun(requestId: string): Observable<void>;
  acknowledgeChatRun(requestId: string): Observable<void>;
  /**
   * Confirms a stored proposal.
   *
   * Sends **no body**: the id in the path plus the session cookie are the
   * whole request, and the backend re-reads the row it will execute. Posting
   * the payload from here would defeat the point of the card.
   */
  confirmProposal(id: string): Observable<ProposalCard>;
  /** Discards a stored proposal. Same shape, same reason. */
  discardProposal(id: string): Observable<ProposalCard>;
}

export const CHAT_API = new InjectionToken<ChatApi>('CHAT_API');
