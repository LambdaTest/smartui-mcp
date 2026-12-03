import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { z } from 'zod/v4';
import { API_BASE_URL, API_HOST_SUFFIXES, ENVIRONMENTS, ENV_VAR, type Environment, INLINE_IMAGE_MODES, type InlineImageMode } from '../constants/index.js';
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
});

export interface LoadConfigOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  homedir?: string;
}

export function loadConfig(options: LoadConfigOptions): Config {
  const merged = { ...readDotEnv(options.cwd), ...definedOnly(options.env) };
  const parsed = envSchema.safeParse(merged);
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
    `Add them to the env block of this MCP server in your client config, or to a .env file in the project root.`,
  );
}

function readDotEnv(cwd: string): Record<string, string> {
  const file = path.join(cwd, '.env');
  if (!fs.existsSync(file)) return {};
  return parseEnv(fs.readFileSync(file, 'utf8')) as Record<string, string>;
}

function definedOnly(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
