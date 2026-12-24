import type { Message } from '@contracts';

export interface ChatImageAttachment {
  dataUrl: string;
  name: string;
}

export interface ChatMessage extends Message {
  localImages?: ChatImageAttachment[];
}
