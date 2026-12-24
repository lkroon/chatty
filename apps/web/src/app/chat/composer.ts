import { Component, ElementRef, inject, signal, viewChild } from '@angular/core';
import { MAX_CHAT_IMAGE_COUNT, MAX_CHAT_TOTAL_IMAGE_BYTES } from '@contracts';

import { ChatStore } from '../core/chat-store';
import type { ChatImageAttachment } from '../core/chat-message';
import { fileToChatImage, imageDataUrlBytes } from '../core/image-attachments';

const MAX_TEXTAREA_HEIGHT_PX = 200;

@Component({
  selector: 'app-composer',
  imports: [],
  template: `
    <form class="composer" (submit)="onSubmit($event)">
      @if (images().length > 0) {
        <div class="previews">
          @for (image of images(); track $index) {
            <div class="preview">
              <img [src]="image.dataUrl" [alt]="image.name" />
              <button
                type="button"
                class="remove-image"
                (click)="removeImage($index)"
                [attr.aria-label]="'Remove ' + image.name"
              >
                ×
              </button>
            </div>
          }
        </div>
      }
      <input
        #fileInput
        class="file-input"
        type="file"
        accept="image/*"
        multiple
        (change)="onFilesSelected($event)"
      />
      <button
        type="button"
        class="round-btn attach-btn"
        (click)="fileInput.click()"
        [disabled]="isProcessingImages() || store.isStreaming() || images().length >= maxImages"
        aria-label="Attach images"
      >
        +
      </button>
      <textarea
        #textareaEl
        name="message"
        rows="1"
        placeholder="Message Chatty…"
        enterkeyhint="send"
        [value]="draft()"
        (input)="onInput($event)"
        (keydown)="onKeydown($event)"
      ></textarea>
      @if (store.isStreaming()) {
        <button
          type="button"
          class="round-btn stop-btn"
          (click)="store.cancelStreaming()"
          aria-label="Stop"
        >
          <span class="stop-icon"></span>
        </button>
      } @else {
        <button
          type="submit"
          class="round-btn send-btn"
          [disabled]="
            (!draft().trim() && images().length === 0) ||
            isProcessingImages() ||
            !store.selectedModelId()
          "
          aria-label="Send"
        >
          <svg viewBox="0 0 20 20" fill="currentColor"><path d="M3 10l13-7-4 7 4 7-13-7z" /></svg>
        </button>
      }
      @if (isProcessingImages()) {
        <p class="image-status" role="status">Processing images…</p>
      }
      @if (imageError(); as error) {
        <p class="image-error" role="alert">{{ error }}</p>
      }
    </form>
  `,
  styles: `
    .composer {
      display: flex;
      flex-wrap: wrap;
      align-items: flex-end;
      gap: 0.5rem;
      padding: 0.5rem 0.7rem;
      /* --kb-safe-bottom is env(safe-area-inset-bottom) normally and 0 while
         the keyboard is up — see core/viewport-fit.ts. */
      padding-bottom: calc(0.5rem + var(--kb-safe-bottom, 0px));
      border-top: 1px solid var(--oc-border);
      background: var(--oc-surface);
      box-sizing: border-box;
    }

    .file-input {
      display: none;
    }

    .previews {
      display: flex;
      flex: 1 0 100%;
      flex-wrap: wrap;
      gap: 0.5rem;
      padding-bottom: 0.25rem;
    }

    .preview {
      position: relative;
      width: 4.5rem;
      height: 4.5rem;
    }

    .preview img {
      width: 100%;
      height: 100%;
      object-fit: cover;
      border-radius: var(--oc-r);
      border: 1px solid var(--oc-border);
    }

    .remove-image {
      position: absolute;
      top: -0.35rem;
      right: -0.35rem;
      width: 1.25rem;
      height: 1.25rem;
      padding: 0;
      border: 1px solid var(--oc-border);
      border-radius: 50%;
      background: var(--oc-surface-2);
      color: var(--oc-text);
      cursor: pointer;
      line-height: 1;
    }

    .attach-btn {
      background: var(--oc-surface-2);
      color: var(--oc-text);
      font-size: 1.25rem;
    }

    .image-status,
    .image-error {
      flex: 1 0 100%;
      margin: 0;
      font-size: 0.8rem;
    }

    .image-status {
      color: var(--oc-text-muted);
    }

    .image-error {
      color: var(--oc-error);
    }

    textarea {
      flex: 1;
      /* min-width: 0 lets the textarea shrink below its intrinsic width.
         Without it a flex item refuses to go under min-content, the row
         overflows, and the send button is pushed off the right edge. */
      min-width: 0;
      resize: none;
      overflow-y: auto;
      max-height: ${MAX_TEXTAREA_HEIGHT_PX}px;
      min-height: 2.4em;
      font-family: var(--font-ui);
      /* 16px exactly, and not a hair less: iOS Safari zooms the page in on
         focus for any smaller field, which magnifies the layout and shoves
         the send button (and the top bar) outside the visible area. */
      font-size: 16px;
      padding: 0.5em 0.8em;
      border-radius: var(--oc-r);
      border: 1px solid var(--oc-border);
      background: var(--oc-bg);
      color: var(--oc-text);
    }

    textarea::placeholder {
      color: var(--oc-text-muted);
    }

    textarea:focus-visible {
      outline: none;
      border-color: var(--oc-accent);
    }

    .round-btn {
      flex-shrink: 0;
      width: 2.5em;
      height: 2.5em;
      border-radius: var(--oc-r);
      border: none;
      cursor: pointer;
      display: flex;
      align-items: center;
      justify-content: center;
    }

    .round-btn svg {
      width: 1em;
      height: 1em;
    }

    .send-btn {
      background: var(--oc-surface-2);
      color: var(--oc-text-muted);
    }

    .send-btn:not(:disabled) {
      background: var(--oc-accent);
      color: var(--oc-on-accent);
    }

    .send-btn:disabled {
      cursor: default;
    }

    .stop-btn {
      background: var(--oc-accent);
      color: var(--oc-on-accent);
    }

    .stop-icon {
      width: 0.7em;
      height: 0.7em;
      border-radius: 2px;
      background: currentColor;
    }
  `,
})
export class Composer {
  protected readonly store = inject(ChatStore);
  protected readonly draft = signal('');
  protected readonly images = signal<ChatImageAttachment[]>([]);
  protected readonly isProcessingImages = signal(false);
  protected readonly imageError = signal<string | null>(null);
  protected readonly maxImages = MAX_CHAT_IMAGE_COUNT;
  private readonly textareaEl = viewChild.required<ElementRef<HTMLTextAreaElement>>('textareaEl');

