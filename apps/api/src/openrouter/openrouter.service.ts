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
    if (!this.apiKey) {
      throw new Error('OPENROUTER_API_KEY is required');
    }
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

  private async fetchModels(): Promise<Model[]> {
    try {
      const response = await fetch(`${this.baseUrl}/models`, {
        headers: { Authorization: `Bearer ${this.apiKey}` },
      });
      if (!response.ok) {
        throw new Error(`OpenRouter /models responded ${response.status}`);
      }
      const body: unknown = await response.json();
      const models = OpenrouterService.parseModelsResponse(body);
      if (models.length === 0) {
        throw new Error('OpenRouter /models returned no model ids');
      }
      return models;
    } catch (err) {
      // Boot fetch failure -> fall back to the static OPENROUTER_MODELS csv
      // per the plan.
      this.logger.warn(
        `Falling back to OPENROUTER_MODELS csv: failed to fetch ${this.baseUrl}/models at boot (${(err as Error)?.message ?? err})`,
      );
      return parseModelsCsv(process.env.OPENROUTER_MODELS).map((id) => ({
        id,
        label: id,
        family: id,
      }));
    }
  }

  /**
   * OpenAI-compatible `GET /models` response `{ data: [{ id, owned_by? }] }`.
   * `label` defaults to `id` (no hardcoded id -> label map); `family` falls
   * back the same way, preferring `owned_by` (OpenRouter sends the provider
   * slug, e.g. `z-ai`) if the upstream happens to send one.
   */
  private static parseModelsResponse(body: unknown): Model[] {
    const data = (body as { data?: unknown[] })?.data;
    if (!Array.isArray(data)) {
      return [];
    }
    return data
      .map(
        (entry) =>
          entry as {
            id?: unknown;
            owned_by?: unknown;
            architecture?: { input_modalities?: unknown };
          },
      )
      .filter(
        (
          entry,
        ): entry is {
          id: string;
          owned_by?: unknown;
          architecture?: { input_modalities?: unknown };
        } => typeof entry.id === 'string' && entry.id.length > 0,
      )
      .map((entry) => ({
        id: entry.id,
        label: entry.id,
        family:
          typeof entry.owned_by === 'string' && entry.owned_by.length > 0
            ? entry.owned_by
            : entry.id,
        ...(Array.isArray(entry.architecture?.input_modalities) &&
        entry.architecture?.input_modalities.includes('image')
          ? { imageCapable: true }
          : {}),
      }));
  }
}
