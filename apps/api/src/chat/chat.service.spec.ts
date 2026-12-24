import type { ChatEvent, ChatRequest, ToolCallChip } from '@contracts/chat';
import { ChatService } from './chat.service';
import {
  ConversationStore,
  type ConversationHistoryMessage,
} from './conversation-store';
import {
  OpenrouterUpstreamError,
  OpenrouterChatCompletionParams,
  OpenrouterStreamChunk,
} from '../openrouter/openrouter-client.types';
import type { OpenrouterService } from '../openrouter/openrouter.service';
import {
  MAX_TOOL_FAILURES_PER_EXCHANGE,
  MAX_TOOL_ROUNDS,
} from '../tools/tool-budget';
import type {
  ToolActor,
  ToolDefinition,
  ToolExecutionResult,
  ToolRuntime,
} from '../tools/tool-runtime';
import type { ToolBudget } from '../tools/tool-budget';
import { PROPOSAL_TOOL_DEFINITIONS } from '../tools/proposal-tool-definitions';
import { TOOL_DEFINITIONS } from '../tools/tool-definitions';
import type { TaskListsService } from '../tasks/task-lists.service';

class FakeConversationStore implements ConversationStore {
  startExchangeCalls: unknown[] = [];
  finalizeCalls: unknown[] = [];
  saveToolCallsCalls: { assistantMessageId: string; chips: ToolCallChip[] }[] =
    [];
  nextResult = {
    conversationId: 'conv-1',
    assistantMessageId: 'msg-1',
    userMessageId: 'user-1',
  };
  history: ConversationHistoryMessage[] = [
    { role: 'user', content: 'previous turn' },
  ];
  historyCalls: unknown[] = [];

  async startExchange(input: {
    accountId: string;
    conversationId?: string;
    model: string;
    userContent: string;
    imageCount?: number;
  }) {
    this.startExchangeCalls.push(input);
    return this.nextResult;
  }

  async finalizeAssistantMessage(input: {
    assistantMessageId: string;
    content: string;
    aborted: boolean;
    cost?: number | null;
  }) {
    this.finalizeCalls.push(input);
  }

  async saveToolCalls(input: {
    assistantMessageId: string;
    chips: ToolCallChip[];
  }) {
    this.saveToolCallsCalls.push(input);
  }

  async getHistory(input: unknown) {
    this.historyCalls.push(input);
    return this.history;
  }
}

class FakeUsageService {
  consumeCalls: string[] = [];
  result: { ok: true } | { ok: false; reason: 'LIMIT_EXCEEDED' } = {
    ok: true,
  };

  async consume(accountId: string) {
    this.consumeCalls.push(accountId);
    return this.result;
  }
}

function fakeOpenrouterService(
  generatorFn: (
    params: OpenrouterChatCompletionParams,
  ) => AsyncGenerator<OpenrouterStreamChunk>,
): OpenrouterService {
  return {
    streamChatCompletion: generatorFn,
  } as unknown as OpenrouterService;
}

/** A no-op tool runtime — used by every test that doesn't exercise the tool loop (WEB_SEARCH_ENABLED unset). */
class NoopToolRuntime implements ToolRuntime {
  definitions() {
    return TOOL_DEFINITIONS;
  }
  async execute(): Promise<ToolExecutionResult> {
    throw new Error(
      'NoopToolRuntime.execute should never be called with tools disabled',
    );
  }
}

class FakeToolRuntime implements ToolRuntime {
  executeCalls: { name: string; rawArguments: string }[] = [];
  actors: ToolActor[] = [];
  results: ToolExecutionResult[] = [];
  toolDefinitions: ToolDefinition[] = TOOL_DEFINITIONS;

  definitions() {
    return this.toolDefinitions;
  }

  async execute(
    call: { name: string; rawArguments: string },
    budget: ToolBudget,
    _signal: AbortSignal,
    actor: ToolActor,
  ): Promise<ToolExecutionResult> {
    this.executeCalls.push(call);
    this.actors.push(actor);
    const canned = this.results.shift();
    // Mirrors the real runtime: a failed call is charged against the
    // exchange's failure allowance, which is what eventually withdraws
    // tools from the loop.
    if (canned?.status === 'failed') {
      budget.recordFailure();
    }
    return (
      canned ?? {
        status: 'done',
        content: 'no more canned results',
        label: 'done',
        sources: [],
      }
    );
  }
}

const body: ChatRequest = {
  model: 'glm-5.3',
  content: 'hello there',
  requestId: '123e4567-e89b-42d3-a456-426614174000',
};

function doneChunk(
  finishReason: string,
  extra: Partial<Extract<OpenrouterStreamChunk, { type: 'done' }>> = {},
) {
  return {
    type: 'done' as const,
    finishReason,
    toolCalls: undefined,
    cost: null,
    ...extra,
  };
}

/**
 * The account's task lists, as the prompt builder sees them. Empty unless a
 * test is about the list vocabulary: with no lists there is no extra prompt
 * paragraph, which is the shape every other test here asserts against.
 */
