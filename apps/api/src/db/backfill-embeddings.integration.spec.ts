import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Pool } from 'pg';
import { EmbeddingUpstreamError } from '../embeddings/embedding-client';
import { EMBEDDING_DIMENSIONS, oneHot } from '../embeddings/fake-embedder';
import { EmbeddingsService } from '../embeddings/embeddings.service';
import {
  BackfillEmbedder,
  BackfillEmbeddingClient,
  BackfillError,
  backfillEmbeddings,
} from './backfill-embeddings';
import { runMigrations } from './run-migrations';
import {
  describeIfDocker,
  startTestPostgres,
  TestPostgres,
} from './test-postgres';

const MODEL = 'fake-embedding-model';
const CAP_ENV = [
  'EMBEDDING_BACKFILL_MAX_MESSAGES',
  'EMBEDDING_BACKFILL_MAX_REQUESTS',
  'EMBEDDING_BACKFILL_REQUEST_INTERVAL_MS',
] as const;
const TEST_ENV = [
  ...CAP_ENV,
  'EMBEDDING_API_KEY',
  'EMBEDDING_BASE_URL',
  'EMBEDDING_MODEL',
  'EMBEDDING_DIMENSIONS',
] as const;

function makeEmbedder(
  embedTexts: (texts: string[]) => Promise<number[][]>,
): BackfillEmbedder {
  return {
    enabled: true,
    model: MODEL,
    dimensions: EMBEDDING_DIMENSIONS,
    embedText: async (text) => (await embedTexts([text]))[0],
    embedTexts,
  };
}

async function expectBackfillError(
  promise: Promise<unknown>,
): Promise<BackfillError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(BackfillError);
    return error as BackfillError;
  }
  throw new Error('expected backfill to reject');
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}

