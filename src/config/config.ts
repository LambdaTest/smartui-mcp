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
}

const envSchema = z.object({
  [ENV_VAR.USERNAME]: z.string().trim().min(1).optional(),
  [ENV_VAR.ACCESS_KEY]: z.string().trim().min(1).optional(),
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
  return {
    environment: env[ENV_VAR.ENVIRONMENT],
    homeDir: env[ENV_VAR.HOME] ?? path.join(options.homedir ?? os.homedir(), '.smartui-mcp'),
    logLevel: env[ENV_VAR.LOG_LEVEL],
    inlineImages: env[ENV_VAR.INLINE_IMAGES],
    writes: env[ENV_VAR.WRITES],
    apiBaseUrl: apiBaseUrl(env[ENV_VAR.API_URL], env[ENV_VAR.ENVIRONMENT]),
    credentials: username && accessKey ? { username, accessKey } : undefined,
  };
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
    `Add them to the env block of this MCP server in your client config.`,
  );
}

function definedOnly(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
