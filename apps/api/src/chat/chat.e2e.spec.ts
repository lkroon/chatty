import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import { NestExpressApplication } from '@nestjs/platform-express';
import type { Request, Response, NextFunction } from 'express';
import type { ChatEvent, ChatRequest, ChatRunStatus } from '@contracts/chat';
import { ChatModule } from './chat.module';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { CONVERSATION_STORE } from './conversation-store';
import { InMemoryConversationStore } from './in-memory-conversation-store';
import { InMemoryUsageService, USAGE_SERVICE } from './in-memory-usage-service';
import { OpenrouterService } from '../openrouter/openrouter.service';

/**
 * End-to-end proof (real Node HTTP servers on both ends, no mocks) that
 * POST /chat delivers SSE progressively rather than as one buffered
 * lump, and that the wire framing matches `event: <type>\ndata:
 * <json>\n\n`. Stands in for the manual `curl -N` check described in the
 * task brief — same shape, automated so it runs with the rest of the
 * suite. This spins up a real `app.listen()`, not supertest's in-memory
 * transport, specifically so chunk-arrival timing is meaningful.
 */

async function startFakeUpstream(
  handler: http.RequestListener,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** POSTs and resolves with each raw chunk plus when it arrived, without
 * buffering the whole response first (unlike supertest). */
function postAndCollectChunks(
  baseUrl: string,
  path: string,
  body: unknown,
): Promise<{ chunks: string[]; arrivedAt: number[]; status: number }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const url = new URL(path, baseUrl);
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: string[] = [];
        const arrivedAt: number[] = [];
        res.on('data', (d) => {
          chunks.push(d.toString('utf8'));
          arrivedAt.push(Date.now());
        });
        res.on('end', () =>
          resolve({ chunks, arrivedAt, status: res.statusCode ?? 0 }),
        );
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

async function postUntilDelta(
  baseUrl: string,
  body: unknown,
  onDelta: () => Promise<void>,
): Promise<string> {
  const controller = new AbortController();
  const response = await fetch(new URL('/chat', baseUrl), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: controller.signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`chat request failed (${response.status})`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let received = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      throw new Error('chat stream ended before a delta');
    }
    received += decoder.decode(value, { stream: true });
    if (received.includes('"type":"delta"')) {
      try {
        await onDelta();
      } finally {
        controller.abort();
      }
      return received;
    }
  }
}

async function waitForRun(
  baseUrl: string,
  requestId: string,
  status: ChatRunStatus['status'],
): Promise<ChatRunStatus> {
  let latest: ChatRunStatus | null = null;
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const response = await fetch(new URL(`/chat/runs/${requestId}/status`, baseUrl), {
      method: 'POST',
    });
    if (response.ok) {
      latest = (await response.json()) as ChatRunStatus;
      if (latest.status === status) {
        return latest;
      }
    }
    await sleep(20);
  }
  throw new Error(`chat run did not reach ${status}: ${JSON.stringify(latest)}`);
}

async function waitForAbortedAssistant(
  store: InMemoryConversationStore,
  conversationId: string,
) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const assistant = store
      .getConversation(conversationId)
      ?.messages.find((message) => message.role === 'assistant');
    if (assistant?.finishReason === 'aborted') {
      return assistant;
    }
    await sleep(20);
  }
  throw new Error('assistant was not finalized as aborted');
}

async function startChatApp(store: InMemoryConversationStore) {
  const moduleRef = await Test.createTestingModule({ imports: [ChatModule] })
    .overrideProvider(CONVERSATION_STORE)
    .useValue(store)
    .overrideProvider(USAGE_SERVICE)
    .useClass(InMemoryUsageService)
    .compile();
  moduleRef.get(OpenrouterService).getModels = () => [
    { id: 'glm-5.3', label: 'glm-5.3', family: 'test' },
  ];
  const app = moduleRef.createNestApplication<NestExpressApplication>();
  app.use((req: Request, _res: Response, next: NextFunction) => {
    (req as unknown as { session: { accountId?: string } }).session = {
      accountId: 'acct-e2e',
    };
    next();
  });
  await app.init();
  await app.listen(0);
  const address = app.getHttpServer().address() as AddressInfo;
  return { app, baseUrl: `http://127.0.0.1:${address.port}` };
}

