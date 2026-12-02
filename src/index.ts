import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApp } from './app.js';
import { loadConfig } from './config/config.js';
import { AppError } from './errors.js';
import { VERSION } from './version.js';

async function main(): Promise<void> {
  const config = loadConfig({ env: process.env, cwd: process.cwd() });
  const { server, log } = createApp(config, VERSION);
  await server.connect(new StdioServerTransport());
  log.info('started', { version: VERSION, environment: config.environment, credentials: config.credentials ? 'set' : 'missing' });
}

main().catch((error: unknown) => {
  const message = error instanceof AppError ? `${error.message}${error.hint ? ` ${error.hint}` : ''}` : String(error);
  process.stderr.write(`smartui-mcp failed to start: ${message}\n`);
  process.exit(1);
});
