import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { of } from 'rxjs';
import type { ChatEvent } from '@contracts';

import { CHAT_API, ChatApi } from '../core/chat-api';
import { ChatStore } from '../core/chat-store';
import { testProposalCard } from '../core/test-proposal';
import { Composer } from './composer';

class StubChatApi implements ChatApi {
  listModels() {
    return of([{ id: 'model-a', label: 'Model A', family: 'test' }]);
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

describe('Composer', () => {
  let fixture: ReturnType<typeof TestBed.createComponent<Composer>>;
  let store: ChatStore;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [Composer],
      providers: [
        provideZonelessChangeDetection(),
        ChatStore,
        { provide: CHAT_API, useClass: StubChatApi },
      ],
    });
    fixture = TestBed.createComponent(Composer);
    fixture.detectChanges();
    store = TestBed.inject(ChatStore);
    spyOn(store, 'send').and.returnValue(true);
  });

  function setPointer(kind: 'fine' | 'coarse'): void {
    spyOn(window, 'matchMedia').and.callFake(
      (query: string) =>
        ({
          matches: query.includes(kind),
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }) as unknown as MediaQueryList,
    );
  }

  async function selectImages(files: File[]): Promise<void> {
    const input: HTMLInputElement = fixture.nativeElement.querySelector('input[type="file"]');
    Object.defineProperty(input, 'files', { value: files, configurable: true });
    input.dispatchEvent(new Event('change'));
    for (let attempt = 0; attempt < 50; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      fixture.detectChanges();
      const element: HTMLElement = fixture.nativeElement;
      if (element.querySelector('.preview') || element.querySelector('.image-error')) {
        return;
      }
    }
    throw new Error('image selection did not settle');
  }

  function pngFile(name = 'pixel.png'): File {
    const base64 =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const bytes = Uint8Array.from(atob(base64), (character) => character.charCodeAt(0));
    return new File([bytes], name, { type: 'image/png' });
  }

  it('sends on Enter with a fine pointer (desktop)', () => {
    setPointer('fine');
    const textarea: HTMLTextAreaElement = fixture.nativeElement.querySelector('textarea');
    textarea.value = 'hello';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
    textarea.dispatchEvent(event);

    expect(store.send).toHaveBeenCalledWith('hello', []);
  });

  it('does not send on Shift+Enter — inserts a newline instead', () => {
    setPointer('fine');
    const textarea: HTMLTextAreaElement = fixture.nativeElement.querySelector('textarea');
    textarea.value = 'hello';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const event = new KeyboardEvent('keydown', { key: 'Enter', shiftKey: true, cancelable: true });
    textarea.dispatchEvent(event);

    expect(store.send).not.toHaveBeenCalled();
  });

  it('sends on Enter with a coarse pointer (touch) too', () => {
    setPointer('coarse');
    const textarea: HTMLTextAreaElement = fixture.nativeElement.querySelector('textarea');
    textarea.value = 'hello';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
    textarea.dispatchEvent(event);

    expect(store.send).toHaveBeenCalledWith('hello', []);
  });

  it('does not send mid-composition — an IME Enter accepts a candidate', () => {
    setPointer('coarse');
    const textarea: HTMLTextAreaElement = fixture.nativeElement.querySelector('textarea');
    textarea.value = 'hel';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    // KeyboardEvent init has no isComposing in every browser's typings, so
    // set it on the instance the way the platform would.
    const event = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
    Object.defineProperty(event, 'isComposing', { value: true });
    textarea.dispatchEvent(event);

    expect(store.send).not.toHaveBeenCalled();
  });

  it('labels the on-screen keyboard return key as send', () => {
    const textarea: HTMLTextAreaElement = fixture.nativeElement.querySelector('textarea');
    expect(textarea.getAttribute('enterkeyhint')).toBe('send');
  });

  it('sends via the submit button regardless of pointer type', () => {
    setPointer('coarse');
    const textarea: HTMLTextAreaElement = fixture.nativeElement.querySelector('textarea');
    textarea.value = 'hello';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const form: HTMLFormElement = fixture.nativeElement.querySelector('form.composer');
    form.dispatchEvent(new Event('submit', { cancelable: true }));

    expect(store.send).toHaveBeenCalledWith('hello', []);
  });

  it('sends an image-only prompt from the file picker', async () => {
    await selectImages([pngFile()]);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.preview img')).not.toBeNull();

    const form: HTMLFormElement = fixture.nativeElement.querySelector('form.composer');
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    fixture.detectChanges();

    expect(store.send).toHaveBeenCalledWith('', [jasmine.objectContaining({ name: 'pixel.png' })]);
    expect(fixture.nativeElement.querySelector('.preview')).toBeNull();
  });

  it('rejects a selection that exceeds the image count limit', async () => {
    await selectImages([pngFile('1.png'), pngFile('2.png'), pngFile('3.png'), pngFile('4.png')]);

    expect(fixture.nativeElement.querySelector('.image-error')?.textContent).toContain(
      'up to 3 images',
    );
    expect(fixture.nativeElement.querySelector('.preview')).toBeNull();
    expect(store.send).not.toHaveBeenCalled();
  });

  it('preserves the draft and images when the store rejects the send', async () => {
    (store.send as jasmine.Spy).and.returnValue(false);
    await selectImages([pngFile()]);
    const textarea: HTMLTextAreaElement = fixture.nativeElement.querySelector('textarea');
    textarea.value = 'keep this';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const form: HTMLFormElement = fixture.nativeElement.querySelector('form.composer');
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    fixture.detectChanges();

    expect(textarea.value).toBe('keep this');
    expect(fixture.nativeElement.querySelector('.preview')).not.toBeNull();
  });
});
