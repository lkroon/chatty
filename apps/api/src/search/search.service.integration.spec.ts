import { INestApplication, ServiceUnavailableException } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../db/schema';
import type { NextFunction, Request, Response } from 'express';
import { runMigrations } from '../db/run-migrations';
import {
  describeIfDocker,
  startTestPostgres,
  TestPostgres,
} from '../db/test-postgres';
import { disabledEmbedder, keywordEmbedder, oneHot } from '../embeddings/fake-embedder';
import { EMBEDDER } from '../embeddings/embeddings.service';
import { toVectorLiteral } from './vector-literal';
import { SearchModule } from './search.module';
import { SearchService } from './search.service';

// Integration test against a real, ephemeral pgvector container: seeded
// conversations + one-hot embeddings + a fake embedder for the query side,
// so ranking is asserted deterministically with zero network. Same
// shared-matcher discipline as conversations.service.integration.spec.ts
// (see the note there for why).

async function expectToReject(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error('expected promise to reject, but it resolved');
}

// 'alpha' → one-hot 0, 'beta' → one-hot 1, 'gamma' → one-hot 2 — both the
// seeded rows and the runtime query embedding come from this mapping.
const fakeEmbedder = keywordEmbedder(['alpha', 'beta', 'gamma']);

function vectorWithValues(values: number[]): number[] {
  const vector = new Array<number>(fakeEmbedder.dimensions).fill(0);
  values.forEach((value, index) => {
    vector[index] = value;
  });
  return vector;
}

interface SeededMessage {
  messageId: string;
  conversationId: string;
}

/** One conversation with one user message, optionally pre-embedded. */
async function seedMessage(
  pool: Pool,
  accountId: number,
  title: string,
  content: string,
  keywordIndex: number | null,
): Promise<SeededMessage> {
  const conv = await pool.query<{ id: string }>(
    `insert into conversations (account_id, title, model) values ($1, $2, 'm') returning id`,
    [accountId, title],
  );
  const msg = await pool.query<{ id: string }>(
    `insert into messages (conversation_id, role, content, model) values ($1, 'user', $2, 'm') returning id`,
    [conv.rows[0].id, content],
  );
  if (keywordIndex !== null) {
    await pool.query(
      `insert into message_embeddings (message_id, embedding, model) values ($1, $2::vector, 'fake-embedding-model')`,
      [msg.rows[0].id, toVectorLiteral(oneHot(keywordIndex))],
    );
  }
  return { messageId: msg.rows[0].id, conversationId: conv.rows[0].id };
}

