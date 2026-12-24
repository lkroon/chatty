import { TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection } from '@angular/core';
import { provideRouter } from '@angular/router';
import { RealChatApi } from './real-chat-api';
import { ChatApiError } from './chat-api';

describe('RealChatApi image requests', () => {
  it('serializes current-turn images and surfaces validation errors', async () => {
    TestBed.configureTestingModule({
      providers: [RealChatApi, provideRouter([]), provideZonelessChangeDetection()],
    });
    const api = TestBed.inject(RealChatApi);
    const fetchSpy = spyOn(window, 'fetch').and.resolveTo(
      new Response(JSON.stringify({ message: 'Images are not supported by Model A.' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const images = ['data:image/png;base64,AAAA'];
    const requestId = '123e4567-e89b-42d3-a456-426614174000';

    const error = await new Promise<Error>((resolve) => {
      api.sendChat({ model: 'model-a', content: '', requestId, images }).subscribe({
        error: (value: Error) => resolve(value),
      });
    });

    expect(error.message).toBe('Images are not supported by Model A.');
    expect(error).toEqual(jasmine.any(ChatApiError));
    expect((error as ChatApiError).status).toBe(400);
    const [path, init] = fetchSpy.calls.mostRecent().args;
    expect(path).toBe('/api/chat');
    expect(JSON.parse(String(init?.body))).toEqual({
      model: 'model-a',
      content: '',
      requestId,
      images,
    });
  });
});
