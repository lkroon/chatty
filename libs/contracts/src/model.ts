/**
 * A chat model exposed by `GET /api/models`.
 *
 * `label` and `family` are resolved at runtime by the api (workstream A)
 * from the live OpenRouter upstream model list, falling back to id-as-label
 * when the upstream doesn't supply one. This package intentionally does
 * NOT ship a hardcoded id -> label/family map.
 */
export interface Model {
  id: string;
  label: string;
  family: string;
  /**
   * Wave 1.5: true when tools may currently be offered (WEB_SEARCH_ENABLED).
   * Absent/false when tools are off — not a per-model capability claim about
   * the upstream model.
   */
  toolCapable?: boolean;
  imageCapable?: boolean;
}

/**
 * Parses the `OPENROUTER_MODELS` env var: a comma-separated list of
 * OpenRouter model ids, e.g. `"z-ai/glm-5.3,qwen/qwen3.8-flash"`.
 * Whitespace around ids is trimmed and empty entries (from a blank var,
 * trailing commas, etc.) are dropped.
 *
 * An empty/undefined input yields an empty array, meaning `/api/models`
 * should serve only the cached upstream list.
 */
export function parseModelsCsv(csv: string | undefined | null): string[] {
  if (!csv) {
    return [];
  }
  return csv
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
}
