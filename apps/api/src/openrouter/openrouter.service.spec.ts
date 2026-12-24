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

function catalogModel(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    canonical_slug: id,
    name: id,
    created: 1798084902,
    description: 'Fake OpenRouter catalog entry',
    context_length: 128000,
    architecture: {
      modality: 'text->text',
      input_modalities: ['text'],
      output_modalities: ['text'],
      tokenizer: 'Other',
      instruct_type: null,
    },
    pricing: { prompt: '0.000001', completion: '0.000002' },
    supported_parameters: ['tools', 'tool_choice'],
    endpoints: ['/api/v1/chat/completions'],
    ...overrides,
  };
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

function sendValidKey(res: http.ServerResponse): void {
  sendJson(res, 200, {
    data: { label: 'test-key', usage: 0, limit: null, is_free_tier: false },
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('OpenrouterService model caching', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    jest.restoreAllMocks();
  });

  it('caches the compatible upstream /models list at boot and never refetches', async () => {
    let keyHits = 0;
    let modelHits = 0;
    const fake = await startFakeUpstream((req, res) => {
      if (req.url === '/key') {
        keyHits += 1;
        sendValidKey(res);
        return;
      }
      if (req.url === '/models') {
        modelHits += 1;
        sendJson(res, 200, {
          data: [
            catalogModel('mistralai/mistral-5-flash'),
            catalogModel('z-ai/glm-5.3'),
          ],
        });
        return;
      }
      sendJson(res, 404, { error: { message: 'not found' } });
    });

    try {
      process.env.OPENROUTER_BASE_URL = fake.baseUrl;
      process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_MODELS = '';

      const service = new OpenrouterService();
      await service.onModuleInit();

      expect(service.getModels()).toEqual([
        {
          id: 'mistralai/mistral-5-flash',
          label: 'mistralai/mistral-5-flash',
          family: 'mistralai/mistral-5-flash',
        },
        {
          id: 'z-ai/glm-5.3',
          label: 'z-ai/glm-5.3',
          family: 'z-ai/glm-5.3',
        },
      ]);
      expect(keyHits).toBe(1);
      expect(modelHits).toBe(1);

      service.getModels();
      expect(keyHits).toBe(1);
      expect(modelHits).toBe(1);
    } finally {
      await fake.close();
    }
  });

  it('keeps preferred and multimodal-input chat models while filtering batch, non-chat, non-text, mixed-output, and unknown entries', async () => {
    const fake = await startFakeUpstream((req, res) => {
      if (req.url === '/key') {
        sendValidKey(res);
        return;
      }
      sendJson(res, 200, {
        data: [
          catalogModel('mistralai/mistral-5-flash'),
          catalogModel('multimodal/input-model', {
            architecture: {
              modality: 'text+image->text',
              input_modalities: ['text', 'image'],
              output_modalities: ['text'],
              tokenizer: 'Other',
              instruct_type: null,
            },
          }),
          catalogModel('openai/gpt-5:batch', {
            endpoints: ['/api/v1/batches'],
          }),
          catalogModel('openai/gpt-5-responses', {
            endpoints: ['/api/v1/responses'],
          }),
          catalogModel('recraft/image-model', {
            architecture: {
              modality: 'text->image',
              input_modalities: ['text'],
              output_modalities: ['image'],
              tokenizer: null,
              instruct_type: null,
            },
          }),
          catalogModel('mixed/output-model', {
            architecture: {
              modality: 'text+image->text+image',
              input_modalities: ['text', 'image'],
              output_modalities: ['text', 'image'],
              tokenizer: 'Other',
              instruct_type: null,
            },
          }),
          { id: 'unknown/metadata-model' },
        ],
      });
    });

    try {
      process.env.OPENROUTER_BASE_URL = fake.baseUrl;
      process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_MODELS = '';

      const service = new OpenrouterService();
      await service.onModuleInit();

      expect(service.getModels()).toEqual([
        {
          id: 'mistralai/mistral-5-flash',
          label: 'mistralai/mistral-5-flash',
          family: 'mistralai/mistral-5-flash',
        },
        {
          id: 'multimodal/input-model',
          label: 'multimodal/input-model',
          family: 'multimodal/input-model',
        },
      ]);
    } finally {
      await fake.close();
    }
  });

  it('fails closed instead of using CSV when a successful catalog has no compatible metadata', async () => {
    const fake = await startFakeUpstream((req, res) => {
      if (req.url === '/key') {
        sendValidKey(res);
        return;
      }
      sendJson(res, 200, { data: [{ id: 'unknown/metadata-model' }] });
    });

    try {
      process.env.OPENROUTER_BASE_URL = fake.baseUrl;
      process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_MODELS = 'mistralai/mistral-5-flash';

      const service = new OpenrouterService();
      await expect(service.onModuleInit()).rejects.toThrow(
        'OpenRouter /models returned no compatible chat-completions text models',
      );
      expect(service.getModels()).toEqual([]);
    } finally {
      await fake.close();
    }
  });

  it('uses CSV IDs as an explicit operator allowlist after a transient 5xx catalog failure', async () => {
    const fake = await startFakeUpstream((req, res) => {
      if (req.url === '/key') {
        sendValidKey(res);
        return;
      }
      sendJson(res, 500, { error: { message: 'boom' } });
    });

    try {
      process.env.OPENROUTER_BASE_URL = fake.baseUrl;
      process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_MODELS =
        'mistralai/mistral-5-flash,operator/custom-model';

      const service = new OpenrouterService();
      await service.onModuleInit();

      expect(service.getModels()).toEqual([
        {
          id: 'mistralai/mistral-5-flash',
          label: 'mistralai/mistral-5-flash',
          family: 'mistralai/mistral-5-flash',
        },
        {
          id: 'operator/custom-model',
          label: 'operator/custom-model',
          family: 'operator/custom-model',
        },
      ]);
    } finally {
      await fake.close();
    }
  });

  it('preserves CSV fallback for a network failure after credential validation', async () => {
    process.env.OPENROUTER_BASE_URL = 'http://openrouter.test';
    process.env.OPENROUTER_API_KEY = 'test-key';
    process.env.OPENROUTER_MODELS = 'mistralai/mistral-5-flash';
    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      if (String(input) === 'http://openrouter.test/key') {
        return jsonResponse({ data: { label: 'test-key', usage: 0 } });
      }
      throw new TypeError('fetch failed');
    });

    const service = new OpenrouterService();
    await service.onModuleInit();

    expect(service.getModels()).toEqual([
      {
        id: 'mistralai/mistral-5-flash',
        label: 'mistralai/mistral-5-flash',
        family: 'mistralai/mistral-5-flash',
      },
    ]);
  });

  it('rejects initialization when OPENROUTER_API_KEY is missing', async () => {
    delete process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_MODELS = 'mistralai/mistral-5-flash';
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(jsonResponse({ data: [] }));

    const service = new OpenrouterService();
    await expect(service.onModuleInit()).rejects.toThrow(
      'OPENROUTER_API_KEY is required',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects a whitespace-only OPENROUTER_API_KEY without fetching', async () => {
    process.env.OPENROUTER_API_KEY = '   ';
    process.env.OPENROUTER_MODELS = 'mistralai/mistral-5-flash';
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(jsonResponse({ data: [] }));

    const service = new OpenrouterService();
    await expect(service.onModuleInit()).rejects.toThrow(
      'OPENROUTER_API_KEY is required',
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects invalid credentials without consulting the public catalog or CSV', async () => {
    let modelHits = 0;
    const fake = await startFakeUpstream((req, res) => {
      if (req.url === '/key') {
        sendJson(res, 401, {
          error: { code: 401, message: 'Invalid API key' },
        });
        return;
      }
      modelHits += 1;
      sendJson(res, 200, {
        data: [catalogModel('mistralai/mistral-5-flash')],
      });
    });

    try {
      process.env.OPENROUTER_BASE_URL = fake.baseUrl;
      process.env.OPENROUTER_API_KEY = 'invalid-key';
      process.env.OPENROUTER_MODELS = 'mistralai/mistral-5-flash';

      const service = new OpenrouterService();
      await expect(service.onModuleInit()).rejects.toThrow(
        'OpenRouter /key responded 401',
      );
      expect(modelHits).toBe(0);
      expect(service.getModels()).toEqual([]);
    } finally {
      await fake.close();
    }
  });

  it('fails fast when credential validation is transiently unavailable instead of trusting CSV', async () => {
    let modelHits = 0;
    const fake = await startFakeUpstream((req, res) => {
      if (req.url === '/key') {
        sendJson(res, 503, { error: { message: 'unavailable' } });
        return;
      }
      modelHits += 1;
      sendJson(res, 200, { data: [] });
    });

    try {
      process.env.OPENROUTER_BASE_URL = fake.baseUrl;
      process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_MODELS = 'mistralai/mistral-5-flash';

      const service = new OpenrouterService();
      await expect(service.onModuleInit()).rejects.toThrow(
        'OpenRouter /key responded 503',
      );
      expect(modelHits).toBe(0);
    } finally {
      await fake.close();
    }
  });

  it.each([404, 405])(
    'uses the compatible catalog when a custom base URL has no /key endpoint (%i)',
    async (status) => {
      let modelHits = 0;
      const fake = await startFakeUpstream((req, res) => {
        if (req.url === '/key') {
          sendJson(res, status, { error: { message: 'not found' } });
          return;
        }
        modelHits += 1;
        sendJson(res, 200, {
          data: [catalogModel('mistralai/mistral-5-flash')],
        });
      });

      try {
        process.env.OPENROUTER_BASE_URL = fake.baseUrl;
        process.env.OPENROUTER_API_KEY = 'test-key';
        process.env.OPENROUTER_MODELS = 'mistralai/mistral-5-flash';

        const service = new OpenrouterService();
        await service.onModuleInit();

        expect(service.getModels()).toEqual([
          {
            id: 'mistralai/mistral-5-flash',
            label: 'mistralai/mistral-5-flash',
            family: 'mistralai/mistral-5-flash',
          },
        ]);
        expect(modelHits).toBe(1);
      } finally {
        await fake.close();
      }
    },
  );

  it('uses a compatible custom catalog without /key when CSV is empty', async () => {
    let modelHits = 0;
    const fake = await startFakeUpstream((req, res) => {
      if (req.url === '/key') {
        sendJson(res, 404, { error: { message: 'not found' } });
        return;
      }
      modelHits += 1;
      sendJson(res, 200, {
        data: [catalogModel('mistralai/mistral-5-flash')],
      });
    });

    try {
      process.env.OPENROUTER_BASE_URL = fake.baseUrl;
      process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_MODELS = '';

      const service = new OpenrouterService();
      await service.onModuleInit();

      expect(service.getModels()).toEqual([
        {
          id: 'mistralai/mistral-5-flash',
          label: 'mistralai/mistral-5-flash',
          family: 'mistralai/mistral-5-flash',
        },
      ]);
      expect(modelHits).toBe(1);
    } finally {
      await fake.close();
    }
  });

  it('rejects custom catalog authentication errors after /key is unavailable', async () => {
    const fake = await startFakeUpstream((req, res) => {
      if (req.url === '/key') {
        sendJson(res, 404, { error: { message: 'not found' } });
        return;
      }
      sendJson(res, 401, { error: { message: 'invalid key' } });
    });

    try {
      process.env.OPENROUTER_BASE_URL = fake.baseUrl;
      process.env.OPENROUTER_API_KEY = 'invalid-key';
      process.env.OPENROUTER_MODELS = 'mistralai/mistral-5-flash';

      const service = new OpenrouterService();
      await expect(service.onModuleInit()).rejects.toThrow(
        'OpenRouter /models responded 401',
      );
    } finally {
      await fake.close();
    }
  });

  it.each([401, 404])(
    'keeps official OpenRouter /key %i failures fail-fast even with CSV configured',
    async (status) => {
      delete process.env.OPENROUTER_BASE_URL;
      process.env.OPENROUTER_API_KEY = 'invalid-key';
      process.env.OPENROUTER_MODELS = 'mistralai/mistral-5-flash';
      const fetchSpy = jest
        .spyOn(global, 'fetch')
        .mockResolvedValue(
          jsonResponse({ error: { message: 'key rejected' } }, status),
        );

      const service = new OpenrouterService();
      await expect(service.onModuleInit()).rejects.toThrow(
        `OpenRouter /key responded ${status}`,
      );
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledWith(
        'https://openrouter.ai/api/v1/key',
        expect.objectContaining({
          headers: { Authorization: 'Bearer invalid-key' },
        }),
      );
    },
  );

  it('rejects permanent catalog client errors instead of using CSV', async () => {
    const fake = await startFakeUpstream((req, res) => {
      if (req.url === '/key') {
        sendValidKey(res);
        return;
      }
      sendJson(res, 400, { error: { message: 'bad catalog request' } });
    });

    try {
      process.env.OPENROUTER_BASE_URL = fake.baseUrl;
      process.env.OPENROUTER_API_KEY = 'test-key';
      process.env.OPENROUTER_MODELS = 'mistralai/mistral-5-flash';

      const service = new OpenrouterService();
      await expect(service.onModuleInit()).rejects.toThrow(
        'OpenRouter /models responded 400',
      );
      expect(service.getModels()).toEqual([]);
    } finally {
      await fake.close();
    }
  });

  it('rejects initialization when a transient catalog failure and CSV both yield no models', async () => {
    const fake = await startFakeUpstream((req, res) => {
      if (req.url === '/key') {
        sendValidKey(res);
        return;
      }
      sendJson(res, 500, { error: { message: 'boom' } });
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

  it('defaults to the OpenRouter API base URL for key validation and the catalog', async () => {
    delete process.env.OPENROUTER_BASE_URL;
    process.env.OPENROUTER_API_KEY = 'test-key';
    process.env.OPENROUTER_MODELS = '';
    const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(
      async (input) => {
        const url = String(input);
        if (url === 'https://openrouter.ai/api/v1/key') {
          return jsonResponse({ data: { label: 'test-key', usage: 0 } });
        }
        if (url === 'https://openrouter.ai/api/v1/models') {
          return jsonResponse({
            data: [catalogModel('mistralai/mistral-5-flash')],
          });
        }
        throw new Error(`Unexpected URL ${url}`);
      },
    );

    const service = new OpenrouterService();
    await service.onModuleInit();

    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      'https://openrouter.ai/api/v1/key',
      expect.objectContaining({
        headers: { Authorization: 'Bearer test-key' },
      }),
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      'https://openrouter.ai/api/v1/models',
      expect.objectContaining({
        headers: { Authorization: 'Bearer test-key' },
      }),
    );
  });
});
