import { Inject, ServiceUnavailableException } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import type { SearchHit } from '@contracts/search';
import { DB, type Db } from '../db/tokens';
import { EMBEDDER, type Embedder } from '../embeddings/embeddings.service';
import { normalizeEmbeddingVector } from '../embeddings/embedding-vector';
import { toVectorLiteral } from './vector-literal';

const RESULT_LIMIT = 20;

interface SearchRow {
  [key: string]: unknown;
  message_id: string;
  conversation_id: string;
  conversation_title: string | null;
  role: string;
  snippet: string | null;
  score: string | number;
  created_at: Date | string;
}

/**
 * Feature B: semantic search over message embeddings. The query is
 * embedded with the same model that embedded the stored messages, then
 * ranked by pgvector cosine distance (`<=>`) — cosine is
 * magnitude-invariant, so un-normalized truncated-dimension vectors are
 * fine (the "normalize non-3072 dims" warning applies to dot-product
 * similarity, not cosine).
 */
export class SearchService {
  constructor(
    @Inject(DB) private readonly db: Db,
    @Inject(EMBEDDER) private readonly embedder: Embedder,
  ) {}

  async search(accountId: string, query: string): Promise<SearchHit[]> {
    const state = await this.db.execute<{
      status: string;
      model: string | null;
      dimensions: number | null;
    }>(sql`
      select status, model, dimensions from embedding_backfill_state where id = 1`);
    const backfill = state.rows[0];
    const status = backfill?.status;
    if (status !== 'completed') {
      throw new ServiceUnavailableException(
        status === 'failed'
          ? 'search is unavailable because embedding backfill failed'
          : 'search indexing is not complete',
      );
    }
    if (!this.embedder.enabled) {
      throw new ServiceUnavailableException(
        'search is unavailable because embeddings are not configured',
      );
    }
    if (
      typeof backfill.model !== 'string' ||
      backfill.model.length === 0 ||
      typeof backfill.dimensions !== 'number'
    ) {
      throw new ServiceUnavailableException(
        'search is unavailable because embedding backfill metadata is missing; reindex embeddings',
      );
    }
    if (backfill.model !== this.embedder.model) {
      throw new ServiceUnavailableException(
        'search is unavailable because the embedding model differs from the completed backfill; reindex embeddings',
      );
    }
    if (backfill.dimensions !== this.embedder.dimensions) {
      throw new ServiceUnavailableException(
        'search is unavailable because the embedding dimensions differ from the completed backfill; reindex embeddings',
      );
    }

    let providerVector: number[];
    try {
      providerVector = await this.embedder.embedText(query);
    } catch {
      throw new ServiceUnavailableException(
        'search is unavailable because the embedding provider request failed',
      );
    }

    let queryVector: number[];
    try {
      queryVector = normalizeEmbeddingVector(
        providerVector,
        this.embedder.dimensions,
      );
    } catch {
      throw new ServiceUnavailableException(
        'search is unavailable because the provider returned an invalid query vector; reindex embeddings after correcting the provider configuration',
      );
    }
    const vectorLiteral = toVectorLiteral(queryVector);

    const result = await this.db.execute<SearchRow>(sql`
      select m.id as message_id,
             m.role as role,
             left(m.content, 200) as snippet,
             m.created_at as created_at,
             c.id as conversation_id,
             c.title as conversation_title,
             1 - (me.embedding <=> ${vectorLiteral}::vector) as score
      from message_embeddings me
      join messages m on m.id = me.message_id
      join conversations c on c.id = m.conversation_id
      where c.account_id = ${Number(accountId)}
        and me.model = ${this.embedder.model}
        and vector_dims(me.embedding) = ${this.embedder.dimensions}
        and abs((me.embedding <=> me.embedding)) < 'Infinity'::float8
      order by
        case
          when strpos(lower(m.content), lower(${query})) > 0 then 0
          else 1
        end,
        me.embedding <=> ${vectorLiteral}::vector
      limit ${RESULT_LIMIT}`).catch(() => {
      throw new ServiceUnavailableException(
        'search is unavailable because embedding vectors could not be ranked; reindex embeddings',
      );
    });

    const hits = result.rows.map((row) => ({
      conversationId: row.conversation_id,
      conversationTitle: row.conversation_title ?? '',
      messageId: row.message_id,
      role: row.role as SearchHit['role'],
      snippet: row.snippet ?? '',
      score: Number(row.score),
      createdAt: new Date(row.created_at).toISOString(),
    }));
    if (hits.some((hit) => !Number.isFinite(hit.score))) {
      throw new ServiceUnavailableException(
        'search is unavailable because stored embedding scores are invalid; reindex embeddings',
      );
    }
    return hits;
  }
}
