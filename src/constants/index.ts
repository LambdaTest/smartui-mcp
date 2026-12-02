export const SERVER_NAME = 'smartui-mcp';

export const ENVIRONMENTS = ['prod', 'stage'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const API_BASE_URL: Record<Environment, string> = {
  prod: 'https://api.lambdatest.com',
  stage: 'https://stage-api.lambdatestinternal.com',
};

export const API_PATH = {
  PROJECTS: '/des-smartui/3.0/project',
  BUILDS: '/des-smartui/3.0/build',
  SCREENSHOTS: '/smartui/2.0/build/screenshots',
  ARTEFACT: '/des-smartui/3.0/serve-screenshot',
} as const;

// serve-screenshot redirects to a short-lived signed link on one of these hosts.
export const ARTEFACT_HOST_SUFFIXES = ['.amazonaws.com', '.lambdatest.com', '.lambdatestinternal.com'] as const;

export const HTTP = {
  TIMEOUT_MS: 30_000,
  ATTEMPTS: 3,
  BACKOFF_MS: 300,
  MAX_ARTEFACT_BYTES: 25 * 1024 * 1024,
} as const;

export const PAGE = {
  DEFAULT_LIMIT: 25,
  MAX_LIMIT: 100,
} as const;

// Diff boxes closer than this are one change to a reader, so they become one area.
export const AREA_MERGE_GAP_PX = 24;

export const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const ENV_VAR = {
  USERNAME: 'LT_USERNAME',
  ACCESS_KEY: 'LT_ACCESS_KEY',
  ENVIRONMENT: 'SMARTUI_ENV',
  HOME: 'SMARTUI_MCP_HOME',
  LOG_LEVEL: 'SMARTUI_MCP_LOG_LEVEL',
} as const;
