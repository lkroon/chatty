import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { Subject, of, throwError } from 'rxjs';
import type {
  ChatEvent,
  ChatRequest,
  ChatRunStatus,
  ConversationDetail,
  ConversationListItem,
  ConversationPage,
  Model,
  ProposalCard,
  SearchHit,
} from '@contracts';

import { CHAT_API, ChatApi, ChatApiError } from './chat-api';
import { ChatStore } from './chat-store';
import { testProposalCard } from './test-proposal';

class FakeChatApi implements ChatApi {
  models: Model[] = [
    { id: 'model-a', label: 'Model A', family: 'fam' },
    { id: 'model-b', label: 'Model B', family: 'fam' },
  ];
  conversations: ConversationListItem[] = [{ id: 'c1', title: 'First', updatedAt: 'now' }];
  conversationPage: ConversationPage = { items: this.conversations, nextCursor: 'cursor-1' };
  detail: ConversationDetail = {
    id: 'c1',
    title: 'First',
    messages: [{ id: 'm1', role: 'user', content: 'hi', createdAt: 'now', finishReason: null }],
  };
  chatEvents$ = new Subject<ChatEvent>();
  chatRequests: ChatRequest[] = [];
  runStatus: ChatRunStatus | null = null;
  cancelledRunIds: string[] = [];
  acknowledgedRunIds: string[] = [];
  failCancellation = false;
  failAcknowledgement = false;
  searchHits: SearchHit[] = [
    {
      conversationId: 'c1',
      conversationTitle: 'First',
      messageId: 'm1',
      role: 'user',
      snippet: 'the meaning of life',
      score: 0.94,
      createdAt: 'now',
    },
  ];

  listModels() {
    return of(this.models);
  }
  listConversationPage() {
    return of(this.conversationPage);
  }
  getConversation() {
    return of(this.detail);
  }
  /** Last query received; readable by tests. */
  lastSearchQuery = '';
  search(q: string) {
    this.lastSearchQuery = q;
    return of(this.searchHits);
  }
  deleteConversation() {
    return of(undefined);
  }
  sendChat(request: ChatRequest) {
    this.chatRequests.push(request);
    return this.chatEvents$.asObservable();
  }
  getChatRun(requestId: string) {
    return of(this.runStatus ? { ...this.runStatus, requestId } : null);
  }
  cancelChatRun(requestId: string) {
    this.cancelledRunIds.push(requestId);
    return this.failCancellation ? throwError(() => new Error('cancel failed')) : of(undefined);
  }
  acknowledgeChatRun(requestId: string) {
    this.acknowledgedRunIds.push(requestId);
    return this.failAcknowledgement
      ? throwError(() => new Error('acknowledgement failed'))
      : of(undefined);
  }
  confirmResult: ProposalCard | Error = testProposalCard({
    status: 'executed',
    confirmable: false,
  });
  confirmProposal() {
    return this.confirmResult instanceof Error
      ? throwError(() => this.confirmResult)
      : of(this.confirmResult);
  }
  discardProposal() {
    return of(testProposalCard({ status: 'discarded', confirmable: false }));
  }
}

