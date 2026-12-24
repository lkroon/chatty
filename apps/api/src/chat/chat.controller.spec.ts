import { EventEmitter } from 'node:events';
import type { Request, Response } from 'express';
import type { ChatRequest } from '@contracts/chat';
import { ChatController } from './chat.controller';
import { ChatService } from './chat.service';
import { validateChatRequest } from './chat-request-validation';

jest.mock('./chat-request-validation', () => ({
  ...jest.requireActual('./chat-request-validation'),
  validateChatRequest: jest.fn(),
}));

class MockResponse extends EventEmitter {
  writableEnded = false;
  destroyed = false;
  set = jest.fn();
  flushHeaders = jest.fn();
  write = jest.fn();
  end = jest.fn(() => {
    this.writableEnded = true;
  });
}

describe('ChatController disconnects', () => {
  beforeEach(() => {
    jest.mocked(validateChatRequest).mockReset();
  });

  it('does not start an exchange when the client disconnects during validation', async () => {
    let resolveValidation: (request: ChatRequest) => void;
    jest.mocked(validateChatRequest).mockReturnValue(
      new Promise((resolve) => {
        resolveValidation = resolve;
      }),
    );
    const run = jest.fn();
    const service = {
      isKnownModel: () => true,
      isImageCapable: () => true,
      run,
    } as unknown as ChatService;
    const controller = new ChatController(service);
    const req = { session: { accountId: 'acct-1' } } as unknown as Request;
    const res = new MockResponse();

    const pending = controller.chat(req, res as unknown as Response, {
      model: 'vision',
      content: '',
      images: ['data:image/png;base64,AAAA'],
    });
    res.emit('close');
    resolveValidation!({
      model: 'vision',
      content: '',
      images: ['data:image/png;base64,AAAA'],
    });
    await pending;

    expect(run).not.toHaveBeenCalled();
    expect(res.set).not.toHaveBeenCalled();
    expect(res.end).toHaveBeenCalled();
    expect(jest.mocked(validateChatRequest).mock.calls[0][3]).toBeInstanceOf(
      AbortSignal,
    );
  });
});
