/** Single source of truth for "are tools offered at all right now" — chat.service.ts and models.controller.ts both defer to this. */
export function isWebSearchEnabled(): boolean {
  return process.env.WEB_SEARCH_ENABLED === 'true';
}
