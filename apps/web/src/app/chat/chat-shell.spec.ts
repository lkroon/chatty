import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { Subject, of, type Observable } from 'rxjs';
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

import { CHAT_API, ChatApi } from '../core/chat-api';
import { ChatStore } from '../core/chat-store';
import { testProposalCard } from '../core/test-proposal';
import { ChatShell } from './chat-shell';

class TestChatApi implements ChatApi {
  private readonly seed: ConversationDetail = {
    id: 'seed-1',
    title: 'Welcome to chatty',
    messages: [],
  };

  /**
   * The in-flight response, driven by the test one event at a time.
   *
   * This used to be a fixed pipeline of rxjs `delay()`s that the test raced
   * with `setTimeout`s of its own, sampling the DOM at the exact millisecond
   * each event was scheduled to arrive. Whichever timer the browser happened
   * to run first decided the result, so on a loaded CI runner the spec failed
   * for reasons that had nothing to do with the component. Nothing here needs
   * wall-clock time: "progressively" means each event renders on its own, and
   * pushing them by hand tests that directly.
   */
  readonly events$ = new Subject<ChatEvent>();
  lastRequest: ChatRequest | null = null;
  runStatus: ChatRunStatus | null = null;
  detailOverride: ConversationDetail | null = null;

  listModels(): Observable<Model[]> {
    return of([{ id: 'test-model', label: 'Test model', family: 'test' }]);
  }

  listConversationPage(): Observable<ConversationPage> {
    return of({
      items: [{ id: this.seed.id, title: this.seed.title, updatedAt: new Date().toISOString() }],
      nextCursor: null,
    });
  }

  getConversation(): Observable<ConversationDetail> {
    return of(structuredClone(this.detailOverride ?? this.seed));
  }

  search(): Observable<SearchHit[]> {
    return of([]);
  }

  deleteConversation(): Observable<void> {
    return of(undefined);
  }

  sendChat(request: ChatRequest): Observable<ChatEvent> {
    this.lastRequest = request;
    return this.events$.asObservable();
  }

  getChatRun(requestId: string): Observable<ChatRunStatus | null> {
    return of(this.runStatus ? { ...this.runStatus, requestId } : null);
  }

  cancelChatRun(): Observable<void> {
    return of(undefined);
  }

  acknowledgeChatRun(): Observable<void> {
    return of(undefined);
  }

  confirmProposal(): Observable<ProposalCard> {
    return of(testProposalCard({ status: 'executed', confirmable: false }));
  }

  discardProposal(): Observable<ProposalCard> {
    return of(testProposalCard({ status: 'discarded', confirmable: false }));
  }
}

describe('ChatShell', () => {
  let api: TestChatApi;

  beforeEach(() => {
    sessionStorage.removeItem('chatty-active-chat-run');
    api = new TestChatApi();
    TestBed.configureTestingModule({
      imports: [ChatShell],
      providers: [provideZonelessChangeDetection(), provideRouter([])],
    }).overrideComponent(ChatShell, {
      set: {
        providers: [{ provide: CHAT_API, useValue: api }, ChatStore],
      },
    });
  });

  it('creates and renders the header, sidebar, thread, and composer', () => {
    const fixture = TestBed.createComponent(ChatShell);
    fixture.detectChanges();

    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('app-model-picker')).toBeTruthy();
    expect(el.querySelector('app-conversation-list')).toBeTruthy();
    expect(el.querySelector('app-message-thread')).toBeTruthy();
    expect(el.querySelector('app-composer')).toBeTruthy();

    // Seed conversation from the test API loaded into the sidebar.
    expect(el.textContent).toContain('Welcome to chatty');
  });

  it('renders streamed deltas progressively into the thread as they arrive', () => {
    const fixture = TestBed.createComponent(ChatShell);
    fixture.detectChanges();

    const el: HTMLElement = fixture.nativeElement;
    const textarea = el.querySelector('textarea') as HTMLTextAreaElement;
    textarea.value = 'hello world';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const form = el.querySelector('form.composer') as HTMLFormElement;
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    fixture.detectChanges();

    expect(api.lastRequest?.content).toBe('hello world');

    const streamed = () => el.querySelector('.markdown-body')?.textContent ?? '';

    // meta opens the response; nothing has streamed into the thread yet.
    api.events$.next({ type: 'meta', conversationId: 'test-conversation', messageId: 'm1' });
    fixture.detectChanges();
    const afterMeta = streamed();

    // Each delta has to reach the DOM on its own — the whole point of
    // streaming is that the text grows rather than appearing all at once.
    api.events$.next({ type: 'delta', text: 'You said: "hello world"' });
    fixture.detectChanges();
    const afterOneDelta = streamed();
    expect(afterOneDelta.length).toBeGreaterThan(afterMeta.length);

    api.events$.next({ type: 'delta', text: ' streamed' });
    fixture.detectChanges();
    const afterTwoDeltas = streamed();
    expect(afterTwoDeltas.length).toBeGreaterThan(afterOneDelta.length);

    api.detailOverride = {
      id: 'test-conversation',
      title: 'Test',
      messages: [
        {
          id: 'm1',
          role: 'assistant',
          content: 'You said: "hello world" streamed',
          createdAt: 'now',
          finishReason: null,
        },
      ],
    };
    api.events$.next({ type: 'done', finishReason: 'stop' });
    fixture.detectChanges();
    expect(el.textContent).toContain('You said: "hello world" streamed');
  });

  it('resumes a restored run for the same conversation query without cancelling it', () => {
    sessionStorage.setItem(
      'chatty-active-chat-run',
      JSON.stringify({
        requestId: '123e4567-e89b-42d3-a456-426614174000',
        conversationId: 'seed-1',
        cancelling: false,
      }),
    );
    const cancel = spyOn(api, 'cancelChatRun').and.callThrough();
    api.runStatus = {
      requestId: '123e4567-e89b-42d3-a456-426614174000',
      status: 'done',
      conversationId: 'seed-1',
      message: null,
    };
    TestBed.overrideProvider(ActivatedRoute, {
      useValue: {
        snapshot: { queryParamMap: convertToParamMap({ conversation: 'seed-1' }) },
      },
    });

    const fixture = TestBed.createComponent(ChatShell);
    fixture.detectChanges();

    expect(cancel).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('chatty-active-chat-run')).toBeNull();
  });

  it('detaches while hidden and resumes when visible without cancelling the run', () => {
    const fixture = TestBed.createComponent(ChatShell);
    fixture.detectChanges();
    const store = fixture.debugElement.injector.get(ChatStore);
    const detach = spyOn(store, 'detachStreaming');
    const resume = spyOn(store, 'resumeStreaming');
    const cancel = spyOn(store, 'cancelStreaming');
    const visibility = spyOnProperty(document, 'visibilityState', 'get').and.returnValue('hidden');

    document.dispatchEvent(new Event('visibilitychange'));
    expect(detach).toHaveBeenCalledTimes(1);
    expect(cancel).not.toHaveBeenCalled();

    visibility.and.returnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
    expect(resume).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();
  });

  it('offers the way back to Today from the top bar', () => {
    const fixture = TestBed.createComponent(ChatShell);
    fixture.detectChanges();

    const link = (fixture.nativeElement as HTMLElement).querySelector(
      'app-today-chat-switch a[href="/"]',
    );
    expect(link).not.toBeNull();
  });
});