describe('POST /chat (real HTTP end to end, fake upstream)', () => {
  it('delivers meta/delta/done as separate progressively-arriving SSE frames in our own event:/data: wire format', async () => {
    const fake = await startFakeUpstream(async (req, res) => {
      if (req.url === '/key') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: { label: 'test-key', usage: 0, limit: null },
          }),
        );
        return;
      }
      if (req.url === '/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            data: [
              {
                id: 'glm-5.3',
                canonical_slug: 'glm-5.3',
                name: 'glm-5.3',
                architecture: {
                  modality: 'text->text',
                  input_modalities: ['text'],
                  output_modalities: ['text'],
                  tokenizer: 'Other',
                  instruct_type: null,
                },
                supported_parameters: ['tools', 'tool_choice'],
                endpoints: ['/api/v1/chat/completions'],
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] })}\n\n`,
      );
      await sleep(25);
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'lo' } }] })}\n\n`,
      );
      await sleep(25);
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
      );
      res.end();
    });

    process.env.OPENROUTER_BASE_URL = fake.baseUrl;
    process.env.OPENROUTER_API_KEY = 'test-key';
    process.env.OPENROUTER_MODELS = '';

    const moduleRef = await Test.createTestingModule({
      imports: [ChatModule],
    })
      // This test proves HTTP/SSE transport behavior without requiring the
      // integration-test Postgres harness. Production uses the Postgres
      // bindings from ChatModule itself.
      .overrideProvider(CONVERSATION_STORE)
      .useClass(InMemoryConversationStore)
      .overrideProvider(USAGE_SERVICE)
      .useClass(InMemoryUsageService)
      .compile();

    moduleRef.get(OpenrouterService).getModels = () => [
      { id: 'glm-5.3', label: 'glm-5.3', family: 'test' },
    ];

    const app = moduleRef.createNestApplication<NestExpressApplication>();
    // Stand-in for express-session + workstream B's guard, neither of
    // which this module depends on directly — only req.session.accountId
    // needs to exist, per the A<->B seam in main.ts.
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as unknown as { session: { accountId?: string } }).session = {
        accountId: 'acct-e2e',
      };
      next();
    });
    await app.init();
    await app.listen(0);

    try {
      const address = app.getHttpServer().address() as AddressInfo;
      const { chunks, arrivedAt, status } = await postAndCollectChunks(
        `http://127.0.0.1:${address.port}`,
        '/chat',
        {
          model: 'glm-5.3',
          content: 'hi there',
        },
      );

      expect(status).toBe(200);

      // Progressive delivery: at least 3 separate TCP-level chunks
      // arrived (not one buffered lump), spaced out in time matching the
      // fake upstream's staggered writes.
      expect(chunks.length).toBeGreaterThanOrEqual(3);
      expect(
        arrivedAt[arrivedAt.length - 1] - arrivedAt[0],
      ).toBeGreaterThanOrEqual(40);

      const full = chunks.join('');
      const frames = full
        .split('\n\n')
        .filter((f) => f.trim().length > 0)
        .map((f) => {
          const eventLine = f.split('\n').find((l) => l.startsWith('event: '));
          const dataLine = f.split('\n').find((l) => l.startsWith('data: '));
          return {
            event: eventLine?.slice('event: '.length),
            data: JSON.parse(dataLine!.slice('data: '.length)),
          };
        });

      expect(frames).toEqual([
        {
          event: 'meta',
          data: {
            type: 'meta',
            conversationId: expect.anything(),
            messageId: expect.anything(),
          },
        },
        { event: 'delta', data: { type: 'delta', text: 'Hel' } },
        { event: 'delta', data: { type: 'delta', text: 'lo' } },
        { event: 'done', data: { type: 'done', finishReason: 'stop' } },
      ]);
    } finally {
      await app.close();
      await fake.close();
    }
  }, 15000);

  it('finishes and persists the response after the browser disconnects', async () => {
    let releaseUpstream: () => void = () => undefined;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = () => resolve();
    });
    const fake = await startFakeUpstream(async (req, res) => {
      if (req.url === '/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'glm-5.3' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] })}\n\n`,
      );
      await upstreamGate;
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'lo' } }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
      );
      res.end();
    });
    process.env.OPENROUTER_BASE_URL = fake.baseUrl;
    process.env.OPENROUTER_API_KEY = 'test-key';
    process.env.OPENROUTER_MODELS = '';
    const store = new InMemoryConversationStore();
    const { app, baseUrl } = await startChatApp(store);
    const requestId = '123e4567-e89b-42d3-a456-426614174002';

    try {
      await postUntilDelta(
        baseUrl,
        { model: 'glm-5.3', content: 'hi', requestId },
        async () => undefined,
      );
      releaseUpstream();
      const status = await waitForRun(baseUrl, requestId, 'done');
      const conversation = store.getConversation(status.conversationId!);
      const assistant = conversation?.messages.find((message) => message.role === 'assistant');

      expect(status.conversationId).toEqual(expect.any(String));
      expect(assistant?.content).toBe('Hello');
      expect(assistant?.finishReason).toBeNull();

      const retained = await fetch(new URL(`/chat/runs/${requestId}/status`, baseUrl), {
        method: 'POST',
      });
      expect(retained.status).toBe(200);
      const acknowledged = await fetch(
        new URL(`/chat/runs/${requestId}/acknowledge`, baseUrl),
        { method: 'POST' },
      );
      expect(acknowledged.status).toBe(204);
      const removed = await fetch(new URL(`/chat/runs/${requestId}/status`, baseUrl), {
        method: 'POST',
      });
      expect(removed.status).toBe(404);
    } finally {
      releaseUpstream();
      await app.close();
      await fake.close();
    }
  }, 15000);

  it('retains disconnect-abort for legacy requests without a requestId', async () => {
    let releaseUpstream: () => void = () => undefined;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = () => resolve();
    });
    const fake = await startFakeUpstream(async (req, res) => {
      if (req.url === '/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'glm-5.3' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`,
      );
      await upstreamGate;
      res.end();
    });
    process.env.OPENROUTER_BASE_URL = fake.baseUrl;
    process.env.OPENROUTER_API_KEY = 'test-key';
    process.env.OPENROUTER_MODELS = '';
    const store = new InMemoryConversationStore();
    const { app, baseUrl } = await startChatApp(store);

    try {
      const received = await postUntilDelta(
        baseUrl,
        { model: 'glm-5.3', content: 'hi' },
        async () => undefined,
      );
      const metaFrame = received
        .split('\n\n')
        .find((frame) => frame.includes('"type":"meta"'));
      const data = metaFrame
        ?.split('\n')
        .find((line) => line.startsWith('data: '));
      if (!data) {
        throw new Error('meta frame missing');
      }
      const meta = JSON.parse(data.slice('data: '.length)) as ChatEvent;
      if (meta.type !== 'meta') {
        throw new Error('meta event missing');
      }
      const assistant = await waitForAbortedAssistant(store, meta.conversationId);

      expect(assistant.content).toBe('partial');
      expect(assistant.finishReason).toBe('aborted');
    } finally {
      releaseUpstream();
      await app.close();
      await fake.close();
    }
  }, 15000);

  it('honours a cancellation that arrives before the chat POST', async () => {
    let completions = 0;
    const fake = await startFakeUpstream(async (req, res) => {
      if (req.url === '/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'glm-5.3' }] }));
        return;
      }
      completions += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end();
    });
    process.env.OPENROUTER_BASE_URL = fake.baseUrl;
    process.env.OPENROUTER_API_KEY = 'test-key';
    process.env.OPENROUTER_MODELS = '';
    const store = new InMemoryConversationStore();
    const { app, baseUrl } = await startChatApp(store);
    const requestId = '123e4567-e89b-42d3-a456-426614174005';

    try {
      const cancel = await fetch(new URL(`/chat/runs/${requestId}`, baseUrl), {
        method: 'DELETE',
      });
      expect(cancel.status).toBe(204);
      const result = await postAndCollectChunks(baseUrl, '/chat', {
        model: 'glm-5.3',
        content: 'hi',
        requestId,
      });
      const status = await fetch(new URL(`/chat/runs/${requestId}/status`, baseUrl), {
        method: 'POST',
      });

      expect(result.status).toBe(200);
      expect(result.chunks.join('')).toBe('');
      expect(status.status).toBe(404);
      expect(completions).toBe(0);
    } finally {
      await app.close();
      await fake.close();
    }
  }, 15000);

  it('cancels generation only through the explicit run cancellation endpoint', async () => {
    let releaseUpstream: () => void = () => undefined;
    const upstreamGate = new Promise<void>((resolve) => {
      releaseUpstream = () => resolve();
    });
    const fake = await startFakeUpstream(async (req, res) => {
      if (req.url === '/models') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ id: 'glm-5.3' }] }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: { content: 'partial' } }] })}\n\n`,
      );
      await upstreamGate;
      res.write(
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
      );
      res.end();
    });
    process.env.OPENROUTER_BASE_URL = fake.baseUrl;
    process.env.OPENROUTER_API_KEY = 'test-key';
    process.env.OPENROUTER_MODELS = '';
    const store = new InMemoryConversationStore();
    const { app, baseUrl } = await startChatApp(store);
    const requestId = '123e4567-e89b-42d3-a456-426614174003';
    let conversationId: string | null = null;

    try {
      await postUntilDelta(
        baseUrl,
        { model: 'glm-5.3', content: 'hi', requestId },
        async () => {
          const statusResponse = await fetch(
            new URL(`/chat/runs/${requestId}/status`, baseUrl),
            { method: 'POST' },
          );
          const status = (await statusResponse.json()) as ChatRunStatus;
          conversationId = status.conversationId;
          const response = await fetch(new URL(`/chat/runs/${requestId}`, baseUrl), {
            method: 'DELETE',
          });
          expect(response.status).toBe(204);
          const finalized = store
            .getConversation(conversationId!)
            ?.messages.find((message) => message.role === 'assistant');
          expect(finalized?.finishReason).toBe('aborted');
        },
      );
      const assistant = await waitForAbortedAssistant(store, conversationId!);

      expect(assistant.content).toBe('partial');
      expect(assistant.finishReason).toBe('aborted');
    } finally {
      releaseUpstream();
      await app.close();
      await fake.close();
    }
  }, 15000);

  it('rejects an unknown model before consuming quota or creating an exchange', async () => {
    const usage = new InMemoryUsageService();
    const store = new InMemoryConversationStore();
    const moduleRef = await Test.createTestingModule({ imports: [ChatModule] })
      .overrideProvider(CONVERSATION_STORE)
      .useValue(store)
      .overrideProvider(USAGE_SERVICE)
      .useValue(usage)
      .overrideProvider(OpenrouterService)
      .useValue({
        getModels: () => [{ id: 'allowed', label: 'allowed', family: 'test' }],
      })
      .compile();
    const app = moduleRef.createNestApplication<NestExpressApplication>();
    app.use((req: Request, _res: Response, next: NextFunction) => {
      (req as unknown as { session: { accountId?: string } }).session = {
        accountId: 'acct-e2e',
      };
      next();
    });
    await app.init();
    await app.listen(0);
    try {
      const address = app.getHttpServer().address() as AddressInfo;
      const result = await postAndCollectChunks(
        `http://127.0.0.1:${address.port}`,
        '/chat',
        {
          model: 'not-allowed',
          content: 'hi',
        },
      );
      expect(result.status).toBe(400);
      expect(await usage.consume('acct-e2e')).toEqual({ ok: true });
    } finally {
      await app.close();
    }
  });
});