  protected async onFilesSelected(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    if (files.length === 0 || this.isProcessingImages() || this.store.isStreaming()) {
      return;
    }
    if (this.images().length + files.length > this.maxImages) {
      this.imageError.set(`You can attach up to ${this.maxImages} images.`);
      return;
    }

    this.isProcessingImages.set(true);
    this.imageError.set(null);
    const pending: ChatImageAttachment[] = [];
    let totalBytes = this.images().reduce(
      (total, image) => total + imageDataUrlBytes(image.dataUrl),
      0,
    );
    try {
      for (const file of files) {
        const image = await fileToChatImage(file);
        totalBytes += imageDataUrlBytes(image.dataUrl);
        if (totalBytes > MAX_CHAT_TOTAL_IMAGE_BYTES) {
          throw new Error('Images must be at most 10 MB in total.');
        }
        pending.push(image);
      }
      this.images.update((current) => [...current, ...pending]);
    } catch (error) {
      this.imageError.set(
        error instanceof Error ? error.message : 'Could not process the selected images.',
      );
    } finally {
      this.isProcessingImages.set(false);
    }
  }

  protected removeImage(index: number): void {
    this.images.update((current) => current.filter((_, i) => i !== index));
    this.imageError.set(null);
  }

  protected onInput(event: Event): void {
    const el = event.target as HTMLTextAreaElement;
    this.draft.set(el.value);
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, MAX_TEXTAREA_HEIGHT_PX)}px`;
  }

  /**
   * Enter sends, everywhere. Shift+Enter still inserts a newline, which is
   * what an attached keyboard uses; on a phone's on-screen keyboard there is
   * no practical way to type one, so multi-line input there means pasting.
   * That is the deliberate trade: sending is the thing done on every message,
   * and reaching for the button each time was the friction worth removing.
   *
   * `isComposing` is not optional. An IME (or iOS predictive text mid-word)
   * fires Enter to accept a candidate, and sending there would truncate the
   * word the user was still typing.
   */
  protected onKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) {
      return;
    }
    event.preventDefault();
    this.send();
  }

  protected onSubmit(event: Event): void {
    event.preventDefault();
    this.send();
  }

  private send(): void {
    const content = this.draft();
    if (
      (!content.trim() && this.images().length === 0) ||
      this.isProcessingImages() ||
      this.store.isStreaming() ||
      !this.store.selectedModelId()
    ) {
      return;
    }
    if (!this.store.send(content, this.images())) {
      return;
    }
    this.draft.set('');
    this.images.set([]);
    this.imageError.set(null);
    const el = this.textareaEl().nativeElement;
    el.value = '';
    el.style.height = 'auto';
  }
}
