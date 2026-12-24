import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { OpenrouterService } from './openrouter.service';

async function startFakeUpstream(
  handler: http.RequestListener,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

describe('OpenrouterService model caching', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('caches the upstream /models list at boot and never refetches', async () => {
    let hits = 0;
    const fake = await startFakeUpstream((req, res) => {
      hits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'glm-5.3', architecture: { input_modalities: ['text'] } },
            {
              id: 'qwen-3.5',
              architecture: { input_modalities: ['text', 'image'] },
            },
          ],
        }),
      );
    });

    try {
      process.env.OPENROUTER_BASE_URL = fake.baseUrl;
      process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_MODELS = '';

      const service = new OpenrouterService();
      await service.onModuleInit();

      expect(service.getModels()).toEqual([
        { id: 'glm-5.3', label: 'glm-5.3', family: 'glm-5.3' },
        {
          id: 'qwen-3.5',
          label: 'qwen-3.5',
          family: 'qwen-3.5',
          imageCapable: true,
        },
      ]);
      expect(hits).toBe(1);

      // Calling getModels() again does not hit the upstream a second time.
      service.getModels();
      expect(hits).toBe(1);
    } finally {
      await fake.close();
    }
  });

  it('falls back to OPENROUTER_MODELS csv when the boot fetch fails', async () => {
    const fake = await startFakeUpstream((req, res) => {
      res.writeHead(500);
      res.end('boom');
    });

    try {
      process.env.OPENROUTER_BASE_URL = fake.baseUrl;
      process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_MODELS = 'glm-5.3,qwen-3.5';

      const service = new OpenrouterService();
      await service.onModuleInit();

      expect(service.getModels()).toEqual([
        { id: 'glm-5.3', label: 'glm-5.3', family: 'glm-5.3' },
        { id: 'qwen-3.5', label: 'qwen-3.5', family: 'qwen-3.5' },
      ]);
    } finally {
      await fake.close();
    }
  });

  it('rejects initialization when OPENROUTER_API_KEY is missing', async () => {
    delete process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_MODELS = 'glm-5.3';
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'glm-5.3' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    try {
      const service = new OpenrouterService();
      await expect(service.onModuleInit()).rejects.toThrow(
        'OPENROUTER_API_KEY is required',
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it('rejects initialization when the boot fetch fails and OPENROUTER_MODELS is empty', async () => {
    const fake = await startFakeUpstream((req, res) => {
      res.writeHead(500);
      res.end('boom');
    });

    try {
      process.env.OPENROUTER_BASE_URL = fake.baseUrl;
      process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_MODELS = '';

      const service = new OpenrouterService();
      await expect(service.onModuleInit()).rejects.toThrow(
        'No OpenRouter models available from upstream or OPENROUTER_MODELS',
      );
    } finally {
      await fake.close();
    }
  });

  it('defaults to the OpenRouter API base URL', async () => {
    delete process.env.OPENROUTER_BASE_URL;
    process.env.OPENROUTER_API_KEY = 'test-key';
    process.env.OPENROUTER_MODELS = '';
    const fetchSpy = jest.spyOn(global, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ data: [{ id: 'z-ai/glm-5.3' }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    try {
      const service = new OpenrouterService();
      await service.onModuleInit();

      expect(fetchSpy).toHaveBeenCalledWith(
        'https://openrouter.ai/api/v1/models',
        expect.objectContaining({
          headers: { Authorization: 'Bearer test-key' },
        }),
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
