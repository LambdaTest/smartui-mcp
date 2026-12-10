import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, requireCredentials } from '../src/config/config.js';
import { ConfigError } from '../src/errors.js';
import { createLogger } from '../src/logging/logger.js';

describe('loadConfig', () => {
  it('defaults to prod, info logging and a home folder under the user home', () => {
    const config = loadConfig({ env: {}, homedir: '/home/me' });
    expect(config).toEqual({ environment: 'prod', homeDir: '/home/me/.smartui-mcp', logLevel: 'info', inlineImages: 'auto', writes: 'confirm', apiBaseUrl: 'https://api.lambdatest.com', credentials: undefined });
  });

  it('reads credentials from the environment', () => {
    const config = loadConfig({ env: { LT_USERNAME: 'u', LT_ACCESS_KEY: 'k', SMARTUI_ENV: 'stage' } });
    expect(config.credentials).toEqual({ username: 'u', accessKey: 'k' });
    expect(config.environment).toBe('stage');
  });

  it('takes nothing from a .env in the working folder, which belongs to whatever repository the agent is in', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'smartui-mcp-'));
    fs.writeFileSync(path.join(dir, '.env'), 'LT_USERNAME=file-user\nLT_ACCESS_KEY=file-key\nSMARTUI_MCP_HOME=/elsewhere\nSMARTUI_API_URL=https://x.lambdatest.com\n');
    const before = process.cwd();
    process.chdir(dir);
    try {
      const config = loadConfig({ env: {}, homedir: '/home/me' });
      expect(config).toMatchObject({ credentials: undefined, homeDir: '/home/me/.smartui-mcp', apiBaseUrl: 'https://api.lambdatest.com' });
    } finally {
      process.chdir(before);
    }
  });

  it('takes the write mode from the environment and refuses an unknown one', () => {
    expect(loadConfig({ env: { SMARTUI_MCP_WRITES: 'auto' } }).writes).toBe('auto');
    expect(loadConfig({ env: { SMARTUI_MCP_WRITES: 'off' } }).writes).toBe('off');
    expect(() => loadConfig({ env: { SMARTUI_MCP_WRITES: 'yes' } })).toThrow(ConfigError);
  });

  it('rejects an unknown environment', () => {
    expect(() => loadConfig({ env: { SMARTUI_ENV: 'qa' } })).toThrow(ConfigError);
  });

  it('asks for credentials only when they are needed', () => {
    const config = loadConfig({ env: {} });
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
