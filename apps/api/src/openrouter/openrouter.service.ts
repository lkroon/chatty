import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { Model } from '@contracts/model';
import { parseModelsCsv } from '@contracts/model';
import { OpenrouterClient } from './openrouter-client';
import {
  OpenrouterChatCompletionParams,
  OpenrouterStreamChunk,
} from './openrouter-client.types';

/**
 * Wraps OpenrouterClient with the two pieces of state the rest of the app
 * needs: env-var configuration, and the boot-time model list cache for
 * GET /api/models.
 */
@Injectable()
export class OpenrouterService implements OnModuleInit {
  private readonly logger = new Logger(OpenrouterService.name);
  private readonly client: OpenrouterClient;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private cachedModels: Model[] = [];

  constructor() {
    this.baseUrl =
      process.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1';
    this.apiKey = process.env.OPENROUTER_API_KEY ?? '';
    this.client = new OpenrouterClient(this.baseUrl, this.apiKey);
  }

  async onModuleInit(): Promise<void> {
    if (!this.apiKey.trim()) {
      throw new Error('OPENROUTER_API_KEY is required');
    }
    await this.validateApiKey();
    this.cachedModels = await this.fetchModels();
    if (this.cachedModels.length === 0) {
      throw new Error(
        'No OpenRouter models available from upstream or OPENROUTER_MODELS',
      );
    }
  }

  /** Cached at boot, never refreshed (restart-only) — see class doc. */
  getModels(): Model[] {
    return this.cachedModels;
  }

  streamChatCompletion(
    params: OpenrouterChatCompletionParams,
  ): AsyncGenerator<OpenrouterStreamChunk> {
    return this.client.streamChatCompletion(params);
  }

  private async validateApiKey(): Promise<void> {
    const response = await fetch(`${this.baseUrl}/key`, {
      headers: { Authorization: `Bearer ${this.apiKey}` },
    });
    await response.arrayBuffer();
    if (!response.ok) {
      if (
        !this.isOfficialOpenRouterBaseUrl() &&
        (response.status === 404 || response.status === 405)
      ) {
        this.logger.warn(
          `OpenRouter /key responded ${response.status} for custom base URL ${this.baseUrl}; continuing with catalog validation`,
        );
        return;
      }
      throw new Error(`OpenRouter /key responded ${response.status}`);
    }
  }

  private isOfficialOpenRouterBaseUrl(): boolean {
    try {
      const { hostname } = new URL(this.baseUrl);
      return (
        hostname === 'openrouter.ai' || hostname.endsWith('.openrouter.ai')
      );
    } catch {
      return false;
    }
  }

  private async fetchModels(): Promise<Model[]> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
    } catch (err) {
      return this.fallbackToCsv(err);
    }

    if (!response.ok) {
      const err = new Error(`OpenRouter /models responded ${response.status}`);
      if (OpenrouterService.isTransientCatalogStatus(response.status)) {
        return this.fallbackToCsv(err);
      }
      throw err;
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch (err) {
      if (err instanceof SyntaxError) {
        throw err;
      }
      return this.fallbackToCsv(err);
    }
    const models = OpenrouterService.parseModelsResponse(body);
    if (models.length === 0) {
      throw new Error(
        'OpenRouter /models returned no compatible chat-completions text models',
      );
    }
    return models;
  }

  private fallbackToCsv(err: unknown): Model[] {
    this.logger.warn(
      `Falling back to OPENROUTER_MODELS csv: failed to fetch ${this.baseUrl}/models at boot (${(err as Error)?.message ?? err})`,
    );
    return this.csvModels();
  }

  private csvModels(): Model[] {
    return parseModelsCsv(process.env.OPENROUTER_MODELS).map((id) => ({
      id,
      label: id,
      family: id,
    }));
  }

  private static isTransientCatalogStatus(status: number): boolean {
    return status === 408 || status === 429 || status >= 500;
  }

  /**
   * Catalog entries fail closed unless their metadata explicitly allows text
   * input and exclusively text output on /api/v1/chat/completions. CSV fallback
   * IDs are instead an explicit operator allowlist because no catalog metadata
   * is available.
   */
  private static parseModelsResponse(body: unknown): Model[] {
    const data = (body as { data?: unknown[] })?.data;
    if (!Array.isArray(data)) {
      return [];
    }
    return data.flatMap((value): Model[] => {
      if (typeof value !== 'object' || value === null) {
        return [];
      }
      const entry = value as {
        id?: unknown;
        owned_by?: unknown;
        endpoints?: unknown;
        architecture?: {
          input_modalities?: unknown;
          output_modalities?: unknown;
        };
      };
      if (
        typeof entry.id !== 'string' ||
        entry.id.length === 0 ||
        entry.id.endsWith(':batch') ||
        !Array.isArray(entry.endpoints) ||
        !entry.endpoints.includes('/api/v1/chat/completions')
      ) {
        return [];
      }
      const architecture = entry.architecture;
      if (
        typeof architecture !== 'object' ||
        architecture === null ||
        !Array.isArray(architecture.input_modalities) ||
        !architecture.input_modalities.includes('text') ||
        !Array.isArray(architecture.output_modalities) ||
        architecture.output_modalities.length === 0 ||
        !architecture.output_modalities.every(
          (modality) => modality === 'text',
        )
      ) {
        return [];
      }
      return [
        {
          id: entry.id,
          label: entry.id,
          family:
            typeof entry.owned_by === 'string' && entry.owned_by.length > 0
              ? entry.owned_by
              : entry.id,
        },
      ];
    });
  }
}
