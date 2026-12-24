import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import { sql, type SQL } from 'drizzle-orm';
import { Pool, type PoolClient } from 'pg';
import {
  EmbeddingClient,
  EmbeddingUpstreamError,
  type EmbeddingRequest,
} from '../embeddings/embedding-client';
import {
  EmbeddingsService,
  type Embedder,
} from '../embeddings/embeddings.service';
import { toVectorLiteral } from '../search/vector-literal';
import {
  EmbeddingVectorValidationError,
  normalizeEmbeddingVector,
  validateEmbeddingVector,
} from '../embeddings/embedding-vector';

const BATCH_SIZE = 64;
const MAX_INPUT_CHARS = 4000;
const MAX_BATCH_CHARS = 100_000;
const DEFAULT_MAX_MESSAGES = 64;
const DEFAULT_MAX_REQUESTS = 1;
const DEFAULT_REQUEST_INTERVAL_MS = 1000;
const MAX_ATTEMPTS = 4;
const RETRY_BASE_DELAY_MS = 100;
const MAX_RETRY_DELAY_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_SLEEP_MS = 2_147_483_647;
const ADVISORY_LOCK_KEY = 0x63686174;

export class BackfillEmbeddingClient extends EmbeddingClient {
  constructor(
    private readonly backfillBaseUrl: string,
    private readonly backfillApiKey: string,
  ) {
    super(backfillBaseUrl, backfillApiKey);
  }

