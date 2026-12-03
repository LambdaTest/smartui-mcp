import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, requireCredentials } from '../src/config/config.js';
import { ConfigError } from '../src/errors.js';
import { createLogger } from '../src/logging/logger.js';

function tempDir(dotEnv?: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartui-mcp-'));
  if (dotEnv !== undefined) fs.writeFileSync(path.join(dir, '.env'), dotEnv);
  return dir;
}

describe('loadConfig', () => {
  it('defaults to prod, info logging and a home folder under the user home', () => {
    const config = loadConfig({ env: {}, cwd: tempDir(), homedir: '/home/me' });
    expect(config).toEqual({ environment: 'prod', homeDir: '/home/me/.smartui-mcp', logLevel: 'info', inlineImages: 'auto', apiBaseUrl: 'https://api.lambdatest.com', credentials: undefined });
  });

  it('reads credentials from the environment', () => {
    const config = loadConfig({ env: { LT_USERNAME: 'u', LT_ACCESS_KEY: 'k', SMARTUI_ENV: 'stage' }, cwd: tempDir() });
    expect(config.credentials).toEqual({ username: 'u', accessKey: 'k' });
    expect(config.environment).toBe('stage');
  });

  it('reads a .env in the working directory, with the environment winning', () => {
    const cwd = tempDir('LT_USERNAME=file-user\nLT_ACCESS_KEY=file-key\n');
    expect(loadConfig({ env: {}, cwd }).credentials).toEqual({ username: 'file-user', accessKey: 'file-key' });
    expect(loadConfig({ env: { LT_USERNAME: 'env-user' }, cwd }).credentials).toEqual({ username: 'env-user', accessKey: 'file-key' });
  });

  it('rejects an unknown environment', () => {
    expect(() => loadConfig({ env: { SMARTUI_ENV: 'qa' }, cwd: tempDir() })).toThrow(ConfigError);
  });

  it('asks for credentials only when they are needed', () => {
    const config = loadConfig({ env: {}, cwd: tempDir() });
    expect(() => requireCredentials(config)).toThrow(/LT_USERNAME and LT_ACCESS_KEY/);
  });
});

describe('logger', () => {
  it('writes JSON lines, honours the level and redacts secrets', () => {
    const lines: string[] = [];
    const log = createLogger({ level: 'info', secrets: ['super-secret-key'], write: (l) => lines.push(l), now: () => new Date(0) });
    log.debug('hidden');
    log.info('call', { header: 'Basic super-secret-key' });
    expect(lines).toEqual(['{"time":"1970-01-01T00:00:00.000Z","level":"info","message":"call","details":{"header":"Basic [redacted]"}}']);
  });
});
