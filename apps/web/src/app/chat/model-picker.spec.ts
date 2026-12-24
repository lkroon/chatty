import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { of } from 'rxjs';
import type { ChatEvent, Model } from '@contracts';

import { CHAT_API, ChatApi } from '../core/chat-api';
import { ChatStore } from '../core/chat-store';
import { testProposalCard } from '../core/test-proposal';
import { ModelPicker } from './model-picker';

class StubChatApi implements ChatApi {
  models: Model[] = [];
  listModels() {
    return of(this.models);
  }
  listConversationPage() {
    return of({ items: [], nextCursor: null });
  }
  getConversation() {
    return of({ id: 'x', title: 'x', messages: [] });
  }
  search() {
    return of([]);
  }
  deleteConversation() {
    return of(undefined);
  }
  sendChat() {
    return of<ChatEvent>();
  }
  getChatRun() {
    return of(null);
  }
  cancelChatRun() {
    return of(undefined);
  }
  acknowledgeChatRun() {
    return of(undefined);
  }
  confirmProposal() {
    return of(testProposalCard({ status: 'executed', confirmable: false }));
  }
  discardProposal() {
    return of(testProposalCard({ status: 'discarded', confirmable: false }));
  }
}

describe('ModelPicker', () => {
  let fixture: ReturnType<typeof TestBed.createComponent<ModelPicker>>;
  let api: StubChatApi;

  function setup(models: Model[]): void {
    localStorage.removeItem('chatty-model-choice'); // isolate from any stored selection left by another spec
    localStorage.removeItem('oc-model');
    api = new StubChatApi();
    api.models = models;
    TestBed.configureTestingModule({
      imports: [ModelPicker],
      providers: [provideZonelessChangeDetection(), ChatStore, { provide: CHAT_API, useValue: api }],
    });
    fixture = TestBed.createComponent(ModelPicker);
    fixture.detectChanges();
  }

  it('shows the search icon when the selected (default = first) model is toolCapable', () => {
    setup([
      { id: 'glm-5.3', label: 'glm-5.3', family: 'glm', toolCapable: true },
      { id: 'other', label: 'other', family: 'x', toolCapable: false },
    ]);
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.model-picker__search-icon')).not.toBeNull();
  });

  it('hides the search icon when the selected model is not toolCapable', () => {
    setup([{ id: 'other', label: 'other', family: 'x', toolCapable: false }]);
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.model-picker__search-icon')).toBeNull();
  });

  it('hides the search icon when toolCapable is absent from the model entirely', () => {
    setup([{ id: 'other', label: 'other', family: 'x' }]);
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.model-picker__search-icon')).toBeNull();
  });

  it('shows the store\'s selected model, not whichever option renders first', () => {
    // Regression: [value] on the <select> was applied before the @for had
    // created any <option>, so the browser fell back to the first one and the
    // picker displayed a model nobody had selected.
    setup([
      { id: 'deepseek-v4-pro', label: 'deepseek-v4-pro', family: 'x' },
      { id: 'mistralai/mistral-5-flash', label: 'mistralai/mistral-5-flash', family: 'x' },
    ]);
    const select: HTMLSelectElement = fixture.nativeElement.querySelector('select')!;
    expect(select.value).toBe('mistralai/mistral-5-flash');
  });

  it('draws the selected label itself, so the top bar sets its own type size', () => {
    // The native <select> stays at 16px to keep iOS from zooming the page on
    // focus, so the size the user actually reads has to come from elsewhere.
    setup([
      { id: 'deepseek-v4-pro', label: 'deepseek-v4-pro', family: 'x' },
      { id: 'mistralai/mistral-5-flash', label: 'mistralai/mistral-5-flash', family: 'x' },
    ]);
    const el: HTMLElement = fixture.nativeElement;
    const value = el.querySelector('.model-picker__value') as HTMLElement;
    expect(value.textContent?.trim()).toBe('mistralai/mistral-5-flash');

    const select: HTMLSelectElement = el.querySelector('select')!;
    select.value = 'deepseek-v4-pro';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(value.textContent?.trim()).toBe('deepseek-v4-pro');
  });

  it('toggles the icon when the selection changes to a different model', () => {
    setup([
      { id: 'a', label: 'a', family: 'x', toolCapable: false },
      { id: 'b', label: 'b', family: 'x', toolCapable: true },
    ]);
    const el: HTMLElement = fixture.nativeElement;
    expect(el.querySelector('.model-picker__search-icon')).toBeNull();

    const select: HTMLSelectElement = el.querySelector('select')!;
    select.value = 'b';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(el.querySelector('.model-picker__search-icon')).not.toBeNull();
  });
});