  async embed(request: EmbeddingRequest): Promise<number[][]> {
    const response = await fetch(`${this.backfillBaseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.backfillApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body = await response.text();
    if (!response.ok) {
      throw Object.assign(new EmbeddingUpstreamError(response.status, body), {
        headers: response.headers,
      });
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body) as unknown;
    } catch {
      throw new Error('embedding provider returned invalid JSON');
    }
    const data =
      typeof parsed === 'object' && parsed !== null
        ? (parsed as { data?: unknown }).data
        : undefined;
    if (
      !Array.isArray(data) ||
      data.length !== request.input.length ||
      data.some(
        (entry) =>
          typeof entry !== 'object' ||
          entry === null ||
          !Array.isArray((entry as { embedding?: unknown }).embedding),
      )
    ) {
      throw new Error('embedding provider returned a mismatched response');
    }
    return data.map((entry) =>
      validateEmbeddingVector(
        (entry as { embedding: unknown }).embedding,
        request.dimensions,
      ),
    );
  }
}

export interface BackfillEmbedder extends Embedder {
  readonly dimensions: number;
}

export interface BackfillResult {
  completed: boolean;
  inserted: number;
  skipped: number;
  failed: number;
  requests: number;
}

export class BackfillError extends Error {
  constructor(
    message: string,
    readonly result: BackfillResult,
  ) {
    super(message);
    this.name = 'BackfillError';
  }
}

interface BackfillOptions {
  maxMessages: number;
  maxRequests: number;
  requestIntervalMs: number;
}

interface PreflightRow {
  [key: string]: unknown;
  total_messages: number;
  existing_embeddings: number;
  pending_messages: number;
  unexpected_models: number;
  unexpected_dimensions: number;
  unexpected_vectors: number;
  embedding_type: string | null;
}

interface MessageRow {
  [key: string]: unknown;
  id: string;
  sequence: string;
  content: string;
}

class BackfillFailure extends Error {}
class MessageCapError extends BackfillFailure {}
class RequestCapError extends BackfillFailure {}

function resultSnapshot(result: BackfillResult): BackfillResult {
  return { ...result };
}

function readNonNegativeInteger(name: string, defaultValue: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') {
    return defaultValue;
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new BackfillError(`${name} must be a non-negative integer`, {
      completed: false,
      inserted: 0,
      skipped: 0,
      failed: 0,
      requests: 0,
    });
  }
  return value;
}

function readOptions(): BackfillOptions {
  return {
    maxMessages: readNonNegativeInteger(
      'EMBEDDING_BACKFILL_MAX_MESSAGES',
      DEFAULT_MAX_MESSAGES,
    ),
    maxRequests: readNonNegativeInteger(
      'EMBEDDING_BACKFILL_MAX_REQUESTS',
      DEFAULT_MAX_REQUESTS,
    ),
    requestIntervalMs: readNonNegativeInteger(
      'EMBEDDING_BACKFILL_REQUEST_INTERVAL_MS',
      DEFAULT_REQUEST_INTERVAL_MS,
    ),
  };
}

function sleep(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) {
    return Promise.resolve();
  }
  if (milliseconds > MAX_SLEEP_MS) {
    return Promise.reject(
      new BackfillFailure('embedding backfill wait exceeds the maximum supported delay'),
    );
  }
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function headerValue(headers: unknown, name: string): string | undefined {
  if (!headers) {
    return undefined;
  }
  if (typeof (headers as { get?: unknown }).get === 'function') {
    const value = (headers as { get: (key: string) => string | null }).get(
      name,
    );
    return value ?? undefined;
  }
  if (typeof headers === 'object') {
    const record = headers as Record<string, unknown>;
    const key = Object.keys(record).find(
      (candidate) => candidate.toLowerCase() === name,
    );
    const value = key ? record[key] : undefined;
    return Array.isArray(value)
      ? String(value[0])
      : value === undefined
        ? undefined
        : String(value);
  }
  return undefined;
}

function secondsToMilliseconds(seconds: number): number {
  const milliseconds = seconds * 1000;
  return Number.isFinite(milliseconds) && milliseconds >= 0 ? milliseconds : 0;
}

function retryAfterMilliseconds(error: unknown): number {
  if (!error || typeof error !== 'object') {
    return 0;
  }
  const candidate = error as {
    retryAfterMs?: unknown;
    retryAfter?: unknown;
    headers?: unknown;
    response?: { headers?: unknown };
  };
  if (
    typeof candidate.retryAfterMs === 'number' &&
    Number.isFinite(candidate.retryAfterMs) &&
    candidate.retryAfterMs >= 0
  ) {
    return candidate.retryAfterMs;
  }
  const raw =
    candidate.retryAfter ??
    headerValue(candidate.headers, 'retry-after') ??
    headerValue(candidate.response?.headers, 'retry-after');
  if (raw === undefined) {
    return 0;
  }
  if (typeof raw === 'number') {
    return secondsToMilliseconds(raw);
  }
  const value = String(raw).trim();
  if (/^\d+$/.test(value)) {
    return secondsToMilliseconds(Number(value));
  }
  const date = Date.parse(value);
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now());
}

function providerStatus(error: unknown): number | undefined {
  return error instanceof EmbeddingUpstreamError
    ? error.status
    : typeof (error as { status?: unknown })?.status === 'number'
      ? (error as { status: number }).status
      : undefined;
}

function isProviderContractError(error: unknown): error is Error {
  return (
    error instanceof EmbeddingVectorValidationError ||
    (error instanceof Error &&
      (error.message === 'embedding provider returned invalid JSON' ||
        error.message === 'embedding provider returned a mismatched response' ||
        error.message === 'embedding provider returned no vector'))
  );
}

function isRetryable(error: unknown): boolean {
  const status = providerStatus(error);
  if (status !== undefined) {
    return status === 408 || status === 429 || status >= 500;
  }
  return !isProviderContractError(error);
}

function retryDelay(error: unknown, attempt: number): number {
  const exponential = Math.min(
    MAX_RETRY_DELAY_MS,
    RETRY_BASE_DELAY_MS * 2 ** (attempt - 1),
  );
  const jittered = Math.min(
    MAX_RETRY_DELAY_MS,
    exponential * (0.5 + Math.random()),
  );
  return Math.max(jittered, retryAfterMilliseconds(error));
}

async function preflight(
  db: NodePgDatabase,
  embeddings: BackfillEmbedder,
): Promise<PreflightRow> {
  const result = await db.execute<PreflightRow>(sql`
    select
      (select count(*)::int
         from messages m
        where m.content is not null and m.content <> '') as total_messages,
      (select count(*)::int from message_embeddings) as existing_embeddings,
      (select count(*)::int
         from messages m
        where m.content is not null and m.content <> ''
          and not exists (
            select 1 from message_embeddings me where me.message_id = m.id
          )) as pending_messages,
      (select count(*)::int
         from message_embeddings
        where model <> ${embeddings.model}) as unexpected_models,
      (select count(*)::int
         from message_embeddings
        where vector_dims(embedding) <> ${embeddings.dimensions}) as unexpected_dimensions,
      (select count(*)::int
         from message_embeddings
        where not coalesce(
          abs((embedding <=> embedding)) < 'Infinity'::float8,
          false
        )) as unexpected_vectors,
      (select format_type(a.atttypid, a.atttypmod)
         from pg_attribute a
         join pg_class c on c.oid = a.attrelid
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = current_schema()
          and c.relname = 'message_embeddings'
          and a.attname = 'embedding'
          and not a.attisdropped) as embedding_type`);
  const row = result.rows[0];
  if (!row) {
    throw new BackfillFailure(
      'embedding backfill preflight returned no counts',
    );
  }
  return row;
}

async function reconcileInterruptedRun(db: NodePgDatabase): Promise<void> {
  await db.execute(sql`
    update embedding_backfill_state
       set status = 'failed', updated_at = now()
     where id = 1 and status = 'running'`);
}

async function setStatus(
  db: NodePgDatabase,
  status: 'running' | 'failed',
): Promise<void> {
  await db.execute(sql`
    update embedding_backfill_state
       set status = ${status}, updated_at = now()
     where id = 1`);
}

async function setCompletedStatus(
  db: NodePgDatabase,
  embeddings: BackfillEmbedder,
): Promise<void> {
  const result = await db.execute<{ id: number }>(sql`
    update embedding_backfill_state
       set status = 'completed',
           model = ${embeddings.model},
           dimensions = ${embeddings.dimensions},
           updated_at = now()
     where id = 1
       and not exists (
         select 1
           from message_embeddings me
          where me.model <> ${embeddings.model}
             or vector_dims(me.embedding) <> ${embeddings.dimensions}
             or not coalesce(
               abs((me.embedding <=> me.embedding)) < 'Infinity'::float8,
               false
             )
       )
    returning id`);
  if (!result.rows[0]) {
    throw new BackfillFailure(
      'unexpected embedding model, dimensions, or unrankable vectors before completion',
    );
  }
}

async function hasPendingMessages(db: NodePgDatabase): Promise<boolean> {
  const result = await db.execute<{ pending: boolean }>(sql`
    select exists (
      select 1
        from messages m
       where m.content is not null and m.content <> ''
         and not exists (
           select 1 from message_embeddings me where me.message_id = m.id
         )
    ) as pending`);
  return result.rows[0]?.pending ?? false;
}

async function selectMessages(
  db: NodePgDatabase,
  afterSequence: string | number,
  limit: number,
): Promise<MessageRow[]> {
  const result = await db.execute<MessageRow>(sql`
    select m.id, m.sequence, m.content
      from messages m
     where m.content is not null and m.content <> ''
       and m.sequence > ${afterSequence}
       and not exists (
         select 1 from message_embeddings me where me.message_id = m.id
       )
     order by m.sequence
     limit ${limit}`);
  return result.rows;
}

function providerBatch(rows: MessageRow[]): MessageRow[] {
  const batch: MessageRow[] = [];
  let characters = 0;
  for (const row of rows) {
    const content = row.content.slice(0, MAX_INPUT_CHARS);
    if (batch.length > 0 && characters + content.length > MAX_BATCH_CHARS) {
      break;
    }
    batch.push({ ...row, content });
    characters += content.length;
  }
  return batch;
}

function validateVectors(
  vectors: number[][],
  batch: MessageRow[],
  dimensions: number,
): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== batch.length) {
    throw new BackfillFailure('embedding provider returned malformed vectors');
  }
  return vectors.map((vector) => {
    try {
      return normalizeEmbeddingVector(vector, dimensions);
    } catch {
      throw new BackfillFailure('embedding provider returned malformed vectors');
    }
  });
}

async function insertBatch(
  db: NodePgDatabase,
  batch: MessageRow[],
  vectors: number[][],
  model: string,
): Promise<number> {
  const values: SQL[] = batch.map(
    (row, index) =>
      sql`(${row.id}::uuid, ${toVectorLiteral(vectors[index])}::vector)`,
  );
  const result = await db.execute<{ message_id: string }>(sql`
    insert into message_embeddings (message_id, embedding, model)
    select v.message_id, v.embedding, ${model}
      from (values ${sql.join(values, sql`, `)}) as v(message_id, embedding)
      join messages m on m.id = v.message_id
    on conflict (message_id) do nothing
    returning message_embeddings.message_id`);
  return result.rows.length;
}

async function pendingInBatch(
  db: NodePgDatabase,
  batch: MessageRow[],
): Promise<number> {
  const ids = sql.join(
    batch.map((row) => sql`${row.id}::uuid`),
    sql`, `,
  );
  const result = await db.execute<{ count: number }>(sql`
    select count(*)::int as count
      from messages m
     where m.id in (${ids})
       and not exists (
         select 1 from message_embeddings me where me.message_id = m.id
       )`);
  return result.rows[0]?.count ?? batch.length;
}

async function embedWithRetry(
  embeddings: BackfillEmbedder,
  batch: MessageRow[],
  options: BackfillOptions,
  result: BackfillResult,
  pacing: { lastRequestAt?: number },
): Promise<number[][]> {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    if (result.requests >= options.maxRequests) {
      throw new RequestCapError('embedding backfill request cap exhausted');
    }
    const now = Date.now();
    const wait =
      pacing.lastRequestAt === undefined
        ? 0
        : Math.max(0, options.requestIntervalMs - (now - pacing.lastRequestAt));
    await sleep(wait);
    pacing.lastRequestAt = Date.now();
    result.requests += 1;
    try {
      return await embeddings.embedTexts(batch.map((row) => row.content));
    } catch (error) {
      if (!isRetryable(error) || attempt === MAX_ATTEMPTS) {
        if (isProviderContractError(error)) {
          throw new BackfillFailure(error.message);
        }
        const status = providerStatus(error);
        throw new BackfillFailure(
          status === undefined
            ? 'embedding provider request failed after retries'
            : `embedding provider request failed with status ${status}`,
        );
      }
      if (result.requests >= options.maxRequests) {
        throw new RequestCapError('embedding backfill request cap exhausted');
      }
      await sleep(retryDelay(error, attempt));
    }
  }
  throw new BackfillFailure('embedding provider request failed after retries');
}

// Run directly against Postgres with DATABASE_URL and the EMBEDDING_* env set.
// The raw SQL avoids schema.ts's @contracts import so plain ts-node can run it.
export async function backfillEmbeddings(
  databaseUrl: string,
  embeddings: BackfillEmbedder,
): Promise<BackfillResult> {
  const result: BackfillResult = {
    completed: false,
    inserted: 0,
    skipped: 0,
    failed: 0,
    requests: 0,
  };
  if (!databaseUrl) {
    throw new BackfillError('DATABASE_URL is required', resultSnapshot(result));
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 1 });
  let client: PoolClient | undefined;
  let db: NodePgDatabase | undefined;
  let lockAcquired = false;

  try {
    client = await pool.connect();
    db = drizzle(client);
    const lock = await db.execute<{ acquired: boolean }>(sql`
      select pg_try_advisory_lock(${ADVISORY_LOCK_KEY}) as acquired`);
    if (!lock.rows[0]?.acquired) {
      throw new BackfillFailure('embedding backfill is already running');
    }
    lockAcquired = true;
    await reconcileInterruptedRun(db);

    if (
      !embeddings.enabled ||
      !embeddings.model ||
      !Number.isSafeInteger(embeddings.dimensions) ||
      embeddings.dimensions <= 0
    ) {
      throw new BackfillFailure(
        'embedding configuration and dimensions are required',
      );
    }
    const rawDimensions = process.env.EMBEDDING_DIMENSIONS;
    if (
      rawDimensions !== undefined &&
      rawDimensions !== '' &&
      (!/^[1-9]\d*$/.test(rawDimensions) ||
        !Number.isSafeInteger(Number(rawDimensions)) ||
        Number(rawDimensions) !== embeddings.dimensions)
    ) {
      throw new BackfillFailure(
        'EMBEDDING_DIMENSIONS must be a positive integer matching the embedder',
      );
    }
    const options = readOptions();
    const counts = await preflight(db, embeddings);
    result.skipped = counts.existing_embeddings;
    console.log(
      `backfill preflight: ${counts.total_messages} messages, ${counts.existing_embeddings} embedded, ${counts.pending_messages} pending`,
    );
    if (
      counts.unexpected_models > 0 ||
      counts.unexpected_dimensions > 0 ||
      counts.embedding_type !== `vector(${embeddings.dimensions})`
    ) {
      throw new BackfillFailure(
        'unexpected embedding model or dimensions in message_embeddings',
      );
    }
    if (counts.unexpected_vectors > 0) {
      throw new BackfillFailure(
        'unexpected unrankable embedding vectors in message_embeddings',
      );
    }

    await setStatus(db, 'running');
    const pacing: { lastRequestAt?: number } = {};
    let attemptedMessages = 0;
    let afterSequence: string | number = 0;
    let finalDelta = false;

    for (;;) {
      const remainingMessages = options.maxMessages - attemptedMessages;
      if (remainingMessages <= 0) {
        if (await hasPendingMessages(db)) {
          throw new MessageCapError('embedding backfill message cap exhausted');
        }
        break;
      }

      const candidates = await selectMessages(
        db,
        afterSequence,
        Math.min(BATCH_SIZE, remainingMessages),
      );
      if (candidates.length === 0) {
        if (finalDelta) {
          break;
        }
        finalDelta = true;
        afterSequence = 0;
        continue;
      }

      const batch = providerBatch(candidates);
      attemptedMessages += batch.length;
      try {
        const vectors = await embedWithRetry(
          embeddings,
          batch,
          options,
          result,
          pacing,
        );
        const validVectors = validateVectors(
          vectors,
          batch,
          embeddings.dimensions,
        );
        const inserted = await insertBatch(
          db,
          batch,
          validVectors,
          embeddings.model,
        );
        result.inserted += inserted;
        result.skipped += batch.length - inserted;
      } catch (error) {
        let pending = batch.length;
        try {
          pending = await pendingInBatch(db, batch);
        } catch {
          pending = batch.length;
        }
        result.skipped += batch.length - pending;
        result.failed += pending;
        throw error;
      }

      afterSequence = batch[batch.length - 1].sequence;
      console.log(
        `backfill progress: ${result.inserted} inserted, ${result.skipped} skipped, ${result.failed} failed`,
      );
    }

    await setCompletedStatus(db, embeddings);
    result.completed = true;
    return resultSnapshot(result);
  } catch (error) {
    if (lockAcquired && db) {
      await setStatus(db, 'failed').catch(() => undefined);
    }
    if (error instanceof BackfillError) {
      throw error;
    }
    const message =
      error instanceof BackfillFailure
        ? error.message
        : 'embedding backfill failed';
    throw new BackfillError(message, resultSnapshot(result));
  } finally {
    if (lockAcquired && db) {
      await db
        .execute(sql`select pg_advisory_unlock(${ADVISORY_LOCK_KEY})`)
        .catch(() => undefined);
    }
    client?.release();
    await pool.end();
  }
}

if (require.main === module) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is required');
    process.exit(1);
  }

  const embeddings = new EmbeddingsService(
    new BackfillEmbeddingClient(
      process.env.EMBEDDING_BASE_URL ?? '',
      process.env.EMBEDDING_API_KEY ?? '',
    ),
  );

  backfillEmbeddings(url, embeddings)
    .then((result) => {
      console.log(
        `backfill complete: ${result.inserted} inserted, ${result.skipped} skipped, ${result.failed} failed`,
      );
    })
    .catch((error: unknown) => {
      console.error(
        error instanceof Error ? error.message : 'embedding backfill failed',
      );
      process.exitCode = 1;
    });
}
