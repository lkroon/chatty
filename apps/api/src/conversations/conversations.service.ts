import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { and, asc, desc, eq, inArray, lt, ne, or, sql } from 'drizzle-orm';
import type { ToolCallChip } from '@contracts/chat';
import type {
  ConversationDetail,
  ConversationPage,
  Message,
} from '@contracts/conversation';
import {
  conversations,
  messageToolCalls,
  messages,
} from '../db/schema';
import { DB, type Db } from '../db/tokens';
import { toProposalCard } from '../proposals/proposal-card';
import { ProposalsRepository } from '../proposals/proposals.repository';
import type { Embedder } from '../embeddings/embeddings.service';
import { EMBEDDER } from '../embeddings/embeddings.service';
import { normalizeEmbeddingVector } from '../embeddings/embedding-vector';
import { toVectorLiteral } from '../search/vector-literal';
import type {
  ConversationHistoryMessage,
  ConversationStore,
} from '../chat/conversation-store';
import {
  decodeConversationCursor,
  encodeConversationCursor,
} from './conversation-cursor';

export interface StartExchangeInput {
  accountId: string;
  conversationId?: string;
  model: string;
  userContent: string;
}

export interface StartExchangeResult {
  conversationId: string;
  assistantMessageId: string;
  /** Feature B: the persisted user message, embedded after the tx commits. */
  userMessageId: string;
}

export interface FinalizeAssistantMessageInput {
  assistantMessageId: string;
  content: string;
  aborted: boolean;
  cost?: number | null;
}

const TITLE_MAX_LEN = 60;