function fakeTaskLists(titles: string[] = []): TaskListsService {
  return {
    titlesForPrompt: jest.fn().mockResolvedValue(titles),
  } as unknown as TaskListsService;
}

describe('ChatService', () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('calls usage.consume() before touching the conversation store or openrouter', async () => {
    const order: string[] = [];
    const conversationStore = new FakeConversationStore();
    const originalStart =
      conversationStore.startExchange.bind(conversationStore);
    conversationStore.startExchange = async (input) => {
      order.push('startExchange');
      return originalStart(input);
    };
    const usageService = new FakeUsageService();
    const originalConsume = usageService.consume.bind(usageService);
    usageService.consume = async (accountId) => {
      order.push('usage.consume');
      return originalConsume(accountId);
    };

    async function* stream() {
      order.push('openrouter.stream');
      yield doneChunk('stop');
    }

    const service = new ChatService(
      conversationStore,
      usageService,
      fakeOpenrouterService(stream),
      new NoopToolRuntime(),
      fakeTaskLists(),
    );
    const events: ChatEvent[] = [];
    await service.run(
      'acct-1',
      body,
      (e) => events.push(e),
      new AbortController().signal,
    );

    expect(order).toEqual([
      'usage.consume',
      'startExchange',
      'openrouter.stream',
    ]);
  });

  it('emits UPSTREAM error and does not call usage/store when accountId is missing', async () => {
    const conversationStore = new FakeConversationStore();
    const usageService = new FakeUsageService();
    async function* stream() {
      yield doneChunk('stop');
    }
    const service = new ChatService(
      conversationStore,
      usageService,
      fakeOpenrouterService(stream),
      new NoopToolRuntime(),
      fakeTaskLists(),
    );
    const events: ChatEvent[] = [];
    await service.run(
      undefined,
      body,
      (e) => events.push(e),
      new AbortController().signal,
    );

    expect(events).toEqual([
      { type: 'error', code: 'UPSTREAM', message: 'Not authenticated' },
    ]);
    expect(usageService.consumeCalls).toEqual([]);
    expect(conversationStore.startExchangeCalls).toEqual([]);
  });

  it('emits LIMIT_EXCEEDED and stops before the conversation store / upstream when usage.consume() rejects', async () => {
    const conversationStore = new FakeConversationStore();
    const usageService = new FakeUsageService();
    usageService.result = { ok: false, reason: 'LIMIT_EXCEEDED' };
    async function* stream() {
      yield doneChunk('stop');
    }
    const service = new ChatService(
      conversationStore,
      usageService,
      fakeOpenrouterService(stream),
      new NoopToolRuntime(),
      fakeTaskLists(),
    );
    const events: ChatEvent[] = [];
    await service.run(
      'acct-1',
      body,
      (e) => events.push(e),
      new AbortController().signal,
    );

    expect(events).toEqual([
      {
        type: 'error',
        code: 'LIMIT_EXCEEDED',
        message: 'Daily message limit reached',
      },
    ]);
    expect(conversationStore.startExchangeCalls).toEqual([]);
  });

  it("emits meta first (using startExchange's ids), then deltas, then done, and finalizes with the full accumulated text", async () => {
    const conversationStore = new FakeConversationStore();
    conversationStore.nextResult = {
      conversationId: 'conv-42',
      assistantMessageId: 'msg-42',
      userMessageId: 'user-42',
    };
    const usageService = new FakeUsageService();
    async function* stream() {
      yield { type: 'delta' as const, text: 'Hel' };
      yield { type: 'delta' as const, text: 'lo' };
      yield doneChunk('stop');
    }
    const service = new ChatService(
      conversationStore,
      usageService,
      fakeOpenrouterService(stream),
      new NoopToolRuntime(),
      fakeTaskLists(),
    );
    const events: ChatEvent[] = [];
    await service.run(
      'acct-1',
      body,
      (e) => events.push(e),
      new AbortController().signal,
    );

    expect(events).toEqual([
      { type: 'meta', conversationId: 'conv-42', messageId: 'msg-42' },
      { type: 'delta', text: 'Hel' },
      { type: 'delta', text: 'lo' },
      { type: 'done', finishReason: 'stop' },
    ]);
    expect(conversationStore.finalizeCalls).toEqual([
      {
        assistantMessageId: 'msg-42',
        content: 'Hello',
        aborted: false,
        cost: null,
      },
    ]);
    // Called once even with no tool calls made (empty array, no-op per the interface doc).
    expect(conversationStore.saveToolCallsCalls).toEqual([
      { assistantMessageId: 'msg-42', chips: [] },
    ]);
  });

  it('prepends a system message ahead of stored history, and (tools disabled) sends no tools param', async () => {
    const conversationStore = new FakeConversationStore();
    const usageService = new FakeUsageService();
    let upstreamParams: OpenrouterChatCompletionParams | undefined;
    async function* stream(params: OpenrouterChatCompletionParams) {
      upstreamParams = params;
      yield doneChunk('stop');
    }
    await new ChatService(
      conversationStore,
      usageService,
      fakeOpenrouterService(stream),
      new NoopToolRuntime(),
      fakeTaskLists(),
    ).run(
      'acct-1',
      { ...body, conversationId: 'conv-1' },
      () => undefined,
      new AbortController().signal,
    );

    expect(upstreamParams?.tools).toBeUndefined();
    expect(upstreamParams?.messages).toEqual([
      { role: 'system', content: expect.stringContaining('helpful assistant') },
      { role: 'user', content: 'previous turn' },
      { role: 'user', content: 'hello there' },
    ]);
    expect(upstreamParams?.messages[0].content).toEqual(
      expect.stringContaining('helpful assistant'),
    );
    expect(String(upstreamParams?.messages[0].content)).not.toContain(
      'search the web',
    );
  });

  it('sends current images exactly once as text-first content parts and persists only their count', async () => {
    const conversationStore = new FakeConversationStore();
    const usageService = new FakeUsageService();
    let upstreamParams: OpenrouterChatCompletionParams | undefined;
    async function* stream(params: OpenrouterChatCompletionParams) {
      upstreamParams = params;
      yield doneChunk('stop');
    }
    const images = ['data:image/png;base64,AAAA', 'data:image/png;base64,BBBB'];

    await new ChatService(
      conversationStore,
      usageService,
      fakeOpenrouterService(stream),
      new NoopToolRuntime(),
      fakeTaskLists(),
    ).run(
      'acct-1',
      { model: 'vision', content: 'describe these', images },
      () => undefined,
      new AbortController().signal,
    );

    expect(conversationStore.startExchangeCalls[0]).toEqual(
      expect.objectContaining({ userContent: 'describe these', imageCount: 2 }),
    );
    expect(conversationStore.startExchangeCalls[0]).not.toHaveProperty(
      'images',
    );
    expect(conversationStore.historyCalls).toEqual([
      {
        accountId: 'acct-1',
        conversationId: 'conv-1',
        excludeMessageIds: ['user-1', 'msg-1'],
      },
    ]);
    expect(upstreamParams?.messages.at(-1)).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'describe these' },
        {
          type: 'image_url',
          image_url: { url: images[0], detail: 'auto' },
        },
        {
          type: 'image_url',
          image_url: { url: images[1], detail: 'auto' },
        },
      ],
    });
    expect(
      upstreamParams?.messages.filter((message) =>
        JSON.stringify(message).includes(images[0]),
      ).length,
    ).toBe(1);
  });

  it('omits empty text parts and leaves historical image-only turns out of provider history', async () => {
    const conversationStore = new FakeConversationStore();
    conversationStore.history = [
      { role: 'user', content: '', imageCount: 1 },
      { role: 'user', content: 'earlier text', imageCount: 1 },
    ];
    let upstreamParams: OpenrouterChatCompletionParams | undefined;
    async function* stream(params: OpenrouterChatCompletionParams) {
      upstreamParams = params;
      yield doneChunk('stop');
    }
    const image = 'data:image/png;base64,AAAA';

    await new ChatService(
      conversationStore,
      new FakeUsageService(),
      fakeOpenrouterService(stream),
      new NoopToolRuntime(),
      fakeTaskLists(),
    ).run(
      'acct-1',
      { model: 'vision', content: '', images: [image] },
      () => undefined,
      new AbortController().signal,
    );

    expect(upstreamParams?.messages).toEqual([
      { role: 'system', content: expect.stringContaining('helpful assistant') },
      { role: 'user', content: 'earlier text' },
      {
        role: 'user',
        content: [
          {
            type: 'image_url',
            image_url: { url: image, detail: 'auto' },
          },
        ],
      },
    ]);
  });

  it('maps a 429 OpenrouterUpstreamError to a RATE_LIMIT ChatEvent and finalizes with whatever streamed so far', async () => {
    const conversationStore = new FakeConversationStore();
    const usageService = new FakeUsageService();
    async function* stream(): AsyncGenerator<OpenrouterStreamChunk> {
      yield { type: 'delta', text: 'partial' };
      throw new OpenrouterUpstreamError(429, 'rate limited');
    }
    const service = new ChatService(
      conversationStore,
      usageService,
      fakeOpenrouterService(stream),
      new NoopToolRuntime(),
      fakeTaskLists(),
    );
    const events: ChatEvent[] = [];
    await service.run(
      'acct-1',
      body,
      (e) => events.push(e),
      new AbortController().signal,
    );

    expect(events).toEqual([
      { type: 'meta', conversationId: 'conv-1', messageId: 'msg-1' },
      { type: 'delta', text: 'partial' },
      { type: 'error', code: 'RATE_LIMIT', message: 'Upstream rate limited' },
    ]);
    expect(conversationStore.finalizeCalls).toEqual([
      {
        assistantMessageId: 'msg-1',
        content: 'partial',
        aborted: false,
        cost: null,
      },
    ]);
  });

  it('maps a 500 OpenrouterUpstreamError to an UPSTREAM ChatEvent', async () => {
    const conversationStore = new FakeConversationStore();
    const usageService = new FakeUsageService();
    function stream(): AsyncGenerator<OpenrouterStreamChunk> {
      return (async function* () {
        yield* [];
        throw new OpenrouterUpstreamError(503, 'unavailable');
      })();
    }
    const service = new ChatService(
      conversationStore,
      usageService,
      fakeOpenrouterService(stream),
      new NoopToolRuntime(),
      fakeTaskLists(),
    );
    const events: ChatEvent[] = [];
    await service.run(
      'acct-1',
      body,
      (e) => events.push(e),
      new AbortController().signal,
    );

    expect(events).toEqual([
      { type: 'meta', conversationId: 'conv-1', messageId: 'msg-1' },
      { type: 'error', code: 'UPSTREAM', message: 'Upstream error 503' },
    ]);
  });

  it('maps a non-2xx, non-429/5xx OpenrouterUpstreamError to UPSTREAM with the status in the message', async () => {
    const conversationStore = new FakeConversationStore();
    const usageService = new FakeUsageService();
    function stream(): AsyncGenerator<OpenrouterStreamChunk> {
      return (async function* () {
        yield* [];
        throw new OpenrouterUpstreamError(404, 'not found');
      })();
    }
    const service = new ChatService(
      conversationStore,
      usageService,
      fakeOpenrouterService(stream),
      new NoopToolRuntime(),
      fakeTaskLists(),
    );
    const events: ChatEvent[] = [];
    await service.run(
      'acct-1',
      body,
      (e) => events.push(e),
      new AbortController().signal,
    );

    const errorEvent = events[events.length - 1] as Extract<
      ChatEvent,
      { type: 'error' }
    >;
    expect(errorEvent.type).toBe('error');
    expect(errorEvent.code).toBe('UPSTREAM');
    expect(errorEvent.message).toContain('404');
  });

  it('on client abort (signal set + upstream throws an AbortError), emits no error event and finalizes with aborted:true and the partial text', async () => {
    const conversationStore = new FakeConversationStore();
    const usageService = new FakeUsageService();
    const abortController = new AbortController();

    async function* stream(): AsyncGenerator<OpenrouterStreamChunk> {
      yield { type: 'delta', text: 'Hel' };
      abortController.abort();
      // Mirrors what a real fetch() reader.read() does once its signal
      // fires mid-stream.
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    }

    const service = new ChatService(
      conversationStore,
      usageService,
      fakeOpenrouterService(stream),
      new NoopToolRuntime(),
      fakeTaskLists(),
    );
    const events: ChatEvent[] = [];
    await service.run(
      'acct-1',
      body,
      (e) => events.push(e),
      abortController.signal,
    );

    expect(events).toEqual([
      { type: 'meta', conversationId: 'conv-1', messageId: 'msg-1' },
      { type: 'delta', text: 'Hel' },
    ]);
    expect(conversationStore.finalizeCalls).toEqual([
      {
        assistantMessageId: 'msg-1',
        content: 'Hel',
        aborted: true,
        cost: null,
      },
    ]);
  });

  it('the defensive signal.aborted check stops emitting once abort is observed, even if the generator yields without throwing', async () => {
    const conversationStore = new FakeConversationStore();
    const usageService = new FakeUsageService();
    const abortController = new AbortController();

    async function* stream(): AsyncGenerator<OpenrouterStreamChunk> {
      yield { type: 'delta', text: 'Hel' };
      abortController.abort();
      yield { type: 'delta', text: 'lo (should not be emitted)' };
      yield doneChunk('stop');
    }

    const service = new ChatService(
      conversationStore,
      usageService,
      fakeOpenrouterService(stream),
      new NoopToolRuntime(),
      fakeTaskLists(),
    );
    const events: ChatEvent[] = [];
    await service.run(
      'acct-1',
      body,
      (e) => events.push(e),
      abortController.signal,
    );

    expect(events).toEqual([
      { type: 'meta', conversationId: 'conv-1', messageId: 'msg-1' },
      { type: 'delta', text: 'Hel' },
    ]);
    expect(conversationStore.finalizeCalls).toEqual([
      {
        assistantMessageId: 'msg-1',
        content: 'Hel',
        aborted: true,
        cost: null,
      },
    ]);
  });

  describe('tool loop (Wave 1.5, WEB_SEARCH_ENABLED=true)', () => {
    beforeEach(() => {
      process.env.WEB_SEARCH_ENABLED = 'true';
    });

    it('a fake upstream that requests one tool call then answers produces tool(running) -> tool(done) -> deltas -> one done, and exactly two upstream calls', async () => {
      const conversationStore = new FakeConversationStore();
      const usageService = new FakeUsageService();
      const toolRuntime = new FakeToolRuntime();
      toolRuntime.results = [
        {
          status: 'done',
          content: '1. Hacker News\nhttps://news.ycombinator.com\ntop stories',
          label: 'Searched "hacker news"',
          sources: [
            { title: 'Hacker News', url: 'https://news.ycombinator.com' },
          ],
        },
      ];

      let calls = 0;
      let seenToolsOnFirstCall: unknown;
      let seenToolsOnSecondCall: unknown;
      async function* stream(
        params: OpenrouterChatCompletionParams,
      ): AsyncGenerator<OpenrouterStreamChunk> {
        calls += 1;
        if (calls === 1) {
          seenToolsOnFirstCall = params.tools;
          yield doneChunk('tool_calls', {
            toolCalls: [
              {
                id: 'call-1',
                name: 'web_search',
                arguments: '{"query":"hacker news"}',
              },
            ],
          });
        } else {
          seenToolsOnSecondCall = params.tools;
          yield { type: 'delta', text: 'The top story is ' };
          yield { type: 'delta', text: 'X.' };
          yield doneChunk('stop');
        }
      }

      const service = new ChatService(
        conversationStore,
        usageService,
        fakeOpenrouterService(stream),
        toolRuntime,
        fakeTaskLists(),
      );
      const events: ChatEvent[] = [];
      await service.run(
        'acct-1',
        body,
        (e) => events.push(e),
        new AbortController().signal,
      );

      expect(calls).toBe(2);
      expect(seenToolsOnFirstCall).toBeDefined();
      expect(seenToolsOnSecondCall).toBeDefined(); // round 2 of 3 allowed rounds still offers tools
      expect(events[0]).toEqual({
        type: 'meta',
        conversationId: 'conv-1',
        messageId: 'msg-1',
      });
      expect(events[1]).toEqual({
        type: 'tool',
        chip: {
          callId: 'call-1',
          name: 'web_search',
          status: 'running',
          label: 'Searching…',
          sources: [],
        },
      });
      expect(events[2]).toEqual({
        type: 'tool',
        chip: {
          callId: 'call-1',
          name: 'web_search',
          status: 'done',
          label: 'Searched "hacker news"',
          sources: [
            { title: 'Hacker News', url: 'https://news.ycombinator.com' },
          ],
        },
      });
      expect(events[3]).toEqual({ type: 'delta', text: 'The top story is ' });
      expect(events[4]).toEqual({ type: 'delta', text: 'X.' });
      expect(events[5]).toEqual({ type: 'done', finishReason: 'stop' });
      expect(events).toHaveLength(6);

      expect(toolRuntime.executeCalls).toEqual([
        { name: 'web_search', rawArguments: '{"query":"hacker news"}' },
      ]);
      expect(conversationStore.finalizeCalls).toEqual([
        {
          assistantMessageId: 'msg-1',
          content: 'The top story is X.',
          aborted: false,
          cost: null,
        },
      ]);
      expect(conversationStore.saveToolCallsCalls).toEqual([
        {
          assistantMessageId: 'msg-1',
          chips: [
            {
              callId: 'call-1',
              name: 'web_search',
              status: 'done',
              label: 'Searched "hacker news"',
              sources: [
                { title: 'Hacker News', url: 'https://news.ycombinator.com' },
              ],
            },
          ],
        },
      ]);
    });

    it('a fake that requests tools forever stops after MAX_TOOL_ROUNDS, and the final call carries no tools key', async () => {
      const conversationStore = new FakeConversationStore();
      const usageService = new FakeUsageService();
      const toolRuntime = new FakeToolRuntime();
      toolRuntime.results = Array.from({ length: MAX_TOOL_ROUNDS }, (_, i) => ({
        status: 'done' as const,
        content: `result ${i}`,
        label: `Searched "q${i}"`,
        sources: [],
      }));

      let calls = 0;
      const toolsSeenPerCall: unknown[] = [];
      async function* stream(
        params: OpenrouterChatCompletionParams,
      ): AsyncGenerator<OpenrouterStreamChunk> {
        calls += 1;
        toolsSeenPerCall.push(params.tools);
        yield doneChunk('tool_calls', {
          toolCalls: [
            {
              id: `call-${calls}`,
              name: 'web_search',
              arguments: `{"query":"q${calls}"}`,
            },
          ],
        });
      }

      const service = new ChatService(
        conversationStore,
        usageService,
        fakeOpenrouterService(stream),
        toolRuntime,
        fakeTaskLists(),
      );
      const events: ChatEvent[] = [];
      await service.run(
        'acct-1',
        body,
        (e) => events.push(e),
        new AbortController().signal,
      );

      // MAX_TOOL_ROUNDS calls offered tools; the round after that is sent
      // with no tools key at all, forcing an answer — model keeps
      // returning tool_calls anyway (a hostile/broken model), so the loop
      // stops there rather than looping forever.
      expect(calls).toBe(MAX_TOOL_ROUNDS + 1);
      expect(
        toolsSeenPerCall
          .slice(0, MAX_TOOL_ROUNDS)
          .every((t) => t !== undefined),
      ).toBe(true);
      expect(toolsSeenPerCall[MAX_TOOL_ROUNDS]).toBeUndefined();

      const lastEvent = events[events.length - 1];
      expect(lastEvent).toEqual({ type: 'done', finishReason: 'tool_calls' });
    });

    it('withdraws tools once the exchange has spent its failure allowance, before rounds run out', async () => {
      const conversationStore = new FakeConversationStore();
      const usageService = new FakeUsageService();
      const toolRuntime = new FakeToolRuntime();
      // Every call fails, the way a run of malformed tool arguments did.
      toolRuntime.results = Array.from(
        { length: MAX_TOOL_FAILURES_PER_EXCHANGE },
        () => ({
          status: 'failed' as const,
          content:
            'Invalid arguments for web_fetch. Answer with what you already have.',
          label: "Couldn't run web_fetch",
          sources: [],
        }),
      );

      let calls = 0;
      const toolsSeenPerCall: unknown[] = [];
      async function* stream(
        params: OpenrouterChatCompletionParams,
      ): AsyncGenerator<OpenrouterStreamChunk> {
        calls += 1;
        toolsSeenPerCall.push(params.tools);
        yield doneChunk('tool_calls', {
          toolCalls: [
            {
              id: `call-${calls}`,
              name: 'web_fetch',
              arguments: '{"url":"https://a.example"}',
            },
          ],
        });
      }

      const service = new ChatService(
        conversationStore,
        usageService,
        fakeOpenrouterService(stream),
        toolRuntime,
        fakeTaskLists(),
      );
      const events: ChatEvent[] = [];
      await service.run(
        'acct-1',
        body,
        (e) => events.push(e),
        new AbortController().signal,
      );

      // One round per failure, then one final round with no tools key —
      // and that is strictly fewer rounds than MAX_TOOL_ROUNDS would have
      // allowed, which is the whole point: the user does not sit through
      // five rounds of the same failure.
      expect(calls).toBe(MAX_TOOL_FAILURES_PER_EXCHANGE + 1);
      expect(calls).toBeLessThan(MAX_TOOL_ROUNDS + 1);
      expect(toolsSeenPerCall[MAX_TOOL_FAILURES_PER_EXCHANGE]).toBeUndefined();
      expect(toolRuntime.executeCalls).toHaveLength(
        MAX_TOOL_FAILURES_PER_EXCHANGE,
      );
    });

    it('resolves the right chip when two calls in one round share a callId', async () => {
      const conversationStore = new FakeConversationStore();
      const usageService = new FakeUsageService();
      const toolRuntime = new FakeToolRuntime();
      toolRuntime.results = [
        { status: 'done', content: 'a', label: 'Read a.example', sources: [] },
        { status: 'done', content: 'b', label: 'Read b.example', sources: [] },
      ];

      let calls = 0;
      async function* stream(): AsyncGenerator<OpenrouterStreamChunk> {
        calls += 1;
        if (calls === 1) {
          // An upstream that omits ids used to collapse both calls onto
          // callId '', leaving the second chip stuck on 'running'.
          yield doneChunk('tool_calls', {
            toolCalls: [
              {
                id: '',
                name: 'web_fetch',
                arguments: '{"url":"https://a.example"}',
              },
              {
                id: '',
                name: 'web_fetch',
                arguments: '{"url":"https://b.example"}',
              },
            ],
          });
          return;
        }
        yield { type: 'delta', text: 'done' };
        yield doneChunk('stop');
      }

      const service = new ChatService(
        conversationStore,
        usageService,
        fakeOpenrouterService(stream),
        toolRuntime,
        fakeTaskLists(),
      );
      await service.run('acct-1', body, () => {}, new AbortController().signal);

      const saved = conversationStore.saveToolCallsCalls[0].chips;
      expect(saved).toHaveLength(2);
      expect(saved.map((c) => c.label)).toEqual([
        'Read a.example',
        'Read b.example',
      ]);
      expect(saved.every((c) => c.status === 'done')).toBe(true);
    });

    it('a failing execute still yields an answer and no error event', async () => {
      const conversationStore = new FakeConversationStore();
      const usageService = new FakeUsageService();
      const toolRuntime = new FakeToolRuntime();
      toolRuntime.results = [
        {
          status: 'failed',
          content:
            'Search failed: provider unreachable. Answer from your own knowledge and say the lookup failed.',
          label: 'Couldn\'t search "q"',
          sources: [],
        },
      ];

      let calls = 0;
      async function* stream(): AsyncGenerator<OpenrouterStreamChunk> {
        calls += 1;
        if (calls === 1) {
          yield doneChunk('tool_calls', {
            toolCalls: [
              { id: 'call-1', name: 'web_search', arguments: '{"query":"q"}' },
            ],
          });
        } else {
          yield {
            type: 'delta',
            text: 'I could not search, but here is what I know.',
          };
          yield doneChunk('stop');
        }
      }

      const service = new ChatService(
        conversationStore,
        usageService,
        fakeOpenrouterService(stream),
        toolRuntime,
        fakeTaskLists(),
      );
      const events: ChatEvent[] = [];
      await service.run(
        'acct-1',
        body,
        (e) => events.push(e),
        new AbortController().signal,
      );

      expect(events.some((e) => e.type === 'error')).toBe(false);
      const toolDoneEvent = events.find(
        (e) => e.type === 'tool' && e.chip.status === 'failed',
      );
      expect(toolDoneEvent).toBeDefined();
      const doneEvent = events[events.length - 1];
      expect(doneEvent).toEqual({ type: 'done', finishReason: 'stop' });
    });

    it('abort mid-tool persists the partial message and the chips (running coerced to failed)', async () => {
      const conversationStore = new FakeConversationStore();
      const usageService = new FakeUsageService();
      const abortController = new AbortController();
      const toolRuntime: ToolRuntime = {
        definitions: () => TOOL_DEFINITIONS,
        execute: async () => {
          abortController.abort();
          return {
            status: 'done',
            content: 'result',
            label: 'Searched "q"',
            sources: [],
          };
        },
      };

      async function* stream(): AsyncGenerator<OpenrouterStreamChunk> {
        yield { type: 'delta', text: 'partial' };
        yield doneChunk('tool_calls', {
          toolCalls: [
            { id: 'call-1', name: 'web_search', arguments: '{"query":"q"}' },
          ],
        });
      }

      const service = new ChatService(
        conversationStore,
        usageService,
        fakeOpenrouterService(stream),
        toolRuntime,
        fakeTaskLists(),
      );
      const events: ChatEvent[] = [];
      await service.run(
        'acct-1',
        body,
        (e) => events.push(e),
        abortController.signal,
      );

      expect(events.some((e) => e.type === 'error')).toBe(false);
      expect(events.some((e) => e.type === 'done')).toBe(false);
      expect(conversationStore.finalizeCalls).toEqual([
        {
          assistantMessageId: 'msg-1',
          content: 'partial',
          aborted: true,
          cost: null,
        },
      ]);
      // The running chip that was mid-flight when abort landed is still
      // saved (as 'running' — the store coerces it to 'failed', per
      // InMemoryConversationStore/PostgreSQL's saveToolCalls; the service
      // itself just passes along whatever chips exist).
      expect(conversationStore.saveToolCallsCalls[0].chips).toHaveLength(1);
      expect(conversationStore.saveToolCallsCalls[0].chips[0].callId).toBe(
        'call-1',
      );
    });

    it('offers tools to any model when web search is enabled', async () => {
      const conversationStore = new FakeConversationStore();
      const usageService = new FakeUsageService();
      const toolRuntime = new FakeToolRuntime();
      const definitions = [...TOOL_DEFINITIONS, ...PROPOSAL_TOOL_DEFINITIONS];
      toolRuntime.toolDefinitions = definitions;

      let seenTools: unknown = 'unset';
      async function* stream(
        params: OpenrouterChatCompletionParams,
      ): AsyncGenerator<OpenrouterStreamChunk> {
        seenTools = params.tools;
        yield { type: 'delta', text: 'hi' };
        yield doneChunk('stop');
      }

      const service = new ChatService(
        conversationStore,
        usageService,
        fakeOpenrouterService(stream),
        toolRuntime,
        fakeTaskLists(),
      );
      const events: ChatEvent[] = [];
      await service.run(
        'acct-1',
        { ...body, model: 'mistralai/mistral-5-flash' },
        (e) => events.push(e),
        new AbortController().signal,
      );

      expect(seenTools).toEqual(definitions);
      expect(events.some((e) => e.type === 'tool')).toBe(false);
      expect(toolRuntime.executeCalls).toEqual([]);
    });

    it('tells the tool runtime which account, conversation and message it is running for', async () => {
      const toolRuntime = new FakeToolRuntime();
      let calls = 0;
      async function* stream(): AsyncGenerator<OpenrouterStreamChunk> {
        calls += 1;
        if (calls === 1) {
          yield doneChunk('tool_calls', {
            toolCalls: [
              { id: 'call-1', name: 'web_search', arguments: '{"query":"x"}' },
            ],
          });
        } else {
          yield doneChunk('stop');
        }
      }

      const service = new ChatService(
        new FakeConversationStore(),
        new FakeUsageService(),
        fakeOpenrouterService(stream),
        toolRuntime,
        fakeTaskLists(),
      );
      await service.run(
        '7',
        body,
        () => undefined,
        new AbortController().signal,
      );

      // messageId is the assistant message this exchange is building — the
      // error log files a failure against it, and dies with it.
      expect(toolRuntime.actors).toEqual([
        { accountId: 7, conversationId: 'conv-1', messageId: 'msg-1' },
      ]);
    });

    it('carries a proposal card from the tool result onto the chip and the saved row', async () => {
      const conversationStore = new FakeConversationStore();
      const toolRuntime = new FakeToolRuntime();
      toolRuntime.toolDefinitions = [
        ...TOOL_DEFINITIONS,
        ...PROPOSAL_TOOL_DEFINITIONS,
      ];
      const card = {
        id: 'p1',
        kind: 'calendar_event' as const,
        status: 'pending' as const,
        title: 'Dentist',
        fields: [],
        chip: null,
        link: null,
        error: null,
        confirmable: true,
        expiresAt: '2026-09-08T09:59:00.000Z',
        conversationId: 'conv-1',
      };
      toolRuntime.results = [
        {
          status: 'done',
          content: 'Proposed — this has NOT happened yet.',
          label: 'Proposed: Dentist',
          sources: [],
          proposal: card,
        },
      ];

      let calls = 0;
      async function* stream(): AsyncGenerator<OpenrouterStreamChunk> {
        calls += 1;
        if (calls === 1) {
          yield doneChunk('tool_calls', {
            toolCalls: [
              {
                id: 'call-1',
                name: 'create_calendar_event',
                arguments: '{"title":"Dentist"}',
              },
            ],
          });
        } else {
          yield doneChunk('stop');
        }
      }

      const service = new ChatService(
        conversationStore,
        new FakeUsageService(),
        fakeOpenrouterService(stream),
        toolRuntime,
        fakeTaskLists(),
      );
      const events: ChatEvent[] = [];
      await service.run(
        '7',
        body,
        (e) => events.push(e),
        new AbortController().signal,
      );

      expect(events[1]).toEqual({
        type: 'tool',
        chip: {
          callId: 'call-1',
          name: 'create_calendar_event',
          status: 'running',
          label: 'Preparing…',
          sources: [],
        },
      });
      expect(events[2]).toEqual({
        type: 'tool',
        chip: {
          callId: 'call-1',
          name: 'create_calendar_event',
          status: 'done',
          label: 'Proposed: Dentist',
          sources: [],
          proposal: card,
        },
      });
      expect(conversationStore.saveToolCallsCalls[0].chips[0].proposal).toEqual(
        card,
      );
    });

    it('warns the model that a proposal is not an action, only when write tools are offered', async () => {
      async function collectSystemPrompt(
        definitions: ToolDefinition[],
      ): Promise<string> {
        const toolRuntime = new FakeToolRuntime();
        toolRuntime.toolDefinitions = definitions;
        let seen = '';
        async function* stream(
          params: OpenrouterChatCompletionParams,
        ): AsyncGenerator<OpenrouterStreamChunk> {
          seen = String(params.messages[0].content);
          yield doneChunk('stop');
        }
        const service = new ChatService(
          new FakeConversationStore(),
          new FakeUsageService(),
          fakeOpenrouterService(stream),
          toolRuntime,
          fakeTaskLists(),
        );
        await service.run(
          '7',
          body,
          () => undefined,
          new AbortController().signal,
        );
        return seen;
      }

      const withWrites = await collectSystemPrompt([
        ...TOOL_DEFINITIONS,
        ...PROPOSAL_TOOL_DEFINITIONS,
      ]);
      expect(withWrites).toContain('Confirm');
      expect(withWrites).toContain('never say');

      const withoutWrites = await collectSystemPrompt(TOOL_DEFINITIONS);
      expect(withoutWrites).not.toContain('Confirm');
    });

    /**
     * Without the names, the model cannot know "the work task" means a list
     * the user already has, and proposes a new one for a category they have
     * been using for years.
     */
    it("names the account's task lists, and asks for nothing when write tools are off", async () => {
      async function collectSystemPrompt(
        definitions: ToolDefinition[],
        taskLists: TaskListsService,
      ): Promise<string> {
        const toolRuntime = new FakeToolRuntime();
        toolRuntime.toolDefinitions = definitions;
        let seen = '';
        async function* stream(
          params: OpenrouterChatCompletionParams,
        ): AsyncGenerator<OpenrouterStreamChunk> {
          seen = String(params.messages[0].content);
          yield doneChunk('stop');
        }
        await new ChatService(
          new FakeConversationStore(),
          new FakeUsageService(),
          fakeOpenrouterService(stream),
          toolRuntime,
          taskLists,
        ).run('7', body, () => undefined, new AbortController().signal);
        return seen;
      }

      const lists = fakeTaskLists(['My Tasks', 'Work', 'Holiday']);
      const withLists = await collectSystemPrompt(
        [...TOOL_DEFINITIONS, ...PROPOSAL_TOOL_DEFINITIONS],
        lists,
      );
      expect(withLists).toContain('My Tasks, Work, Holiday');

      // No write tools, no list argument to fill — so nothing is asked of
      // Google on a path that could never use the answer.
      const readOnly = fakeTaskLists(['Work']);
      const withoutWrites = await collectSystemPrompt(
        TOOL_DEFINITIONS,
        readOnly,
      );
      expect(withoutWrites).not.toContain('Work');
      expect(readOnly.titlesForPrompt).not.toHaveBeenCalled();
    });

    it('leaves the prompt alone when the account has no lists to name', async () => {
      const toolRuntime = new FakeToolRuntime();
      toolRuntime.toolDefinitions = [
        ...TOOL_DEFINITIONS,
        ...PROPOSAL_TOOL_DEFINITIONS,
      ];
      let seen = '';
      async function* stream(
        params: OpenrouterChatCompletionParams,
      ): AsyncGenerator<OpenrouterStreamChunk> {
        seen = String(params.messages[0].content);
        yield doneChunk('stop');
      }
      await new ChatService(
        new FakeConversationStore(),
        new FakeUsageService(),
        fakeOpenrouterService(stream),
        toolRuntime,
        fakeTaskLists(),
      ).run('7', body, () => undefined, new AbortController().signal);

      expect(seen).toContain('Confirm');
      expect(seen).not.toContain('task lists are');
    });
  });
});
