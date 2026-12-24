import { isWebSearchEnabled } from './tool-capable-models';

describe('tool-capable-models', () => {
  const originalEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...originalEnv };
  });

  it('isWebSearchEnabled is false unless the env var is exactly "true"', () => {
    delete process.env.WEB_SEARCH_ENABLED;
    expect(isWebSearchEnabled()).toBe(false);
    process.env.WEB_SEARCH_ENABLED = 'yes';
    expect(isWebSearchEnabled()).toBe(false);
    process.env.WEB_SEARCH_ENABLED = 'true';
    expect(isWebSearchEnabled()).toBe(true);
  });
});