describeIfDocker('SearchService (integration)', () => {
  let pg: TestPostgres;
  let pool: Pool;
  let service: SearchService;
  let accountAId: number;
  let accountBId: number;

  beforeAll(async () => {
    pg = await startTestPostgres();
    await runMigrations(pg.url);
    pool = new Pool({ connectionString: pg.url });
    service = new SearchService(drizzle(pool, { schema }), fakeEmbedder);
  }, 120_000);

  afterAll(async () => {
    await pool?.end();
    pg?.stop();
  });

  beforeEach(async () => {
    await pool.query(
      'TRUNCATE message_embeddings, messages, conversations, accounts, embedding_backfill_state RESTART IDENTITY CASCADE',
    );
    const { rows } = await pool.query<{ id: number }>(
      `INSERT INTO accounts (email) VALUES ('a@example.com'), ('b@example.com') RETURNING id`,
    );
    accountAId = rows[0].id;
    accountBId = rows[1].id;
    await pool.query(
      `INSERT INTO embedding_backfill_state (id, status, model, dimensions)
       VALUES (1, 'completed', $1, $2)`,
      [fakeEmbedder.model, fakeEmbedder.dimensions],
    );
  });

  it('ranks the semantically closest message first with a full SearchHit shape', async () => {
    const alpha = await seedMessage(pool, accountAId, 'Alpha chat', 'all about alpha', 0);
    const beta = await seedMessage(pool, accountAId, 'Beta chat', 'mostly beta', 1);

    const hits = await service.search(String(accountAId), 'alpha things');
    expect(hits.length).toBe(2);
    expect(hits[0].messageId).toBe(alpha.messageId);
    expect(hits[0].conversationId).toBe(alpha.conversationId);
    expect(hits[0].conversationTitle).toBe('Alpha chat');
    expect(hits[0].role).toBe('user');
    expect(hits[0].snippet).toBe('all about alpha');
    // Same keyword = orthogonal one-hots = cosine distance 0 = score 1.
    expect(hits[0].score).toBeCloseTo(1, 5);
    // Different keyword = distance 1 = score 0, and ranked second.
    expect(hits[1].messageId).toBe(beta.messageId);
    expect(hits[1].score).toBeCloseTo(0, 5);
    expect(hits[0].createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('prioritizes case-insensitive exact matches before the result limit', async () => {
    const closestExact = await seedMessage(
      pool,
      accountAId,
      'Closest exact',
      'news alpha',
      0,
    );
    const exact = await seedMessage(
      pool,
      accountAId,
      'Exact but semantically distant',
      'Daily NEWS roundup',
      1,
    );
    for (let index = 0; index < 21; index += 1) {
      await seedMessage(pool, accountAId, `Other ${index}`, 'alpha', 0);
    }
    const service = new SearchService(drizzle(pool, { schema }), {
      ...fakeEmbedder,
      embedText: async () => oneHot(0),
    });

    const hits = await service.search(String(accountAId), 'news');

    expect(hits).toHaveLength(20);
    expect(hits[0].messageId).toBe(closestExact.messageId);
    expect(hits[1].messageId).toBe(exact.messageId);
  });

  it("never returns another account's messages", async () => {
    const mine = await seedMessage(pool, accountAId, 'Mine', 'alpha for me', 0);
    const theirs = await seedMessage(pool, accountBId, 'Theirs', 'alpha for them', 0);

    const hits = await service.search(String(accountAId), 'alpha');
    expect(hits.map((hit) => hit.messageId)).toEqual([mine.messageId]);
    expect(hits.some((hit) => hit.messageId === theirs.messageId)).toBe(false);
  });

  it('snippets long content to the first 200 characters', async () => {
    const long = 'x'.repeat(300) + ' alpha';
    const seeded = await seedMessage(pool, accountAId, 'Long chat', long, 0);

    const hits = await service.search(String(accountAId), 'alpha');
    expect(hits[0].messageId).toBe(seeded.messageId);
    expect(hits[0].snippet.length).toBe(200);
    expect(hits[0].snippet).toBe('x'.repeat(200));
  });

  it('returns an empty array when the account has no embedded messages', async () => {
    await seedMessage(pool, accountBId, 'Theirs', 'alpha for them', 0);
    const hits = await service.search(String(accountAId), 'alpha');
    expect(hits).toEqual([]);
  });

  it.each(['pending', 'running', 'failed'])(
    'refuses search with ServiceUnavailableException while backfill state is %s',
    async (status) => {
      await pool.query(
        'UPDATE embedding_backfill_state SET status = $1 WHERE id = 1',
        [status],
      );
      const embedText = jest.fn();
      const unavailable = new SearchService(drizzle(pool, { schema }), {
        ...fakeEmbedder,
        embedText,
      });

      const err = await expectToReject(
        unavailable.search(String(accountAId), 'alpha'),
      );
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect((err as ServiceUnavailableException).message).toMatch(
        status === 'failed' ? /unavailable/ : /indexing/,
      );
      expect(embedText).not.toHaveBeenCalled();
    },
  );

  it('refuses completed state with missing metadata until reindexing', async () => {
    await pool.query(
      'UPDATE embedding_backfill_state SET model = NULL, dimensions = NULL WHERE id = 1',
    );
    const embedText = jest.fn();
    const unavailable = new SearchService(drizzle(pool, { schema }), {
      ...fakeEmbedder,
      embedText,
    });

    const err = await expectToReject(
      unavailable.search(String(accountAId), 'alpha'),
    );
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).message).toMatch(
      /metadata is missing; reindex embeddings/,
    );
    expect(embedText).not.toHaveBeenCalled();
  });

  it('refuses completed state when the embedding model differs', async () => {
    await pool.query(
      `UPDATE embedding_backfill_state SET model = 'stale-model' WHERE id = 1`,
    );
    const embedText = jest.fn();
    const unavailable = new SearchService(drizzle(pool, { schema }), {
      ...fakeEmbedder,
      embedText,
    });

    const err = await expectToReject(
      unavailable.search(String(accountAId), 'alpha'),
    );
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).message).toMatch(
      /embedding model differs.*reindex embeddings/,
    );
    expect(embedText).not.toHaveBeenCalled();
  });

  it('refuses completed state when the embedding dimensions differ', async () => {
    await pool.query(
      'UPDATE embedding_backfill_state SET dimensions = $1 WHERE id = 1',
      [fakeEmbedder.dimensions - 1],
    );
    const embedText = jest.fn();
    const unavailable = new SearchService(drizzle(pool, { schema }), {
      ...fakeEmbedder,
      embedText,
    });

    const err = await expectToReject(
      unavailable.search(String(accountAId), 'alpha'),
    );
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).message).toMatch(
      /embedding dimensions differ.*reindex embeddings/,
    );
    expect(embedText).not.toHaveBeenCalled();
  });

  const extremeVectors: Array<[string, number[]]> = [
    ['large', vectorWithValues([3.4e38, 3.4e38])],
    ['small', vectorWithValues([1e-30])],
  ];

  it('excludes an old-model row committed while the query embedding is in flight', async () => {
    const current = await seedMessage(
      pool,
      accountAId,
      'Current',
      'beta current',
      1,
    );
    let notifyProviderStarted: () => void = () => undefined;
    const providerStarted = new Promise<void>((resolve) => {
      notifyProviderStarted = resolve;
    });
    let releaseProvider: () => void = () => undefined;
    const providerRelease = new Promise<void>((resolve) => {
      releaseProvider = resolve;
    });
    const concurrent = new SearchService(drizzle(pool, { schema }), {
      ...fakeEmbedder,
      embedText: async () => {
        notifyProviderStarted();
        await providerRelease;
        return oneHot(0);
      },
    });

    const pending = concurrent.search(String(accountAId), 'alpha');
    await providerStarted;
    const stale = await seedMessage(
      pool,
      accountAId,
      'Stale',
      'alpha stale',
      null,
    );
    await pool.query(
      `INSERT INTO message_embeddings (message_id, embedding, model)
       VALUES ($1, $2::vector, 'old-model')`,
      [stale.messageId, toVectorLiteral(oneHot(0))],
    );
    releaseProvider();

    const hits = await pending;
    expect(hits.map((hit) => hit.messageId)).toEqual([current.messageId]);
    expect(Number.isFinite(hits[0].score)).toBe(true);
  });

  it('excludes an existing zero-norm row instead of ranking a NaN score', async () => {
    const valid = await seedMessage(
      pool,
      accountAId,
      'Valid',
      'beta valid',
      1,
    );
    const zero = await seedMessage(
      pool,
      accountAId,
      'Zero',
      'alpha zero',
      null,
    );
    await pool.query(
      `INSERT INTO message_embeddings (message_id, embedding, model)
       VALUES ($1, $2::vector, $3)`,
      [
        zero.messageId,
        toVectorLiteral(new Array<number>(fakeEmbedder.dimensions).fill(0)),
        fakeEmbedder.model,
      ],
    );

    const hits = await service.search(String(accountAId), 'alpha');
    expect(hits.map((hit) => hit.messageId)).toEqual([valid.messageId]);
    expect(Number.isFinite(hits[0].score)).toBe(true);
  });

  it.each(extremeVectors)(
    'excludes an existing %s unrankable row from ranking',
    async (_label, vector) => {
      const valid = await seedMessage(
        pool,
        accountAId,
        'Valid',
        'beta valid',
        1,
      );
      const invalid = await seedMessage(
        pool,
        accountAId,
        'Invalid',
        'alpha invalid',
        null,
      );
      await pool.query(
        `INSERT INTO message_embeddings (message_id, embedding, model)
         VALUES ($1, $2::vector, $3)`,
        [invalid.messageId, toVectorLiteral(vector), fakeEmbedder.model],
      );
      const fixture = await pool.query<{ distance: number }>(
        'SELECT (embedding <=> embedding) AS distance FROM message_embeddings WHERE message_id = $1',
        [invalid.messageId],
      );
      expect(Number.isFinite(fixture.rows[0].distance)).toBe(false);

      const hits = await service.search(String(accountAId), 'alpha');
      expect(hits.map((hit) => hit.messageId)).toEqual([valid.messageId]);
      expect(Number.isFinite(hits[0].score)).toBe(true);
    },
  );

  it('sanitizes embedding provider query failures as ServiceUnavailableException', async () => {
    const unavailable = new SearchService(drizzle(pool, { schema }), {
      ...fakeEmbedder,
      embedText: async () => {
        throw new Error('provider-secret-body');
      },
    });

    const err = await expectToReject(
      unavailable.search(String(accountAId), 'alpha'),
    );
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).message).toMatch(
      /provider request failed/,
    );
    expect((err as ServiceUnavailableException).message).not.toContain(
      'provider-secret-body',
    );
  });

  const invalidQueryVectors: Array<[string, unknown]> = [
    ['wrong dimensions', oneHot(0, fakeEmbedder.dimensions - 1)],
    ['zero norm', new Array<number>(fakeEmbedder.dimensions).fill(0)],
    ['float32 underflow', vectorWithValues([1e-50])],
    ['float32 overflow', vectorWithValues([1e100])],
    ['NaN', [Number.NaN, ...oneHot(0).slice(1)]],
    ['Infinity', [Number.POSITIVE_INFINITY, ...oneHot(0).slice(1)]],
    ['a malformed element', ['bad', ...oneHot(0).slice(1)]],
  ];

  it.each(invalidQueryVectors)(
    'refuses a provider query vector with %s',
    async (_label, vector) => {
      const unavailable = new SearchService(drizzle(pool, { schema }), {
        ...fakeEmbedder,
        embedText: async () => vector as number[],
      });

      const err = await expectToReject(
        unavailable.search(String(accountAId), 'alpha'),
      );
      expect(err).toBeInstanceOf(ServiceUnavailableException);
      expect((err as ServiceUnavailableException).message).toMatch(
        /invalid query vector; reindex embeddings/,
      );
    },
  );

  it.each(extremeVectors)(
    'normalizes %s query vectors before ranking',
    async (_label, vector) => {
      await seedMessage(pool, accountAId, 'Alpha', 'alpha', 0);
      await seedMessage(pool, accountAId, 'Beta', 'beta', 1);
      const extreme = new SearchService(drizzle(pool, { schema }), {
        ...fakeEmbedder,
        embedText: async () => vector,
      });

      const hits = await extreme.search(String(accountAId), 'alpha');
      expect(hits.length).toBe(2);
      expect(hits.every((hit) => Number.isFinite(hit.score))).toBe(true);
    },
  );

  it('refuses with ServiceUnavailableException when embeddings are not configured', async () => {
    await pool.query(
      `UPDATE embedding_backfill_state
          SET model = 'stale-model', dimensions = 1
        WHERE id = 1`,
    );
    const unconfigured = new SearchService(
      drizzle(pool, { schema }),
      disabledEmbedder(),
    );
    const err = await expectToReject(
      unconfigured.search(String(accountAId), 'alpha'),
    );
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).message).toBe(
      'search is unavailable because embeddings are not configured',
    );
  });
});