describe('ChatStore', () => {
  let store: ChatStore;
  let api: FakeChatApi;

  beforeEach(() => {
    // Jasmine randomises spec order, and several specs here seed
    // localStorage. Without this, whether a spec sees a stored model id
    // depends on what ran before it.
    localStorage.removeItem('chatty-model-choice');
    localStorage.removeItem('oc-model');
    sessionStorage.removeItem('chatty-active-chat-run');
    api = new FakeChatApi();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        ChatStore,
        { provide: CHAT_API, useValue: api },
      ],
    });
    store = TestBed.inject(ChatStore);
  });

  afterEach(() => {
    store.detachStreaming();
    sessionStorage.removeItem('chatty-active-chat-run');
  });

  function enableImageModel(): void {
    store.models.update((models) =>
      models.map((model) => (model.id === 'model-a' ? { ...model, imageCapable: true } : model)),
    );
  }

  it('loads models and conversations on construction', () => {
    expect(store.models()).toEqual(api.models);
    expect(store.conversations()).toEqual(api.conversations);
  });

  it('exposes the first page cursor and reports more available', () => {
    expect(store.conversationsCursor()).toBe('cursor-1');
    expect(store.hasMoreConversations()).toBeTrue();
  });

  it('loadMoreConversations appends the next page and stores its cursor', () => {
    api.conversationPage = {
      items: [{ id: 'c2', title: 'Second', updatedAt: 'now' }],
      nextCursor: null,
    };
    store.loadMoreConversations();
    expect(store.conversations().map((c) => c.id)).toEqual(['c1', 'c2']);
    expect(store.conversationsCursor()).toBeNull();
    expect(store.hasMoreConversations()).toBeFalse();
    expect(store.isLoadingMore()).toBeFalse();
  });

  it('loadMoreConversations ignores a second fire while one is in flight', () => {
    const pending = new Subject<ConversationPage>();
    spyOn(api, 'listConversationPage').and.returnValue(pending);
    store.loadMoreConversations();
    store.loadMoreConversations();
    expect(api.listConversationPage).toHaveBeenCalledTimes(1);
    pending.complete();
  });

  it('loadMoreConversations does nothing once the cursor is exhausted', () => {
    api.conversationPage = { items: [], nextCursor: null };
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        ChatStore,
        { provide: CHAT_API, useValue: api },
      ],
    });
    store = TestBed.inject(ChatStore);
    const spy = spyOn(api, 'listConversationPage');
    store.loadMoreConversations();
    expect(spy).not.toHaveBeenCalled();
  });

  it('selects the first model when nothing is stored', () => {
    expect(store.selectedModelId()).toBe('model-a');
  });

  it('falls back to the first model when the stored id is stale', () => {
    localStorage.setItem('chatty-model-choice', 'model-does-not-exist');
    TestBed.resetTestingModule();
    api = new FakeChatApi();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        ChatStore,
        { provide: CHAT_API, useValue: api },
      ],
    });
    store = TestBed.inject(ChatStore);
    expect(store.selectedModelId()).toBe('model-a');
    localStorage.removeItem('chatty-model-choice');
  });

  it('prefers mistralai/mistral-5-flash over list order when nothing is stored', () => {
    TestBed.resetTestingModule();
    api = new FakeChatApi();
    // Deliberately not first: models[0] is what the old behaviour picked, and
    // upstream list order is nobody's decision.
    api.models = [
      { id: 'model-a', label: 'Model A', family: 'fam' },
      { id: 'mistralai/mistral-5-flash', label: 'mistralai/mistral-5-flash', family: 'openrouter' },
    ];
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        ChatStore,
        { provide: CHAT_API, useValue: api },
      ],
    });
    store = TestBed.inject(ChatStore);
    expect(store.selectedModelId()).toBe('mistralai/mistral-5-flash');
  });

  it('lets a stored choice beat the preferred default', () => {
    localStorage.setItem('chatty-model-choice', 'model-a');
    TestBed.resetTestingModule();
    api = new FakeChatApi();
    api.models = [
      { id: 'model-a', label: 'Model A', family: 'fam' },
      { id: 'mistralai/mistral-5-flash', label: 'mistralai/mistral-5-flash', family: 'openrouter' },
    ];
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        ChatStore,
        { provide: CHAT_API, useValue: api },
      ],
    });
    store = TestBed.inject(ChatStore);
    expect(store.selectedModelId()).toBe('model-a');
    localStorage.removeItem('chatty-model-choice');
  });

  it('does not store the model it resolved on its own', () => {
    // Persisting a resolved default would make it indistinguishable from a
    // deliberate pick on the next load, and the default could then never
    // change for anyone who had opened the app once.
    expect(localStorage.getItem('chatty-model-choice')).toBeNull();
    store.selectModel('model-b');
    expect(localStorage.getItem('chatty-model-choice')).toBe('model-b');
    localStorage.removeItem('chatty-model-choice');
  });

  it('ignores — and clears — an id left behind under the legacy key', () => {
    // Pre-existing browsers have `oc-model` set to whatever was resolved on
    // their last visit, default included, so it cannot be trusted as a choice.
    localStorage.setItem('oc-model', 'model-b');
    TestBed.resetTestingModule();
    api = new FakeChatApi();
    api.models = [
      { id: 'model-b', label: 'Model B', family: 'fam' },
      { id: 'mistralai/mistral-5-flash', label: 'mistralai/mistral-5-flash', family: 'openrouter' },
    ];
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        ChatStore,
        { provide: CHAT_API, useValue: api },
      ],
    });
    store = TestBed.inject(ChatStore);
    expect(store.selectedModelId()).toBe('mistralai/mistral-5-flash');
    expect(localStorage.getItem('oc-model')).toBeNull();
  });

  it('keeps a stored model id that is still present', () => {
    localStorage.setItem('chatty-model-choice', 'model-b');
    TestBed.resetTestingModule();
    api = new FakeChatApi();
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        ChatStore,
        { provide: CHAT_API, useValue: api },
      ],
    });
    store = TestBed.inject(ChatStore);
    expect(store.selectedModelId()).toBe('model-b');
    localStorage.removeItem('chatty-model-choice');
  });

  it('loads a conversation detail on select', () => {
    store.selectConversation('c1');
    expect(store.activeConversationId()).toBe('c1');
    expect(store.messages()).toEqual(api.detail.messages);
    expect(store.isLoadingConversation()).toBeFalse();
  });

  it('deletes a conversation and clears active state if it was selected', () => {
    store.selectConversation('c1');
    store.deleteConversation('c1');
    expect(store.conversations()).toEqual([]);
    expect(store.activeConversationId()).toBeNull();
    expect(store.messages()).toEqual([]);
  });

  describe('search', () => {
    beforeEach(() => {
      jasmine.clock().install();
    });

    afterEach(() => {
      jasmine.clock().uninstall();
    });

    it('fires the query after ~300ms of quiet and stores the hits', () => {
      const spy = spyOn(api, 'search').and.callThrough();
      store.onSearchInput('meaning');
      // Before the debounce: searching, but nothing sent yet.
      expect(store.isSearching()).toBeTrue();
      expect(spy).not.toHaveBeenCalled();

      jasmine.clock().tick(300);
      expect(spy).toHaveBeenCalledWith('meaning');
      expect(store.searchHits()).toEqual(api.searchHits);
      expect(store.isSearching()).toBeFalse();
      expect(store.isSearchActive()).toBeTrue();
    });

    it('collapses rapid keystrokes into one request', () => {
      const spy = spyOn(api, 'search').and.callThrough();
      store.onSearchInput('m');
      jasmine.clock().tick(150);
      store.onSearchInput('me');
      jasmine.clock().tick(150);
      store.onSearchInput('mea');
      jasmine.clock().tick(299);
      expect(spy).not.toHaveBeenCalled();
      jasmine.clock().tick(1);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith('mea');
    });

    it('trims the query, and an emptied box returns to the conversation list with no request', () => {
      const spy = spyOn(api, 'search').and.callThrough();
      store.onSearchInput('   meaning   ');
      jasmine.clock().tick(300);
      expect(spy).toHaveBeenCalledWith('meaning');

      store.onSearchInput('   ');
      expect(store.isSearchActive()).toBeFalse();
      expect(store.searchHits()).toEqual([]);
      expect(store.isSearching()).toBeFalse();

      jasmine.clock().tick(1000);
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('ignores an older response during the next debounce', () => {
      const older = new Subject<SearchHit[]>();
      const newer = new Subject<SearchHit[]>();
      const olderHits = [{ ...api.searchHits[0], messageId: 'older' }];
      const newerHits = [{ ...api.searchHits[0], messageId: 'newer' }];
      spyOn(api, 'search').and.callFake((query) => (query === 'meaning' ? older : newer));

      store.onSearchInput('meaning');
      jasmine.clock().tick(300);
      store.searchHits.set(api.searchHits);
      store.onSearchInput('another');
      expect(store.searchHits()).toEqual([]);

      older.next(olderHits);
      expect(store.searchHits()).toEqual([]);
      expect(store.isSearching()).toBeTrue();

      jasmine.clock().tick(300);
      newer.next(newerHits);
      expect(store.searchHits()).toEqual(newerHits);
      expect(store.isSearching()).toBeFalse();
    });

    it('ignores an older error during the next debounce', () => {
      const older = new Subject<SearchHit[]>();
      const newer = new Subject<SearchHit[]>();
      spyOn(api, 'search').and.callFake((query) => (query === 'meaning' ? older : newer));

      store.onSearchInput('meaning');
      jasmine.clock().tick(300);
      store.searchError.set('previous failure');
      store.onSearchInput('another');
      expect(store.searchError()).toBeNull();

      older.error(new Error('stale'));
      expect(store.searchError()).toBeNull();
      expect(store.searchHits()).toEqual([]);
      expect(store.isSearching()).toBeTrue();
      expect(store.error()).toBeNull();

      jasmine.clock().tick(300);
      newer.error(new Error('current'));
      expect(store.searchError()).toBe(
        'Search is unavailable or still indexing. Please try again later.',
      );
      expect(store.isSearching()).toBeFalse();
    });

    it('invalidates an in-flight response on clearSearch even if the query returns', () => {
      const stale = new Subject<SearchHit[]>();
      const current = new Subject<SearchHit[]>();
      const staleHits = [{ ...api.searchHits[0], messageId: 'stale' }];
      const currentHits = [{ ...api.searchHits[0], messageId: 'current' }];
      spyOn(api, 'search').and.returnValues(stale, current);

      store.onSearchInput('meaning');
      jasmine.clock().tick(300);
      store.clearSearch();
      stale.next(staleHits);
      expect(store.searchHits()).toEqual([]);
      expect(store.isSearching()).toBeFalse();

      store.onSearchInput('meaning');
      stale.next(staleHits);
      expect(store.searchHits()).toEqual([]);
      expect(store.isSearching()).toBeTrue();

      jasmine.clock().tick(300);
      current.next(currentHits);
      expect(store.searchHits()).toEqual(currentHits);
      expect(store.isSearching()).toBeFalse();
    });

    it('reports search failures separately from the message thread error', () => {
      spyOn(api, 'search').and.returnValue(throwError(() => new Error('boom')));
      store.onSearchInput('meaning');
      jasmine.clock().tick(300);
      expect(store.isSearching()).toBeFalse();
      expect(store.searchError()).toBe(
        'Search is unavailable or still indexing. Please try again later.',
      );
      expect(store.error()).toBeNull();
      expect(store.searchHits()).toEqual([]);
    });

    it('clears the search error on new input', () => {
      store.searchError.set('previous failure');
      store.onSearchInput('meaning');
      expect(store.searchError()).toBeNull();
      expect(store.isSearching()).toBeTrue();
      store.clearSearch();
    });

    it('clears the search error after a successful search', () => {
      store.onSearchInput('meaning');
      store.searchError.set('previous failure');
      jasmine.clock().tick(300);
      expect(store.searchError()).toBeNull();
      expect(store.searchHits()).toEqual(api.searchHits);
      expect(store.isSearching()).toBeFalse();
    });

    it('clearSearch resets the whole search state', () => {
      store.onSearchInput('meaning');
      jasmine.clock().tick(300);
      store.searchError.set('previous failure');
      store.clearSearch();
      expect(store.searchQuery()).toBe('');
      expect(store.searchHits()).toEqual([]);
      expect(store.searchError()).toBeNull();
      expect(store.isSearching()).toBeFalse();
      expect(store.isSearchActive()).toBeFalse();
    });
  });

  it('rejects images for an unsupported model without dispatching or adding a message', () => {
    const before = store.messages().length;
    const requestCount = api.chatRequests.length;
    const accepted = store.send('hello', [
      { dataUrl: 'data:image/png;base64,AAAA', name: 'one.png' },
    ]);

    expect(accepted).toBeFalse();
    expect(api.chatRequests.length).toBe(requestCount);
    expect(store.messages().length).toBe(before);
    expect(store.error()).toContain('Images are not supported by Model A');
  });

  it('sends requestId and images together and resolves to the persisted placeholder', () => {
    enableImageModel();
    const attachments = [
      { dataUrl: 'data:image/png;base64,AAAA', name: 'one.png' },
      { dataUrl: 'data:image/png;base64,BBBB', name: 'two.png' },
    ];

    expect(store.send('', attachments)).toBeTrue();
    expect(api.chatRequests[0]).toEqual(
      jasmine.objectContaining({
        model: 'model-a',
        content: '',
        requestId: jasmine.any(String),
        images: attachments.map((image) => image.dataUrl),
      }),
    );
    expect(store.messages().at(-1)).toEqual(
      jasmine.objectContaining({ imageCount: 2, localImages: attachments }),
    );

    api.chatEvents$.next({ type: 'meta', conversationId: 'c1', messageId: 'm2' });
    api.detail = {
      id: 'c1',
      title: 'First',
      messages: [
        {
          id: 'user-1',
          role: 'user',
          content: '',
          createdAt: 'now',
          finishReason: null,
          imageCount: 2,
        },
        { id: 'm2', role: 'assistant', content: 'done', createdAt: 'now', finishReason: null },
      ],
    };
    api.chatEvents$.next({ type: 'done', finishReason: 'stop' });

    expect(store.messages()).toEqual(api.detail.messages);
    expect(store.messages()[0].localImages).toBeUndefined();
    expect(store.messages()[0].imageCount).toBe(2);
    expect(store.send('next turn')).toBeTrue();
    expect(api.chatRequests[1].images).toBeUndefined();
  });

  it('retains local images while detached and releases them after recovery', () => {
    enableImageModel();
    store.send('', [{ dataUrl: 'data:image/png;base64,AAAA', name: 'one.png' }]);
    const requestId = api.chatRequests[0].requestId!;
    api.chatEvents$.next({ type: 'meta', conversationId: 'c1', messageId: 'm2' });

    store.detachStreaming();
    expect(store.messages()[0].localImages?.length).toBe(1);
    expect(store.isStreaming()).toBeTrue();

    api.detail = {
      id: 'c1',
      title: 'First',
      messages: [
        {
          id: 'user-1',
          role: 'user',
          content: '',
          createdAt: 'now',
          finishReason: null,
          imageCount: 1,
        },
      ],
    };
    api.runStatus = { requestId, status: 'done', conversationId: 'c1', message: null };
    store.resumeStreaming();

    expect(api.chatRequests.length).toBe(1);
    expect(store.messages()).toEqual(api.detail.messages);
    expect(store.messages()[0].localImages).toBeUndefined();
  });

  it('fails immediately on a definite HTTP rejection and discards the unconfirmed image', () => {
    enableImageModel();
    store.send('', [{ dataUrl: 'data:image/png;base64,AAAA', name: 'one.png' }]);

    api.chatEvents$.error(new ChatApiError('invalid image', 400));

    expect(store.messages().length).toBe(0);
    expect(store.isStreaming()).toBeFalse();
    expect(store.error()).toBe('invalid image');
    expect(sessionStorage.getItem('chatty-active-chat-run')).toBeNull();
  });

  it('recovers an interrupted image run instead of treating it as a definite rejection', () => {
    enableImageModel();
    store.send('', [{ dataUrl: 'data:image/png;base64,AAAA', name: 'one.png' }]);
    const requestId = api.chatRequests[0].requestId!;

    api.chatEvents$.complete();
    expect(store.isStreaming()).toBeTrue();
    expect(store.messages()[0].localImages?.length).toBe(1);

    api.runStatus = { requestId, status: 'error', conversationId: null, message: 'failed' };
    store.resumeStreaming();

    expect(store.messages().length).toBe(0);
    expect(store.isStreaming()).toBeFalse();
    expect(store.error()).toBe('failed');
  });

  it('uses the persisted placeholder when a confirmed image turn errors', () => {
    enableImageModel();
    store.send('', [{ dataUrl: 'data:image/png;base64,AAAA', name: 'one.png' }]);
    api.chatEvents$.next({ type: 'meta', conversationId: 'c1', messageId: 'm2' });
    api.detail = {
      id: 'c1',
      title: 'First',
      messages: [
        {
          id: 'user-1',
          role: 'user',
          content: '',
          createdAt: 'now',
          finishReason: null,
          imageCount: 1,
        },
      ],
    };

    api.chatEvents$.next({ type: 'error', code: 'UPSTREAM', message: 'upstream failed' });

    expect(store.messages()).toEqual(api.detail.messages);
    expect(store.messages()[0].localImages).toBeUndefined();
    expect(store.messages()[0].imageCount).toBe(1);
    expect(store.error()).toBe('upstream failed');
  });

  it('discards an unconfirmed image when cancelled before meta', () => {
    enableImageModel();
    store.send('', [{ dataUrl: 'data:image/png;base64,AAAA', name: 'one.png' }]);

    store.cancelStreaming();

    expect(store.messages().length).toBe(0);
  });

  it('releases local bytes but retains count when cancelled after meta', () => {
    enableImageModel();
    store.send('', [{ dataUrl: 'data:image/png;base64,AAAA', name: 'one.png' }]);
    api.chatEvents$.next({ type: 'meta', conversationId: 'c1', messageId: 'm2' });

    store.cancelStreaming();

    expect(store.messages().length).toBe(1);
    expect(store.messages()[0].imageCount).toBe(1);
    expect(store.messages()[0].localImages).toBeUndefined();
  });

  it('streams deltas progressively and finalizes into a message on done', () => {
    store.send('hello');
    expect(store.isStreaming()).toBeTrue();
    expect(store.messages().at(-1)).toEqual(
      jasmine.objectContaining({ role: 'user', content: 'hello' }),
    );

    api.chatEvents$.next({ type: 'meta', conversationId: 'c1', messageId: 'm2' });
    api.chatEvents$.next({ type: 'delta', text: 'Hel' });
    expect(store.streamingText()).toBe('Hel');
    api.chatEvents$.next({ type: 'delta', text: 'lo!' });
    expect(store.streamingText()).toBe('Hello!');
    expect(store.isStreaming()).toBeTrue();

    api.detail = {
      id: 'c1',
      title: 'First',
      messages: [
        { id: 'm2', role: 'assistant', content: 'Hello!', createdAt: 'now', finishReason: null },
      ],
    };
    api.chatEvents$.next({ type: 'done', finishReason: 'stop' });
    expect(store.isStreaming()).toBeFalse();
    expect(store.streamingText()).toBe('');
    expect(store.messages().at(-1)).toEqual(
      jasmine.objectContaining({ id: 'm2', role: 'assistant', content: 'Hello!' }),
    );
  });

  it('surfaces an error event without adding an assistant message', () => {
    store.send('hello');
    api.chatEvents$.next({ type: 'error', code: 'LIMIT_EXCEEDED', message: 'Limit exceeded.' });
    expect(store.isStreaming()).toBeFalse();
    expect(store.error()).toBe('Limit exceeded.');
    expect(store.messages().some((m) => m.role === 'assistant')).toBeFalse();
  });

  it('recovers when a stream completes without a done or error event', () => {
    jasmine.clock().install();
    try {
      store.send('hello');
      const requestId = api.chatRequests[0].requestId!;
      api.chatEvents$.next({ type: 'delta', text: 'partial' });
      api.chatEvents$.complete();
      expect(store.isStreaming()).toBeTrue();
      jasmine.clock().tick(5000);
      expect(store.isStreaming()).toBeFalse();
      expect(store.error()).toContain('Something went wrong');
      expect(api.cancelledRunIds).toEqual([requestId]);
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('retries missing status while the original POST is still registering', () => {
    jasmine.clock().install();
    try {
      store.send('hello');
      const requestId = api.chatRequests[0].requestId!;
      api.chatEvents$.complete();
      jasmine.clock().tick(1000);

      api.runStatus = { requestId, status: 'running', conversationId: 'c1', message: null };
      jasmine.clock().tick(1000);
      api.detail = {
        id: 'c1',
        title: 'First',
        messages: [
          {
            id: 'm2',
            role: 'assistant',
            content: 'finished',
            createdAt: 'now',
            finishReason: null,
          },
        ],
      };
      api.runStatus = { requestId, status: 'done', conversationId: 'c1', message: null };
      jasmine.clock().tick(1000);

      expect(api.chatRequests.length).toBe(1);
      expect(store.messages()).toEqual(api.detail.messages);
      expect(store.isStreaming()).toBeFalse();
    } finally {
      jasmine.clock().uninstall();
    }
  });

  it('recovers a disconnected run from its final transcript without sending again', () => {
    api.runStatus = {
      requestId: '',
      status: 'running',
      conversationId: 'c1',
      message: null,
    };
    store.send('hello');
    const requestId = api.chatRequests[0].requestId!;
    api.chatEvents$.next({ type: 'meta', conversationId: 'c1', messageId: 'm2' });
    api.chatEvents$.next({ type: 'delta', text: 'partial' });
    api.chatEvents$.complete();

    expect(store.isStreaming()).toBeTrue();
    expect(store.error()).toBeNull();
    expect(sessionStorage.getItem('chatty-active-chat-run')).toContain(requestId);

    api.detail = {
      id: 'c1',
      title: 'First',
      messages: [
        { id: 'm1', role: 'user', content: 'hello', createdAt: 'now', finishReason: null },
        {
          id: 'm2',
          role: 'assistant',
          content: 'complete answer',
          createdAt: 'now',
          finishReason: null,
        },
      ],
    };
    api.runStatus = { requestId, status: 'done', conversationId: 'c1', message: null };
    store.resumeStreaming();

    expect(api.chatRequests.length).toBe(1);
    expect(store.messages()).toEqual(api.detail.messages);
    expect(store.messages().filter((message) => message.role === 'assistant').length).toBe(1);
    expect(store.isStreaming()).toBeFalse();
    expect(sessionStorage.getItem('chatty-active-chat-run')).toBeNull();
    expect(api.acknowledgedRunIds).toEqual([requestId]);
  });

  it('retains terminal recovery state until acknowledgement succeeds', () => {
    api.runStatus = { requestId: '', status: 'running', conversationId: 'c1', message: null };
    store.send('hello');
    const requestId = api.chatRequests[0].requestId!;
    api.chatEvents$.next({ type: 'meta', conversationId: 'c1', messageId: 'm2' });
    api.chatEvents$.complete();
    api.detail = {
      id: 'c1',
      title: 'First',
      messages: [
        { id: 'm2', role: 'assistant', content: 'finished', createdAt: 'now', finishReason: null },
      ],
    };
    api.runStatus = { requestId, status: 'done', conversationId: 'c1', message: null };
    api.failAcknowledgement = true;
    store.resumeStreaming();

    expect(store.isStreaming()).toBeTrue();
    expect(sessionStorage.getItem('chatty-active-chat-run')).toContain(requestId);

    api.failAcknowledgement = false;
    store.resumeStreaming();
    expect(store.messages()).toEqual(api.detail.messages);
    expect(store.isStreaming()).toBeFalse();
    expect(sessionStorage.getItem('chatty-active-chat-run')).toBeNull();
  });

  it('cancels the server run only when Stop is explicit', () => {
    store.send('hello');
    const requestId = api.chatRequests[0].requestId!;
    store.detachStreaming();
    expect(api.cancelledRunIds).toEqual([]);
    expect(store.isStreaming()).toBeTrue();

    store.cancelStreaming();
    expect(api.cancelledRunIds).toEqual([requestId]);
    expect(store.isStreaming()).toBeFalse();
    expect(sessionStorage.getItem('chatty-active-chat-run')).toBeNull();
  });

  it('persists and retries Stop until the server acknowledges it', () => {
    store.send('hello');
    const requestId = api.chatRequests[0].requestId!;
    api.failCancellation = true;
    store.cancelStreaming();

    expect(store.isStreaming()).toBeTrue();
    expect(sessionStorage.getItem('chatty-active-chat-run')).toContain(requestId);
    expect(store.error()).toContain('Retrying');

    api.failCancellation = false;
    store.resumeStreaming();
    expect(api.cancelledRunIds).toEqual([requestId, requestId]);
    expect(store.isStreaming()).toBeFalse();
    expect(sessionStorage.getItem('chatty-active-chat-run')).toBeNull();
    expect(store.error()).toBeNull();
  });

  it('restores visible progress and resolves a persisted run after a reload', () => {
    const requestId = '123e4567-e89b-42d3-a456-426614174000';
    sessionStorage.setItem(
      'chatty-active-chat-run',
      JSON.stringify({ requestId, conversationId: 'c1', cancelling: false }),
    );
    TestBed.resetTestingModule();
    api = new FakeChatApi();
    api.runStatus = { requestId, status: 'running', conversationId: 'c1', message: null };
    api.detail = {
      id: 'c1',
      title: 'First',
      messages: [
        { id: 'm1', role: 'user', content: 'earlier', createdAt: 'now', finishReason: null },
      ],
    };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        ChatStore,
        { provide: CHAT_API, useValue: api },
      ],
    });
    store = TestBed.inject(ChatStore);

    expect(store.isStreaming()).toBeTrue();
    expect(store.activeConversationId()).toBe('c1');
    expect(store.messages()).toEqual(api.detail.messages);

    api.detail = {
      id: 'c1',
      title: 'First',
      messages: [
        { id: 'm2', role: 'assistant', content: 'finished', createdAt: 'now', finishReason: null },
      ],
    };
    api.runStatus = { requestId, status: 'done', conversationId: 'c1', message: null };
    store.resumeStreaming();
    expect(store.messages()).toEqual(api.detail.messages);
    expect(store.isStreaming()).toBeFalse();
  });

  it('two tool events with the same callId produce one chip, not two, and it survives into the finalized message', () => {
    store.send('search something');
    api.chatEvents$.next({ type: 'meta', conversationId: 'c1', messageId: 'm2' });
    api.chatEvents$.next({
      type: 'tool',
      chip: {
        callId: 'call-1',
        name: 'web_search',
        status: 'running',
        label: 'Searching…',
        sources: [],
      },
    });
    expect(store.streamingToolCalls().length).toBe(1);
    api.chatEvents$.next({
      type: 'tool',
      chip: {
        callId: 'call-1',
        name: 'web_search',
        status: 'done',
        label: 'Searched "something"',
        sources: [{ title: 'X', url: 'https://x.example' }],
      },
    });
    expect(store.streamingToolCalls().length).toBe(1);
    expect(store.streamingToolCalls()[0].status).toBe('done');

    api.chatEvents$.next({ type: 'delta', text: 'answer' });
    api.detail = {
      id: 'c1',
      title: 'First',
      messages: [
        {
          id: 'm2',
          role: 'assistant',
          content: 'answer',
          createdAt: 'now',
          finishReason: null,
          toolCalls: [store.streamingToolCalls()[0]],
        },
      ],
    };
    api.chatEvents$.next({ type: 'done', finishReason: 'stop' });

    const finalized = store.messages().at(-1);
    expect(finalized?.toolCalls?.length).toBe(1);
    expect(finalized?.toolCalls?.[0].status).toBe('done');
    expect(store.streamingToolCalls()).toEqual([]);
  });

  it('a thinking event followed by a delta clears the thinking flag', () => {
    store.send('hello');
    api.chatEvents$.next({ type: 'meta', conversationId: 'c1', messageId: 'm2' });
    api.chatEvents$.next({ type: 'thinking' });
    expect(store.streamingThinking()).toBeTrue();

    api.chatEvents$.next({ type: 'delta', text: 'Hi' });
    expect(store.streamingThinking()).toBeFalse();
  });

  describe('activityLabel', () => {
    it('is null while idle and appears as soon as a send starts, before any event arrives', () => {
      expect(store.activityLabel()).toBeNull();
      store.send('hello');
      // The gap between the POST and the first SSE event used to show
      // nothing at all.
      expect(store.activityLabel()).toBe('Working…');
    });

    it('says Thinking… while reasoning streams', () => {
      store.send('hello');
      api.chatEvents$.next({ type: 'thinking' });
      expect(store.activityLabel()).toBe('Thinking…');
    });

    it('stays visible after text has streamed, because the model may not be done', () => {
      store.send('hello');
      api.chatEvents$.next({ type: 'meta', conversationId: 'c1', messageId: 'm2' });
      api.chatEvents$.next({ type: 'thinking' });
      api.chatEvents$.next({ type: 'delta', text: 'partial answer' });
      expect(store.activityLabel()).toBe('Working…');
    });

    it('yields to a running tool chip, which carries its own spinner and label', () => {
      store.send('hello');
      api.chatEvents$.next({
        type: 'tool',
        chip: {
          callId: 't1',
          name: 'web_fetch',
          status: 'running',
          label: 'Reading…',
          sources: [],
        },
      });
      expect(store.activityLabel()).toBeNull();
    });

    it('comes back once a tool chip resolves and the next round is in flight', () => {
      store.send('hello');
      api.chatEvents$.next({
        type: 'tool',
        chip: {
          callId: 't1',
          name: 'web_fetch',
          status: 'running',
          label: 'Reading…',
          sources: [],
        },
      });
      api.chatEvents$.next({
        type: 'tool',
        chip: {
          callId: 't1',
          name: 'web_fetch',
          status: 'done',
          label: 'Read a.example',
          sources: [],
        },
      });
      // The stretch this indicator exists for: the chip is settled and the
      // next upstream round has not produced anything yet.
      expect(store.activityLabel()).toBe('Working…');
    });

    it('clears on done, on error and on stop', () => {
      store.send('hello');
      api.chatEvents$.next({ type: 'meta', conversationId: 'c1', messageId: 'm2' });
      api.chatEvents$.next({ type: 'done', finishReason: 'stop' });
      expect(store.activityLabel()).toBeNull();

      store.send('again');
      api.chatEvents$.next({ type: 'error', code: 'UPSTREAM', message: 'boom' });
      expect(store.activityLabel()).toBeNull();

      store.send('once more');
      store.cancelStreaming();
      expect(store.activityLabel()).toBeNull();
    });
  });

  it('a finalized message with no tool calls has no toolCalls field', () => {
    store.send('hello');
    api.chatEvents$.next({ type: 'meta', conversationId: 'c1', messageId: 'm2' });
    api.chatEvents$.next({ type: 'delta', text: 'Hi' });
    api.detail = {
      id: 'c1',
      title: 'First',
      messages: [
        { id: 'm2', role: 'assistant', content: 'Hi', createdAt: 'now', finishReason: null },
      ],
    };
    api.chatEvents$.next({ type: 'done', finishReason: 'stop' });
    expect(store.messages().at(-1)?.toolCalls).toBeUndefined();
  });

  it('ignores an unknown future event type rather than throwing', () => {
    store.send('hello');
    expect(() =>
      api.chatEvents$.next({ type: 'from-the-future' } as unknown as ChatEvent),
    ).not.toThrow();
    expect(store.isStreaming()).toBeTrue();
  });

  it('ignores an empty send while idle and while already streaming', () => {
    const before = store.messages().length;
    store.send('   ');
    expect(store.messages().length).toBe(before);

    store.send('first');
    const afterFirst = store.messages().length;
    store.send('second');
    expect(store.messages().length).toBe(afterFirst);
  });

  it('replaces the proposal on a stored message when it is confirmed', () => {
    store.messages.set([
      {
        id: 'm1',
        role: 'assistant',
        content: 'Proposed.',
        createdAt: 'now',
        finishReason: null,
        toolCalls: [
          {
            callId: 'chip-1',
            name: 'create_calendar_event',
            status: 'done',
            label: 'Proposed: Dentist',
            sources: [],
            proposal: testProposalCard(),
          },
        ],
      },
    ]);

    store.confirmProposal('p1');

    expect(store.messages()[0].toolCalls![0].proposal!.status).toBe('executed');
    expect(store.isProposalBusy('p1')).toBe(false);
  });

  it('replaces the proposal on an in-flight streaming chip too', () => {
    store.streamingToolCalls.set([
      {
        callId: 'chip-1',
        name: 'create_calendar_event',
        status: 'done',
        label: 'Proposed: Dentist',
        sources: [],
        proposal: testProposalCard(),
      },
    ]);

    store.discardProposal('p1');

    expect(store.streamingToolCalls()[0].proposal!.status).toBe('discarded');
  });

  it("surfaces the server's own message when a confirm is refused", () => {
    api.confirmResult = new Error('Google was connected before this permission existed.');
    store.confirmProposal('p1');
    expect(store.error()).toContain('before this permission existed');
    expect(store.isProposalBusy('p1')).toBe(false);
  });
});
