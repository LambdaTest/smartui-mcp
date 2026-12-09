import type { ScreenshotDto } from '../../src/smartui/dto.js';
import type { Build, Screenshot } from '../../src/domain/types.js';

const CDN = 'https://stage-automation-dotlapse-artefact.lambdatestinternal.com';
export const BUILD_PREFIX = 'org-33244476/01M700VD3XV0JH674JMVBE22MS/6472f03f-0275-4376-abec-2f163e8e23d1';

export function smartIgnoreScreenshotDto(overrides: Partial<ScreenshotDto> = {}): ScreenshotDto {
  return {
    captured_image_id: '2a23aea5-299a-42a2-b96d-360b9b64730f',
    screenshot_name: 'swatches.png',
    browser_name: 'default',
    viewport: '1200x800',
    os: 'default',
    mismatch_percentage: 30.09,
    status: 'Changes found',
    captured_image: `${CDN}/${BUILD_PREFIX}/base-screenshots/swatches_png-default-1200x800.png`,
    captured_diff: `${CDN}/${BUILD_PREFIX}/compared-screenshots/0e20ae12-6500-4c24-a775-813cd23dc5aa.png`,
    ...overrides,
  };
}

export function screenshot(overrides: Partial<Screenshot> = {}): Screenshot {
  return {
    id: 'ss-1',
    comparisonId: 'cmp-1',
    name: 'pricing',
    browser: 'chrome',
    viewport: '1366',
    os: 'win10',
    mismatchPercentage: 2.7,
    status: 'changes_found',
    artefacts: { current: `${BUILD_PREFIX}/base-screenshots/pricing.png`, baseline: null, diff: null, baselineDiff: null },
    document: null,
    currentUrl: `https://cdn.example.com/${BUILD_PREFIX}/base-screenshots/pricing.png`,
    revision: 'r1',
    listedAt: 0,
    ...overrides,
  };
}

export function build(overrides: Partial<Build> = {}): Build {
  return {
    id: 'b-214',
    number: 214,
    name: 'checkout-214',
    status: 'completed',
    overallStatus: 'pending-approval',
    branch: 'main',
    isBaseline: false,
    baselineBuildId: 'b-213',
    partial: false,
    commitId: 'abc123',
    createdAt: '2026-12-01T10:00:00Z',
    category: 'omni',
    comparisonStrategy: 'smart-ignore',
    networkErrors: 0,
    ...overrides,
  };
}
