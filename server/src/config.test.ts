import { describe, it, expect, vi, afterEach } from 'vitest';

async function loadWith(value: string | undefined) {
  vi.resetModules();
  if (value === undefined) vi.stubEnv('MAX_GENERATION_WORKERS', undefined as unknown as string);
  else vi.stubEnv('MAX_GENERATION_WORKERS', value);
  return (await import('./config.js')).config;
}

describe('MAX_GENERATION_WORKERS', () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it('is unset (pipeline default) when absent or set but empty', async () => {
    expect((await loadWith(undefined)).MAX_GENERATION_WORKERS).toBeUndefined();
    expect((await loadWith('')).MAX_GENERATION_WORKERS).toBeUndefined();
  });

  it('parses a positive integer and refuses zero', async () => {
    expect((await loadWith('3')).MAX_GENERATION_WORKERS).toBe(3);
    await expect(loadWith('0')).rejects.toThrow(/greater than 0/);
  });
});