describe('ChatController terminal delivery', () => {
  it('withholds done until the run has finished persisting', async () => {
    let releasePersistence: () => void = () => undefined;
    const persistenceGate = new Promise<void>((resolve) => {
      releasePersistence = () => resolve();
    });
    let markTerminal: () => void = () => undefined;
    const terminalEmitted = new Promise<void>((resolve) => {
      markTerminal = () => resolve();
    });
    const service = {
      isKnownModel: () => true,
      run: async (
        _accountId: string | undefined,
        _body: ChatRequest,
        emit: (event: ChatEvent) => void,
      ) => {
        emit({ type: 'meta', conversationId: 'c1', messageId: 'm1' });
        emit({ type: 'done', finishReason: 'stop' });
        markTerminal();
        await persistenceGate;
      },
    };
    const controller = new ChatController(service as unknown as ChatService);
    const writes: string[] = [];
    const res = {
      writable: true,
      destroyed: false,
      writableEnded: false,
      set() {
        return this;
      },
      flushHeaders: () => undefined,
      write(chunk: string) {
        writes.push(chunk);
        return true;
      },
      end() {
        this.writableEnded = true;
        this.writable = false;
      },
      on() {
        return this;
      },
    };
    const req = { session: { accountId: 'acct-1' } } as unknown as Request;

    const pending = controller.chat(req, res as unknown as Response, {
      model: 'model',
      content: 'hi',
      requestId: '123e4567-e89b-42d3-a456-426614174004',
    });
    await terminalEmitted;
    expect(writes.some((chunk) => chunk.includes('"type":"done"'))).toBe(false);

    releasePersistence();
    await pending;
    expect(writes.some((chunk) => chunk.includes('"type":"done"'))).toBe(true);
  });
});
