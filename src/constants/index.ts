export const SERVER_NAME = 'smartui-mcp';

export const ENVIRONMENTS = ['prod', 'stage'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const API_BASE_URL: Record<Environment, string> = {
  prod: 'https://api.lambdatest.com',
  stage: 'https://stage-api.lambdatestinternal.com',
};

// Where a person opens the same account in a browser. A project with GDPR compliance on is shown in the EU dashboard,
// although its data is read through the same API.
export const DASHBOARD_BASE_URL: Record<Environment, { standard: string; eu: string }> = {
  prod: { standard: 'https://smartui.lambdatest.com', eu: 'https://eu-smartui.lambdatest.com' },
  stage: { standard: 'https://stage-smartui.lambdatestinternal.com', eu: 'https://stage-eu-smartui.lambdatestinternal.com' },
};

export const API_PATH = {
  PROJECTS: '/des-smartui/3.0/project',
  BUILDS: '/des-smartui/3.0/build',
  SCREENSHOTS: '/smartui/2.0/build/screenshots',
  ARTEFACT: '/des-smartui/3.0/serve-screenshot',
  TESTINFO: '/des-smartui/3.0/testinfo',
  REGIONS: '/des-smartui/3.0/screenshot-boxes',
  SCREENSHOT_STATUS: '/des-smartui/1.0/screenshot',
  AI_DIFF: '/des-smartui/3.0/ai-diffing',
  // followed by /<build id>/errors
  BUILD_ERRORS: '/des-smartui/3.0/build',
  AI_SUMMARY: '/des-smartui/3.0/classification',
  AI_IGNORE_RULES: '/des-smartui/3.0/classification/ignore-rules',
  AI_GROUP_ACTION: '/des-smartui/3.0/classification/group-action',
  AI_GROUP_UNDO: '/des-smartui/3.0/classification/group-action/undo',
  COMPARISON: '/des-smartui/3.0/smart-ignore',
  CREATE_PROJECT: '/des-smartui/3.0/create/project',
} as const;

// serve-screenshot redirects to a short-lived signed link on one of these hosts.
export const ARTEFACT_HOST_SUFFIXES = ['.lambdatest.com', '.lambdatestinternal.com'] as const;
// S3 only: other hosts under amazonaws.com (load balancers, API gateways) can be created by anyone.
// The label must be exactly "s3" (optionally accelerate, fips, dualstack and a region): "s3foo.elb.amazonaws.com" is not S3.
export const ARTEFACT_S3_HOST = /(^|\.)s3(-accelerate|-fips)?(\.dualstack)?([.-][a-z]{2}(-[a-z]+)+-\d+)?\.amazonaws\.com(\.cn)?$/;

export const HTTP = {
  TIMEOUT_MS: 30_000,
  ATTEMPTS: 3,
  BACKOFF_MS: 300,
  // The longest a retry waits because the server asked it to; a longer wait is reported instead of slept through.
  MAX_RETRY_WAIT_MS: 10_000,
  MAX_ARTEFACT_BYTES: 25 * 1024 * 1024,
} as const;

export const PAGE = {
  DEFAULT_LIMIT: 25,
  MAX_LIMIT: 100,
} as const;

// DES returns at most 1000 projects per request whatever limit is asked for, so a larger account is read in pages.
// The page cap and the time budget bound the work for a very large account; the list is then the most recently
// updated projects, marked incomplete.
export const PROJECT_LIST = {
  PAGE_SIZE: 1000,
  MAX_PAGES: 10,
  BUDGET_MS: 40_000,
} as const;

export const CACHE = {
  MAX_BYTES: 1024 * 1024 * 1024,
  MAX_AGE_MS: 7 * 24 * 60 * 60 * 1000,
  // The size limit is applied again each time this much has been written.
  PRUNE_EVERY_BYTES: 64 * 1024 * 1024,
  // A kept file is checked against SmartUI once it has gone this long unconfirmed, whatever its screenshot's row says.
  RECHECK_MS: 24 * 60 * 60 * 1000,
  // How many screenshot revisions a kept file remembers being confirmed under; one file serves several rows (a
  // PDF, every page of it).
  MAX_REVISIONS: 1024,
} as const;

// How long an answer from SmartUI is reused instead of asked for again.
export const REUSE = {
  SCREENSHOT_LIST_MS: 30_000,
  PROJECT_LIST_MS: 60_000,
  // Regions, build and diff-box caches expire after this so a change made in the dashboard is picked up on the next read.
  EVIDENCE_CACHE_MS: 60_000,
  // A project's GDPR flag that could not be read is not asked for again before this, so a failing build endpoint
  // does not hold up every tool call that gives links.
  UNKNOWN_GDPR_MS: 60_000,
} as const;

export const LOCAL_FILES = {
  // Crops no open review needs are removed oldest first once they pass this size.
  CROPS_MAX_BYTES: 512 * 1024 * 1024,
  TIDY_EVERY_MS: 10 * 60 * 1000,
} as const;

// The largest image that is decoded: a 1920px-wide page 52,000px tall. A small file can claim far more pixels than
// that and take a gigabyte of memory to open; sharp's own default limit is 268 million.
export const MAX_IMAGE_PIXELS = 100_000_000;

export const PDF_TEXT_TIMEOUT_MS = 20_000;

// Evidence pages are bounded by size, not area count: text is cheap, images are what fill a model's context.
export const EVIDENCE = {
  TEXT_BUDGET_CHARS: 16_000,
  IMAGE_BUDGET: 21,
  MAX_IMAGE_BYTES: 512 * 1024,
  CROP_PADDING_PX: 16,
  // Without page structure the crop is all the reader gets; diff boxes hug the changed glyphs, so it needs more around them.
  NO_DOM_CROP_PADDING_PX: 64,
  MAX_CROP_EDGE_PX: 1024,
} as const;

// Past this many distinct changes a build is too broken to review change by change; the rest goes to a person.
export const REVIEW = {
  MAX_GROUPS: 60,
  // Planning a review reads the page data of every open screenshot, several requests each. Past this many the
  // rest are left for a narrower review, so one call cannot turn into thousands of requests.
  MAX_SCREENSHOTS: 200,
} as const;

// Diff boxes closer than this are one change to a reader, so they become one area.
export const AREA_MERGE_GAP_PX = 24;

// Ids become file and folder names, so one made only of dots is refused.
export const ID_PATTERN = /^(?!\.+$)[A-Za-z0-9._:-]{1,128}$/;

export const ENV_VAR = {
  USERNAME: 'LT_USERNAME',
  ACCESS_KEY: 'LT_ACCESS_KEY',
  ENVIRONMENT: 'SMARTUI_ENV',
  HOME: 'SMARTUI_MCP_HOME',
  LOG_LEVEL: 'SMARTUI_MCP_LOG_LEVEL',
  INLINE_IMAGES: 'SMARTUI_MCP_INLINE_IMAGES',
  API_URL: 'SMARTUI_API_URL',
  WRITES: 'SMARTUI_MCP_WRITES',
} as const;

// Credentials are sent to the API host, so an override must stay on a TestMu AI / LambdaTest domain.
export const API_HOST_SUFFIXES = ['.lambdatest.com', '.lambdatestinternal.com', '.testmuai.com'] as const;

// confirm: every change to the account is confirmed by the user first. auto: changes run when called. off: no write tools.
export const WRITE_MODES = ['confirm', 'auto', 'off'] as const;
export type WriteMode = (typeof WRITE_MODES)[number];

export const INLINE_IMAGE_MODES = ['auto', 'always', 'never'] as const;
export type InlineImageMode = (typeof INLINE_IMAGE_MODES)[number];
