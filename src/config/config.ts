import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod/v4';
import { API_BASE_URL, API_HOST_SUFFIXES, ENVIRONMENTS, ENV_VAR, type Environment, INLINE_IMAGE_MODES, type InlineImageMode, WRITE_MODES, type WriteMode } from '../constants/index.js';
import { ConfigError } from '../errors.js';
import { LOG_LEVELS, type LogLevel } from '../logging/logger.js';

export interface Credentials {
  username: string;
  accessKey: string;
}

export interface Config {
  environment: Environment;
  homeDir: string;
  logLevel: LogLevel;
  inlineImages: InlineImageMode;
  writes: WriteMode;
  // Where the SmartUI APIs are called; the environment's host unless overridden for an internal environment.
  apiBaseUrl: string;
  // Missing credentials are reported on the first tool call, so the client can still list tools.
  credentials: Credentials | undefined;
  // Where the credentials came from, so a fix can name the right place.
  credentialSource: 'environment' | 'stored_login' | null;
  // Whether the login stored by `smartui login` is read here: production at the default API address only.
  storedLoginUsable: boolean;
}

const envSchema = z.object({
  // An empty or whitespace value is treated as unset, so the documented setup error is shown on the first tool call rather than a schema error at startup.
  [ENV_VAR.USERNAME]: z.string().trim().min(1).optional().catch(undefined),
  [ENV_VAR.ACCESS_KEY]: z.string().trim().min(1).optional().catch(undefined),
  [ENV_VAR.ENVIRONMENT]: z.enum(ENVIRONMENTS).default('prod'),
  [ENV_VAR.HOME]: z.string().trim().min(1).optional(),
  [ENV_VAR.LOG_LEVEL]: z.enum(LOG_LEVELS).default('info'),
  [ENV_VAR.INLINE_IMAGES]: z.enum(INLINE_IMAGE_MODES).default('auto'),
  [ENV_VAR.API_URL]: z.string().trim().min(1).optional(),
  [ENV_VAR.WRITES]: z.enum(WRITE_MODES).default('confirm'),
});

export interface LoadConfigOptions {
  env: NodeJS.ProcessEnv;
  homedir?: string;
}

// Settings come only from the environment the client starts the server with. No file in the working folder is
// read: that folder is whatever repository the agent was opened in, and it must not be able to say where the
// access key is sent or where files are written and deleted.
export function loadConfig(options: LoadConfigOptions): Config {
  const parsed = envSchema.safeParse(definedOnly(options.env));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new ConfigError(`Invalid ${String(issue?.path[0] ?? 'environment')}: ${issue?.message ?? 'unknown error'}`);
  }
  const env = parsed.data;
  const username = env[ENV_VAR.USERNAME];
  const accessKey = env[ENV_VAR.ACCESS_KEY];
  const userHome = options.homedir ?? os.homedir();
  const fromEnv = username && accessKey ? { username, accessKey } : undefined;
  const storedLoginUsable = env[ENV_VAR.ENVIRONMENT] === 'prod' && !env[ENV_VAR.API_URL];
  const stored = fromEnv || !storedLoginUsable ? undefined : readStoredCredentials(userHome);
  return {
    environment: env[ENV_VAR.ENVIRONMENT],
    homeDir: homeFolder(env[ENV_VAR.HOME], userHome),
    logLevel: env[ENV_VAR.LOG_LEVEL],
    inlineImages: env[ENV_VAR.INLINE_IMAGES],
    writes: env[ENV_VAR.WRITES],
    apiBaseUrl: apiBaseUrl(env[ENV_VAR.API_URL], env[ENV_VAR.ENVIRONMENT]),
    credentials: fromEnv ?? stored,
    credentialSource: fromEnv ? 'environment' : stored ? 'stored_login' : null,
    storedLoginUsable,
  };
}

// Downloads are written here and the clean tool deletes here, so it has to be a folder of its own. A client config
// is not a shell: "~" is not expanded for us, and a relative path would land inside whatever repository is open.
function homeFolder(value: string | undefined, userHome: string): string {
  if (!value) return path.join(userHome, '.smartui-mcp');
  const expanded = value === '~' ? userHome : value.startsWith('~/') ? path.join(userHome, value.slice(2)) : value;
  if (!path.isAbsolute(expanded)) {
    throw new ConfigError(`${ENV_VAR.HOME} must be an absolute path.`, `Use a full path such as ${path.join(userHome, '.smartui-mcp')}.`);
  }
  const folder = path.resolve(expanded);
  if (folder === path.parse(folder).root || folder === path.resolve(userHome)) {
    throw new ConfigError(`${ENV_VAR.HOME} must be a folder of its own, not ${folder}.`, `Use a folder inside it, such as ${path.join(folder, '.smartui-mcp')}.`);
  }
  return folder;
}

function apiBaseUrl(override: string | undefined, environment: Environment): string {
  if (!override) return API_BASE_URL[environment];
  let url: URL;
  try {
    url = new URL(override);
  } catch {
    throw new ConfigError(`${ENV_VAR.API_URL} is not a URL.`);
  }
  if (url.protocol !== 'https:' || !API_HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix))) {
    throw new ConfigError(`${ENV_VAR.API_URL} must be an https URL on ${API_HOST_SUFFIXES.join(', ')}.`);
  }
  return url.origin;
}

export function requireCredentials(config: Config): Credentials {
  if (config.credentials) return config.credentials;
  throw new ConfigError(
    `${ENV_VAR.USERNAME} and ${ENV_VAR.ACCESS_KEY} are not set.`,
    config.storedLoginUsable
      ? `Run \`smartui login\` in a terminal, or add them to the env block of this MCP server in your client config, then restart the client.`
      : `Add them to the env block of this MCP server in your client config, then restart the client. The login stored by \`smartui login\` is used only for production at the default API address.`,
  );
}

function definedOnly(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}

// Written by `smartui login` in the user's home folder, never the working folder; production credentials only.
export function storedCredentialsPath(userHome: string): string {
  return path.join(userHome, '.testmuai', 'smartui', 'credentials.json');
}

// A missing or unreadable file means no stored login, so setup reports credentials as not set.
function readStoredCredentials(userHome: string): Credentials | undefined {
  try {
    const stored = JSON.parse(fs.readFileSync(storedCredentialsPath(userHome), 'utf8')) as { username?: unknown; access_key?: unknown };
    const username = typeof stored.username === 'string' ? stored.username.trim() : '';
    const accessKey = typeof stored.access_key === 'string' ? stored.access_key.trim() : '';
    return username && accessKey ? { username, accessKey } : undefined;
  } catch {
    return undefined;
  }
}