describeIfDocker('backfillEmbeddings (integration)', () => {
  jest.setTimeout(30_000);

  let pg: TestPostgres;
  let pool: Pool;
  let conversationId: string;
  let logSpy: jest.SpyInstance;
  let migrationCreatedState: Array<{ id: number; status: string }> = [];
  const originalEnv = new Map<string, string | undefined>();

  beforeAll(async () => {
    for (const name of TEST_ENV) {
      originalEnv.set(name, process.env[name]);
    }
    pg = await startTestPostgres();
    await runMigrations(pg.url);
    pool = new Pool({ connectionString: pg.url });
    migrationCreatedState = (
      await pool.query<{ id: number; status: string }>(
        'SELECT id, status FROM embedding_backfill_state',
      )
    ).rows;
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    pg?.stop();
  });

  beforeEach(async () => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const name of TEST_ENV) {
      delete process.env[name];
    }
    process.env.EMBEDDING_BACKFILL_REQUEST_INTERVAL_MS = '0';
    await pool.query(
      'TRUNCATE message_embeddings, messages, conversations, accounts, embedding_backfill_state RESTART IDENTITY CASCADE',
    );
    const account = await pool.query<{ id: number }>(
      `INSERT INTO accounts (email) VALUES ('backfill@example.com') RETURNING id`,
    );
    const conversation = await pool.query<{ id: string }>(
      `INSERT INTO conversations (account_id, title, model) VALUES ($1, 'Backfill', 'chat') RETURNING id`,
      [account.rows[0].id],
    );
    conversationId = conversation.rows[0].id;
    await pool.query(
      `INSERT INTO embedding_backfill_state (id, status) VALUES (1, 'pending')`,
    );
  });

  afterEach(() => {
    logSpy.mockRestore();
    for (const name of TEST_ENV) {
      restoreEnv(name, originalEnv.get(name));
    }
  });

  async function seedMessage(
    content: string,
    sequence?: number,
  ): Promise<{ id: string }> {
    const result =
      sequence === undefined
        ? await pool.query<{ id: string }>(
            `INSERT INTO messages (conversation_id, role, content, model)
             VALUES ($1, 'user', $2, 'chat') RETURNING id`,
            [conversationId, content],
          )
        : await pool.query<{ id: string }>(
            `INSERT INTO messages (conversation_id, role, content, model, sequence)
             VALUES ($1, 'user', $2, 'chat', $3) RETURNING id`,
            [conversationId, content, sequence],
          );
    return { id: result.rows[0].id };
  }

  async function seedEmbedding(
    messageId: string,
    model: string = MODEL,
  ): Promise<void> {
    await pool.query(
      `INSERT INTO message_embeddings (message_id, embedding, model)
       VALUES ($1, $2::vector, $3)`,
      [messageId, `[${oneHot(0).join(',')}]`, model],
    );
  }

  async function embeddingCount(): Promise<number> {
    const result = await pool.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM message_embeddings',
    );
    return result.rows[0].count;
  }

  async function backfillStatus(): Promise<string> {
    const result = await pool.query<{ status: string }>(
      'SELECT status FROM embedding_backfill_state WHERE id = 1',
    );
    return result.rows[0].status;
  }

  it('initializes one pending singleton and constrains its status', async () => {
    expect(migrationCreatedState).toEqual([{ id: 1, status: 'pending' }]);
    await expect(
      pool.query(
        `INSERT INTO embedding_backfill_state (id, status) VALUES (2, 'pending')`,
      ),
    ).rejects.toThrow();
    await expect(
      pool.query(
        `UPDATE embedding_backfill_state SET status = 'unknown' WHERE id = 1`,
      ),
    ).rejects.toThrow();
  });

  it('reports accurate counts and completes a zero-work rerun', async () => {
    const existing = await seedMessage('already embedded');
    await seedEmbedding(existing.id);
    await seedMessage('first pending');
    await seedMessage('second pending');
    const embedTexts = jest.fn(async (texts: string[]) =>
      texts.map(() => oneHot(0)),
    );

    const first = await backfillEmbeddings(pg.url, makeEmbedder(embedTexts));
    expect(first).toEqual({
      completed: true,
      inserted: 2,
      skipped: 1,
      failed: 0,
      requests: 1,
    });
    expect(await backfillStatus()).toBe('completed');
    expect(await embeddingCount()).toBe(3);

    const rerun = await backfillEmbeddings(pg.url, makeEmbedder(embedTexts));
    expect(rerun).toEqual({
      completed: true,
      inserted: 0,
      skipped: 3,
      failed: 0,
      requests: 0,
    });
    expect(embedTexts).toHaveBeenCalledTimes(1);
  });

  it('persists model and dimensions with completed state', async () => {
    await seedMessage('metadata');

    await backfillEmbeddings(
      pg.url,
      makeEmbedder(async (texts) => texts.map(() => oneHot(0))),
    );

    const state = await pool.query<{
      status: string;
      model: string;
      dimensions: number;
    }>(
      'SELECT status, model, dimensions FROM embedding_backfill_state WHERE id = 1',
    );
    expect(state.rows).toEqual([
      {
        status: 'completed',
        model: MODEL,
        dimensions: EMBEDDING_DIMENSIONS,
      },
    ]);
  });

  it('commits a prefix independently and replays an interrupted running backfill', async () => {
    for (let index = 0; index < 65; index += 1) {
      await seedMessage('private-message-body');
    }
    let calls = 0;
    const failing = makeEmbedder(async (texts) => {
      calls += 1;
      if (calls > 1) {
        throw new EmbeddingUpstreamError(500, 'provider-secret-body');
      }
      return texts.map(() => oneHot(0));
    });

    const error = await expectBackfillError(
      backfillEmbeddings(pg.url, failing),
    );
    expect(error.result).toEqual({
      completed: false,
      inserted: 64,
      skipped: 0,
      failed: 1,
      requests: 5,
    });
    expect(calls).toBe(5);
    expect(await embeddingCount()).toBe(64);
    expect(await backfillStatus()).toBe('failed');
    expect(error.message).not.toContain('provider-secret-body');
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(
      'provider-secret-body',
    );
    expect(JSON.stringify(logSpy.mock.calls)).not.toContain(
      'private-message-body',
    );

    await pool.query(
      `UPDATE embedding_backfill_state SET status = 'running' WHERE id = 1`,
    );
    expect(await backfillStatus()).toBe('running');
    const replay = await backfillEmbeddings(
      pg.url,
      makeEmbedder(async (texts) => texts.map(() => oneHot(0))),
    );
    expect(replay).toEqual({
      completed: true,
      inserted: 1,
      skipped: 64,
      failed: 0,
      requests: 1,
    });
    expect(await embeddingCount()).toBe(65);
  });

  it('limits batch characters, truncates inputs, and paces requests', async () => {
    process.env.EMBEDDING_BACKFILL_REQUEST_INTERVAL_MS = '30';
    for (let index = 0; index < 26; index += 1) {
      await seedMessage('x'.repeat(5000));
    }
    const sizes: number[] = [];
    const totals: number[] = [];
    const startedAt: number[] = [];
    const embeddings = makeEmbedder(async (texts) => {
      sizes.push(texts.length);
      totals.push(texts.reduce((sum, text) => sum + text.length, 0));
      startedAt.push(Date.now());
      return texts.map(() => oneHot(0));
    });

    const result = await backfillEmbeddings(pg.url, embeddings);
    expect(result.inserted).toBe(26);
    expect(result.requests).toBe(2);
    expect(sizes).toEqual([25, 1]);
    expect(totals).toEqual([100_000, 4000]);
    expect(startedAt[1] - startedAt[0]).toBeGreaterThanOrEqual(25);
  });

  it('handles concurrent writes and deletes and catches a final-delta insert', async () => {
    const first = await seedMessage('first', 10);
    const deleted = await seedMessage('deleted', 20);
    let lateId = '';
    let calls = 0;
    const embeddings = makeEmbedder(async (texts) => {
      calls += 1;
      if (calls === 1) {
        await seedEmbedding(first.id);
        await pool.query('DELETE FROM messages WHERE id = $1', [deleted.id]);
        lateId = (await seedMessage('late delta', 15)).id;
      }
      return texts.map(() => oneHot(0));
    });

    const result = await backfillEmbeddings(pg.url, embeddings);
    expect(result).toEqual({
      completed: true,
      inserted: 1,
      skipped: 2,
      failed: 0,
      requests: 2,
    });
    expect(calls).toBe(2);
    expect(await embeddingCount()).toBe(2);
    const late = await pool.query(
      'SELECT 1 FROM message_embeddings WHERE message_id = $1',
      [lateId],
    );
    expect(late.rows).toHaveLength(1);
  });

  it('retries 429, 5xx, and timeouts with bounded attempts', async () => {
    await seedMessage('retry me');
    const failures: unknown[] = [
      Object.assign(new EmbeddingUpstreamError(429, 'private'), {
        headers: { 'retry-after': '0' },
      }),
      new EmbeddingUpstreamError(500, 'private'),
      Object.assign(new Error('timeout'), { name: 'TimeoutError' }),
    ];
    let calls = 0;
    const embeddings = makeEmbedder(async (texts) => {
      const failure = failures[calls];
      calls += 1;
      if (failure) {
        throw failure;
      }
      return texts.map(() => oneHot(0));
    });

    const result = await backfillEmbeddings(pg.url, embeddings);
    expect(result).toEqual({
      completed: true,
      inserted: 1,
      skipped: 0,
      failed: 0,
      requests: 4,
    });
    expect(calls).toBe(4);
  });

  it('honors Retry-After from the real provider response', async () => {
    await seedMessage('retry after');
    let requests = 0;
    const server = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        requests += 1;
        if (requests === 1) {
          res.writeHead(429, {
            'Content-Type': 'application/json',
            'Retry-After': '1',
          });
          res.end('provider-secret-body');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ embedding: oneHot(0) }] }));
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );

    try {
      const { port } = server.address() as AddressInfo;
      process.env.EMBEDDING_API_KEY = 'test-key';
      process.env.EMBEDDING_BASE_URL = `http://127.0.0.1:${port}`;
      process.env.EMBEDDING_MODEL = MODEL;
      process.env.EMBEDDING_DIMENSIONS = String(EMBEDDING_DIMENSIONS);
      const embeddings = new EmbeddingsService(
        new BackfillEmbeddingClient(process.env.EMBEDDING_BASE_URL, 'test-key'),
      );

      const startedAt = Date.now();
      const result = await backfillEmbeddings(pg.url, embeddings);
      expect(result).toMatchObject({
        completed: true,
        inserted: 1,
        requests: 2,
      });
      expect(requests).toBe(2);
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
      expect(JSON.stringify(logSpy.mock.calls)).not.toContain(
        'provider-secret-body',
      );
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections();
      });
    }
  });

  it('honors a finite Retry-After over 30 seconds with fake timers', async () => {
    await seedMessage('long retry');
    jest.useFakeTimers();
    let run:
      Promise<Awaited<ReturnType<typeof backfillEmbeddings>>> | undefined;

    try {
      let calls = 0;
      let notifyRetryDelayRead: () => void = () => undefined;
      const retryDelayRead = new Promise<void>((resolve) => {
        notifyRetryDelayRead = resolve;
      });
      const embeddings = makeEmbedder(async (texts) => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new EmbeddingUpstreamError(429, 'private'), {
            headers: {
              get: (name: string) => {
                if (name === 'retry-after') {
                  notifyRetryDelayRead();
                  return '60';
                }
                return null;
              },
            },
          });
        }
        return texts.map(() => oneHot(0));
      });

      run = backfillEmbeddings(pg.url, embeddings);
      await retryDelayRead;
      expect(calls).toBe(1);
      await jest.advanceTimersByTimeAsync(59_999);
      expect(calls).toBe(1);
      await jest.advanceTimersByTimeAsync(1);

      const result = await run;
      expect(result).toMatchObject({
        completed: true,
        inserted: 1,
        requests: 2,
      });
      expect(calls).toBe(2);
    } finally {
      if (run) {
        await jest.runAllTimersAsync();
        await run.catch(() => undefined);
      }
      jest.useRealTimers();
    }
  });

  const malformedSuccessPayloads: Array<[string, unknown]> = [
    ['null document', null],
    ['non-array data', { data: {} }],
    ['null entry', { data: [null] }],
    ['missing embedding', { data: [{}] }],
    ['non-array embedding', { data: [{ embedding: {} }] }],
  ];

  it.each(malformedSuccessPayloads)(
    'rejects a malformed success payload with %s without retrying',
    async (_label, payload) => {
      await seedMessage('bad payload');
      let requests = 0;
      const server = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          requests += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(payload));
        });
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );

      try {
        const { port } = server.address() as AddressInfo;
        process.env.EMBEDDING_API_KEY = 'test-key';
        process.env.EMBEDDING_BASE_URL = `http://127.0.0.1:${port}`;
        process.env.EMBEDDING_MODEL = MODEL;
        process.env.EMBEDDING_DIMENSIONS = String(EMBEDDING_DIMENSIONS);
        const embeddings = new EmbeddingsService(
          new BackfillEmbeddingClient(
            process.env.EMBEDDING_BASE_URL,
            'test-key',
          ),
        );

        const error = await expectBackfillError(
          backfillEmbeddings(pg.url, embeddings),
        );
        expect(error.message).toBe(
          'embedding provider returned a mismatched response',
        );
        expect(error.result).toMatchObject({
          completed: false,
          failed: 1,
          requests: 1,
        });
        expect(requests).toBe(1);
        expect(await backfillStatus()).toBe('failed');
      } finally {
        await new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeAllConnections();
        });
      }
    },
  );

  const malformedVectors: Array<[string, () => number[][]]> = [
    ['wrong dimensions', () => [oneHot(0, EMBEDDING_DIMENSIONS - 1)]],
    [
      'non-finite values',
      () => {
        const vector = oneHot(0);
        vector[0] = Number.NaN;
        return [vector];
      },
    ],
    ['wrong vector count', () => []],
  ];

  it.each(malformedVectors)(
    'rejects malformed vectors with %s without retrying',
    async (_label, vectors) => {
      await seedMessage('malformed');
      const embedTexts = jest.fn(async () => vectors());
      const error = await expectBackfillError(
        backfillEmbeddings(pg.url, makeEmbedder(embedTexts)),
      );
      expect(error.result).toMatchObject({
        completed: false,
        inserted: 0,
        failed: 1,
        requests: 1,
      });
      expect(embedTexts).toHaveBeenCalledTimes(1);
      expect(await embeddingCount()).toBe(0);
      expect(await backfillStatus()).toBe('failed');
    },
  );

  it.each([400, 401, 403, 404])(
    'fails fast on provider status %i without exposing its body',
    async (status) => {
      await seedMessage('rejected');
      const embedTexts = jest.fn(async () => {
        throw new EmbeddingUpstreamError(status, 'provider-secret-body');
      });
      const error = await expectBackfillError(
        backfillEmbeddings(pg.url, makeEmbedder(embedTexts)),
      );
      expect(error.result.requests).toBe(1);
      expect(error.result.failed).toBe(1);
      expect(embedTexts).toHaveBeenCalledTimes(1);
      expect(error.message).not.toContain('provider-secret-body');
      expect(await backfillStatus()).toBe('failed');
    },
  );

  it('aborts preflight on an unexpected stored model', async () => {
    const existing = await seedMessage('existing');
    await seedEmbedding(existing.id, 'another-model');
    await seedMessage('pending');
    const embedTexts = jest.fn(async (texts: string[]) =>
      texts.map(() => oneHot(0)),
    );

    const error = await expectBackfillError(
      backfillEmbeddings(pg.url, makeEmbedder(embedTexts)),
    );
    expect(error.message).toMatch(/unexpected embedding model or dimensions/);
    expect(error.result).toMatchObject({ skipped: 1, requests: 0 });
    expect(embedTexts).not.toHaveBeenCalled();
    expect(await embeddingCount()).toBe(1);
    expect(await backfillStatus()).toBe('failed');
  });

  it('aborts preflight on a configured dimension mismatch', async () => {
    await seedMessage('pending');
    const embedTexts = jest.fn(async (texts: string[]) =>
      texts.map(() => oneHot(0)),
    );
    const embeddings = {
      ...makeEmbedder(embedTexts),
      dimensions: EMBEDDING_DIMENSIONS - 1,
    };

    const error = await expectBackfillError(
      backfillEmbeddings(pg.url, embeddings),
    );
    expect(error.result.requests).toBe(0);
    expect(embedTexts).not.toHaveBeenCalled();
    expect(await backfillStatus()).toBe('failed');
  });

  it('fails fast when embedding configuration is missing', async () => {
    await seedMessage('pending');
    const embedTexts = jest.fn(async (texts: string[]) =>
      texts.map(() => oneHot(0)),
    );
    const embeddings = { ...makeEmbedder(embedTexts), enabled: false };

    const error = await expectBackfillError(
      backfillEmbeddings(pg.url, embeddings),
    );
    expect(error.result.requests).toBe(0);
    expect(embedTexts).not.toHaveBeenCalled();
    expect(await backfillStatus()).toBe('failed');
  });

  it('marks running during provider work and completed after the final delta', async () => {
    await seedMessage('status');
    let during = '';
    const embeddings = makeEmbedder(async (texts) => {
      during = await backfillStatus();
      return texts.map(() => oneHot(0));
    });

    const result = await backfillEmbeddings(pg.url, embeddings);
    expect(during).toBe('running');
    expect(result.completed).toBe(true);
    expect(await backfillStatus()).toBe('completed');
  });

  it('rejects an overlapping runner without overwriting running state', async () => {
    await seedMessage('locked');
    let notifyProviderStarted: () => void = () => undefined;
    const providerStarted = new Promise<void>((resolve) => {
      notifyProviderStarted = resolve;
    });
    let releaseProvider: () => void = () => undefined;
    const providerRelease = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const firstEmbedder = makeEmbedder(async (texts) => {
      notifyProviderStarted();
      await providerRelease;
      return texts.map(() => oneHot(0));
    });
    const secondEmbedTexts = jest.fn(async (texts: string[]) =>
      texts.map(() => oneHot(0)),
    );
    const firstPromise = backfillEmbeddings(pg.url, firstEmbedder);
    let firstResult: Awaited<ReturnType<typeof backfillEmbeddings>> | undefined;

    try {
      await providerStarted;
      expect(await backfillStatus()).toBe('running');

      const secondError = await expectBackfillError(
        backfillEmbeddings(pg.url, makeEmbedder(secondEmbedTexts)),
      );
      expect(secondError.message).toMatch(/already running/);
      expect(secondError.result).toMatchObject({
        completed: false,
        requests: 0,
      });
      expect(secondEmbedTexts).not.toHaveBeenCalled();
      expect(await backfillStatus()).toBe('running');

      releaseProvider();
      firstResult = await firstPromise;
    } finally {
      releaseProvider();
      await firstPromise.catch(() => undefined);
    }

    expect(firstResult).toMatchObject({ completed: true, inserted: 1 });
    expect(await backfillStatus()).toBe('completed');
  });

  it('fails instead of reporting completion when the message cap is exhausted', async () => {
    process.env.EMBEDDING_BACKFILL_MAX_MESSAGES = '1';
    await seedMessage('first');
    await seedMessage('second');
    const embeddings = makeEmbedder(async (texts) =>
      texts.map(() => oneHot(0)),
    );

    const error = await expectBackfillError(
      backfillEmbeddings(pg.url, embeddings),
    );
    expect(error.message).toMatch(/message cap exhausted/);
    expect(error.result).toEqual({
      completed: false,
      inserted: 1,
      skipped: 0,
      failed: 0,
      requests: 1,
    });
    expect(await embeddingCount()).toBe(1);
    expect(await backfillStatus()).toBe('failed');
  });

  it('fails instead of reporting completion when the request cap is exhausted', async () => {
    process.env.EMBEDDING_BACKFILL_MAX_REQUESTS = '1';
    await seedMessage('limited');
    const embedTexts = jest.fn(async () => {
      throw Object.assign(new EmbeddingUpstreamError(429, 'private'), {
        headers: { 'retry-after': '60' },
      });
    });

    const error = await expectBackfillError(
      backfillEmbeddings(pg.url, makeEmbedder(embedTexts)),
    );
    expect(error.message).toMatch(/request cap exhausted/);
    expect(error.result).toEqual({
      completed: false,
      inserted: 0,
      skipped: 0,
      failed: 1,
      requests: 1,
    });
    expect(embedTexts).toHaveBeenCalledTimes(1);
    expect(await backfillStatus()).toBe('failed');
  });

  it('fails closed when Retry-After exceeds the maximum Node timer delay', async () => {
    await seedMessage('excessive retry delay');
    const embedTexts = jest.fn(async () => {
      throw Object.assign(new EmbeddingUpstreamError(429, 'private'), {
        headers: { 'retry-after': '2147484' },
      });
    });

    const error = await expectBackfillError(
      backfillEmbeddings(pg.url, makeEmbedder(embedTexts)),
    );
    expect(error.message).toMatch(/maximum supported delay/);
    expect(error.result).toMatchObject({
      completed: false,
      failed: 1,
      requests: 1,
    });
    expect(embedTexts).toHaveBeenCalledTimes(1);
    expect(await backfillStatus()).toBe('failed');
  });
});
