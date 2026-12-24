import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { MessageBubble } from './message-bubble';

describe('MessageBubble images', () => {
  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [MessageBubble],
      providers: [provideZonelessChangeDetection()],
    });
  });

  it('renders a non-interactive singular placeholder on replay', () => {
    const fixture = TestBed.createComponent(MessageBubble);
    fixture.componentRef.setInput('message', {
      id: 'm1',
      role: 'user',
      content: '',
      createdAt: 'now',
      finishReason: null,
      imageCount: 1,
    });
    fixture.detectChanges();

    const element: HTMLElement = fixture.nativeElement;
    expect(element.textContent).toContain('Image attached — not retained');
    expect(element.querySelector('img')).toBeNull();
    expect(element.querySelector('button')).toBeNull();
    expect(element.querySelector('.msg__plain')).toBeNull();
  });

  it('renders a plural placeholder alongside any persisted text', () => {
    const fixture = TestBed.createComponent(MessageBubble);
    fixture.componentRef.setInput('message', {
      id: 'm1',
      role: 'user',
      content: 'describe these',
      createdAt: 'now',
      finishReason: null,
      imageCount: 2,
    });
    fixture.detectChanges();

    const element: HTMLElement = fixture.nativeElement;
    expect(element.textContent).toContain('2 images attached — not retained');
    expect(element.querySelector('.msg__plain')?.textContent).toBe('describe these');
  });

  it('renders local data URLs only for the active turn', () => {
    const fixture = TestBed.createComponent(MessageBubble);
    const dataUrl = 'data:image/png;base64,AAAA';
    fixture.componentRef.setInput('message', {
      id: 'local-1',
      role: 'user',
      content: '',
      createdAt: 'now',
      finishReason: null,
      imageCount: 1,
      localImages: [{ dataUrl, name: 'photo.png' }],
    });
    fixture.detectChanges();

    const element: HTMLElement = fixture.nativeElement;
    const image = element.querySelector('img');
    expect(image?.getAttribute('src')).toBe(dataUrl);
    expect(image?.getAttribute('alt')).toBe('photo.png');
    expect(element.textContent).toContain('Sent with this message only.');
    expect(element.textContent).not.toContain('not retained');
  });
});
