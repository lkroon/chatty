import type { ToolDefinition } from '../tools/tool-runtime';

export interface OpenrouterToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

export type OpenrouterContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string; detail?: string } };

interface OpenrouterMessageBase {
  tool_calls?: OpenrouterToolCall[];
  tool_call_id?: string;
}

export type OpenrouterMessage = OpenrouterMessageBase &
  (
    | {
        role: 'user';
        content: string | OpenrouterContentPart[];
      }
    | {
        role: 'assistant' | 'system' | 'tool';
        content: string;
      }
  );

export interface OpenrouterChatCompletionParams {
  model: string;
  messages: OpenrouterMessage[];
  /** Omitted entirely (not sent as an empty array) when tools shouldn't be offered this round. */
  tools?: ToolDefinition[];
  signal?: AbortSignal;
}

/** One tool call, fully reassembled from its streamed `index`-keyed fragments. */
export interface AccumulatedToolCall {
  id: string;
  name: string;
  /** Concatenated raw JSON string. Only safe to `JSON.parse` once the round ends. */
  arguments: string;
}

/**
 * One piece of a streamed completion, already normalized away from the
 * OpenRouter upstream's raw SSE JSON shape. Tool-call fragments and the
 * end-of-stream signal (`finish_reason` frame, `usage` trailer, then
 * `[DONE]`) are reassembled internally by `OpenrouterClient` — a consumer
 * only ever sees `delta`, `reasoning` and exactly one `done` per round,
 * and `done` carries whatever tool calls and cost were captured.
 */
export type OpenrouterStreamChunk =
  | { type: 'delta'; text: string }
  /**
   * The model's chain of thought is streaming (`delta.reasoning`
   * upstream). Carries no text — the reasoning itself is never surfaced
   * beyond this signal.
   */
  | { type: 'reasoning' }
  | {
      type: 'done';
      finishReason: string;
      toolCalls?: AccumulatedToolCall[];
      /** USD cost from the trailer frame's usage, or `null` when absent/unparseable. */
      cost: number | null;
    };

/** Thrown by OpenrouterClient for any non-2xx response from the upstream. */
export class OpenrouterUpstreamError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    /**
     * The upstream's own error body, truncated. Never reaches the browser —
     * the chat stream sends a fixed string per status — but without it a
     * status-only log makes an upstream contract change (a newly required
     * header, say) undiagnosable from the outside.
     */
    public readonly body?: string,
  ) {
    super(message);
    this.name = 'OpenrouterUpstreamError';
  }
}