// Backs two seams:
//
//  1. This module's own controller: GET /api/conversations,
//     GET /api/conversations/:id, DELETE /api/conversations/:id.
//
//  2. `startExchange`, `getHistory`, and `finalizeAssistantMessage` implement
//     the ConversationStore seam consumed by ChatService. The module binds
//     this service to that token with `useExisting`.
@Injectable()
export class ConversationsService implements ConversationStore {
  private readonly logger = new Logger(ConversationsService.name);

  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly proposalsRepository: ProposalsRepository,
    @Inject(EMBEDDER) private readonly embedder: Embedder,
  ) {}

  async startExchange(input: StartExchangeInput): Promise<StartExchangeResult> {
    const { accountId, model, userContent } = input;
    const accountIdNum = Number(accountId);

    const result = await this.db.transaction(async (tx) => {
      let conversationId = input.conversationId;
      if (conversationId) {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${conversationId}, 0))`,
        );
        const [existing] = await tx
          .select({ id: conversations.id })
          .from(conversations)
          .where(
            and(
              eq(conversations.id, conversationId),
              eq(conversations.accountId, accountIdNum),
            ),
          )
          .limit(1);
        if (!existing) {
          throw new NotFoundException('conversation not found');
        }

        const [activeExchange] = await tx
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.conversationId, conversationId),
              eq(messages.role, 'assistant'),
              eq(messages.content, ''),
              sql`${messages.finishReason} is null`,
            ),
          )
          .limit(1);
        if (activeExchange) {
          throw new ConflictException(
            'conversation already has an active exchange',
          );
        }
      } else {
        const [created] = await tx
          .insert(conversations)
          .values({
            accountId: accountIdNum,
            title: userContent.slice(0, TITLE_MAX_LEN),
            model,
          })
          .returning({ id: conversations.id });
        conversationId = created.id;
      }

      const [userMessage] = await tx
        .insert(messages)
        .values({
          conversationId,
          role: 'user',
          content: userContent,
          model,
        })
        .returning({ id: messages.id });

      const [assistantPlaceholder] = await tx
        .insert(messages)
        .values({
          conversationId,
          role: 'assistant',
          content: '',
          model,
          finishReason: null,
        })
        .returning({ id: messages.id });

      await tx
        .update(conversations)
        .set({ updatedAt: new Date() })
        .where(eq(conversations.id, conversationId));

      return {
        conversationId,
        assistantMessageId: assistantPlaceholder.id,
        userMessageId: userMessage.id,
      };
    });

    // Feature B: embed the user message only after the transaction commits
    // — never while holding its locks. Fire-and-forget: the provider's
    // latency must not delay the chat turn.
    this.embedMessageBestEffort(result.userMessageId, userContent);
    return result;
  }

  async finalizeAssistantMessage(
    input: FinalizeAssistantMessageInput,
  ): Promise<void> {
    const { assistantMessageId, content, aborted } = input;
    const [row] = await this.db
      .update(messages)
      .set({
        content,
        finishReason: aborted ? 'aborted' : null,
        upstreamCost: input.cost ?? null,
      })
      .where(eq(messages.id, assistantMessageId))
      .returning({ conversationId: messages.conversationId });

    if (row?.conversationId) {
      await this.db
        .update(conversations)
        .set({ updatedAt: new Date() })
        .where(eq(conversations.id, row.conversationId));
    }

    this.embedMessageBestEffort(assistantMessageId, content);
  }

  /**
   * Feature B: persist one message's embedding, best-effort. A provider
   * outage costs searchability of a message, never the chat turn itself —
   * failures are logged and swallowed, and empty content (aborted
   * exchanges, or a placeholder that never streamed) is skipped. ON
   * CONFLICT DO NOTHING keeps a finalize/failure-and-retry from ever
   * producing a duplicate write attempt on the same message.
   */
  private embedMessageBestEffort(messageId: string, content: string): void {
    if (!this.embedder.enabled || content.trim().length === 0) {
      return;
    }
    void this.embedder
      .embedText(content)
      .then(async (embedding) => {
        const validEmbedding = normalizeEmbeddingVector(
          embedding,
          this.embedder.dimensions,
        );
        await this.db.execute(sql`
          insert into message_embeddings (message_id, embedding, model)
          select ${messageId}::uuid, ${toVectorLiteral(validEmbedding)}::vector, ${this.embedder.model}
          where not exists (
            select 1
              from embedding_backfill_state
             where id = 1
               and status = 'completed'
               and (
                 model is distinct from ${this.embedder.model}
                 or dimensions is distinct from ${this.embedder.dimensions}
               )
          )
          on conflict (message_id) do nothing`);
      })
      .catch((err) => {
        this.logger.warn(
          `best-effort embedding failed for message ${messageId}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      });
  }

  /**
   * Wave 1.5: one multi-row insert, `ordinal` = array position. A chip
   * still 'running' means the process died mid-call — coerced to
   * 'failed' before it's written, since 'running' isn't a storable
   * status (see the message_tool_calls_status_check constraint).
   * Tolerates an empty array (no-op, no query).
   */
  async saveToolCalls(input: {
    assistantMessageId: string;
    chips: ToolCallChip[];
  }): Promise<void> {
    if (input.chips.length === 0) {
      return;
    }
    await this.db.insert(messageToolCalls).values(
      input.chips.map((chip, ordinal) => ({
        messageId: input.assistantMessageId,
        ordinal,
        name: chip.name,
        status: chip.status === 'running' ? 'failed' : chip.status,
        label: chip.label,
        sources: chip.sources,
        // Only the link is stored. The card itself is rebuilt on every read
        // (see loadToolCallsByMessageId) so a proposal confirmed after this
        // message was written can never render a stale "Confirm" button.
        proposalId: chip.proposal?.id ?? null,
      })),
    );
  }

  async getHistory(input: {
    accountId: string;
    conversationId: string;
    excludeMessageId: string;
  }): Promise<ConversationHistoryMessage[]> {
    const [conversation] = await this.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.id, input.conversationId),
          eq(conversations.accountId, Number(input.accountId)),
        ),
      )
      .limit(1);

    if (!conversation) {
      throw new NotFoundException('conversation not found');
    }

    const rows = await this.db
      .select({ role: messages.role, content: messages.content })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, input.conversationId),
          ne(messages.id, input.excludeMessageId),
        ),
      )
      .orderBy(messages.sequence);

    return rows.map((row) => ({
      role: row.role as 'user' | 'assistant',
      content: row.content ?? '',
    }));
  }

  async listForAccount(
    accountId: string,
    opts: { limit?: number; cursor?: string },
  ): Promise<ConversationPage> {
    const limit = Math.min(Math.max(opts.limit ?? 30, 1), 100);

    // Keyset pagination on (updatedAt DESC, id DESC): everything strictly
    // below the cursor row in that ordering. Drizzle has no row-value
    // tuple comparison, so (updated_at, id) < (cursorUpdatedAt, cursorId)
    // expands into or()/and(). Built only when a cursor is present —
    // lt()/eq() must never receive undefined bound params.
    const conditions = [eq(conversations.accountId, Number(accountId))];
    if (opts.cursor) {
      const { updatedAt: cursorUpdatedAt, id: cursorId } =
        decodeConversationCursor(opts.cursor);
      conditions.push(
        or(
          lt(conversations.updatedAt, cursorUpdatedAt),
          and(
            eq(conversations.updatedAt, cursorUpdatedAt),
            lt(conversations.id, cursorId),
          ),
        )!,
      );
    }

    // One row beyond the limit purely to detect a next page.
    const rows = await this.db
      .select({
        id: conversations.id,
        title: conversations.title,
        updatedAt: conversations.updatedAt,
      })
      .from(conversations)
      .where(and(...conditions))
      .orderBy(desc(conversations.updatedAt), desc(conversations.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page.at(-1);
    return {
      items: page.map((row) => ({
        id: row.id,
        title: row.title ?? '',
        updatedAt: (row.updatedAt ?? new Date()).toISOString(),
      })),
      nextCursor:
        hasMore && last
          ? encodeConversationCursor(last.updatedAt, last.id)
          : null,
    };
  }

  async getDetailForAccount(
    accountId: string,
    conversationId: string,
  ): Promise<ConversationDetail> {
    const [conversation] = await this.db
      .select({ id: conversations.id, title: conversations.title })
      .from(conversations)
      .where(
        and(
          eq(conversations.id, conversationId),
          eq(conversations.accountId, Number(accountId)),
        ),
      )
      .limit(1);

    if (!conversation) {
      // 404 for both "doesn't exist" and "belongs to another account" —
      // never distinguish, to avoid leaking existence across accounts.
      throw new NotFoundException('conversation not found');
    }

    const rows = await this.db
      .select({
        id: messages.id,
        role: messages.role,
        content: messages.content,
        createdAt: messages.createdAt,
        finishReason: messages.finishReason,
      })
      .from(messages)
      .where(eq(messages.conversationId, conversationId))
      .orderBy(messages.sequence);

    const toolCallsByMessageId = await this.loadToolCallsByMessageId(
      rows.map((row) => row.id),
    );

    const msgs: Message[] = rows.map((row) => {
      const toolCalls = toolCallsByMessageId.get(row.id);
      return {
        id: row.id,
        role: row.role as 'user' | 'assistant',
        content: row.content ?? '',
        createdAt: (row.createdAt ?? new Date()).toISOString(),
        finishReason: row.finishReason,
        ...(toolCalls ? { toolCalls } : {}),
      };
    });

    return {
      id: conversation.id,
      title: conversation.title ?? '',
      messages: msgs,
    };
  }

  /** One query for the whole conversation, grouped by message id — never one query per message. */
  private async loadToolCallsByMessageId(
    messageIds: string[],
  ): Promise<Map<string, ToolCallChip[]>> {
    const byMessageId = new Map<string, ToolCallChip[]>();
    if (messageIds.length === 0) {
      return byMessageId;
    }
    const rows = await this.db
      .select({
        id: messageToolCalls.id,
        messageId: messageToolCalls.messageId,
        name: messageToolCalls.name,
        status: messageToolCalls.status,
        label: messageToolCalls.label,
        sources: messageToolCalls.sources,
        proposalId: messageToolCalls.proposalId,
      })
      .from(messageToolCalls)
      .where(inArray(messageToolCalls.messageId, messageIds))
      .orderBy(asc(messageToolCalls.ordinal));

    // One extra query for the whole conversation, not one per chip.
    const proposalRows = await this.proposalsRepository.findManyByIds(
      rows
        .map((row) => row.proposalId)
        .filter((id): id is string => Boolean(id)),
    );
    const now = new Date();
    const cardsById = new Map(
      proposalRows.map((row) => [row.id, toProposalCard(row, now)] as const),
    );

    for (const row of rows) {
      // The row's own id, not the upstream tool_calls[].id — Wave 1.5
      // deliberately doesn't persist that (see the plan's "tool results
      // are ephemeral" note); this only needs to be unique per chip for
      // the UI to key/track by it.
      const card = row.proposalId ? cardsById.get(row.proposalId) : undefined;
      const chip: ToolCallChip = {
        callId: row.id,
        name: row.name as ToolCallChip['name'],
        status: row.status as ToolCallChip['status'],
        label: row.label,
        sources: row.sources,
        ...(card ? { proposal: card } : {}),
      };
      const existing = byMessageId.get(row.messageId);
      if (existing) {
        existing.push(chip);
      } else {
        byMessageId.set(row.messageId, [chip]);
      }
    }
    return byMessageId;
  }

  async deleteForAccount(
    accountId: string,
    conversationId: string,
  ): Promise<void> {
    const deleted = await this.db
      .delete(conversations)
      .where(
        and(
          eq(conversations.id, conversationId),
          eq(conversations.accountId, Number(accountId)),
        ),
      )
      .returning({ id: conversations.id });

    if (deleted.length === 0) {
      throw new NotFoundException('conversation not found');
    }
  }
}