describeIfDocker('SearchModule wiring (integration)', () => {
  let pg: TestPostgres;
  let app: INestApplication;
  let accountId: number;

  beforeAll(async () => {
    pg = await startTestPostgres();
    await runMigrations(pg.url);
    process.env.DATABASE_URL = pg.url;

    const moduleRef = await Test.createTestingModule({
      imports: [SearchModule],
    })
      // The module's own EMBEDDER binding reads real env (absent in CI) —
      // the wiring test swaps in the deterministic fake instead, so what is
      // proven here is the DI graph and the route, not the provider.
      .overrideProvider(EMBEDDER)
      .useValue(fakeEmbedder)
      .compile();

    app = moduleRef.createNestApplication();
    // Same stand-in as the conversations wiring spec: just enough session
    // middleware for req.session.accountId.
    app.use((req: Request, _res: Response, next: NextFunction) => {
      const header = req.headers['x-test-account-id'];
      Object.defineProperty(req, 'session', {
        value: header ? { accountId: String(header) } : {},
        writable: true,
      });
      next();
    });
    await app.init();
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    pg?.stop();
  });

  beforeEach(async () => {
    const client = new Pool({ connectionString: pg.url });
    await client.query(
      'TRUNCATE message_embeddings, messages, conversations, accounts, embedding_backfill_state RESTART IDENTITY CASCADE',
    );
    const { rows } = await client.query<{ id: number }>(
      `INSERT INTO accounts (email) VALUES ('search-a@example.com') RETURNING id`,
    );
    accountId = rows[0].id;
    await client.query(
      `INSERT INTO embedding_backfill_state (id, status, model, dimensions)
       VALUES (1, 'completed', $1, $2)`,
      [fakeEmbedder.model, fakeEmbedder.dimensions],
    );
    await seedMessage(client, accountId, 'Alpha chat', 'all about alpha', 0);
    await client.end();
  });

  it('GET /search returns 401 with no session', async () => {
    await request(app.getHttpServer()).get('/search?q=alpha').expect(401);
  });

  it('GET /search returns 400 without a q parameter', async () => {
    await request(app.getHttpServer())
      .get('/search')
      .set('x-test-account-id', String(accountId))
      .expect(400);
    await request(app.getHttpServer())
      .get('/search?q=%20%20')
      .set('x-test-account-id', String(accountId))
      .expect(400);
  });

  it('GET /search returns 503 while indexing is incomplete', async () => {
    const client = new Pool({ connectionString: pg.url });
    try {
      await client.query(
        `UPDATE embedding_backfill_state SET status = 'pending' WHERE id = 1`,
      );
      const res = await request(app.getHttpServer())
        .get('/search?q=alpha')
        .set('x-test-account-id', String(accountId))
        .expect(503);
      expect(res.body.message).toMatch(/indexing/);
    } finally {
      await client.end();
    }
  });

  it('GET /search?q= returns the ranked hits for the session account', async () => {
    const res = await request(app.getHttpServer())
      .get('/search?q=alpha')
      .set('x-test-account-id', String(accountId))
      .expect(200);
    expect(res.body.length).toBe(1);
    expect(res.body[0].conversationTitle).toBe('Alpha chat');
    expect(res.body[0].snippet).toBe('all about alpha');
    expect(res.body[0].score).toBeCloseTo(1, 5);
  });
});
