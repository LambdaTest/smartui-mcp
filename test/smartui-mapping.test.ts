import { describe, expect, it } from 'vitest';
import { artefactKeyFromUrl, buildLocation, comparisonIdFromKey, diffBoxesKey } from '../src/domain/artefact-path.js';
import { toBuild, toProject, toScreenshot, toStatus } from '../src/smartui/mappers.js';
import { BUILD_PREFIX, smartIgnoreScreenshotDto } from './helpers/fixtures.js';

describe('artefact paths', () => {
  it('takes the key from org- on and drops the query string', () => {
    expect(artefactKeyFromUrl(`https://cdn.example.com/${BUILD_PREFIX}/base-screenshots/a.png?X-Amz-Signature=secret`)).toBe(
      `${BUILD_PREFIX}/base-screenshots/a.png`,
    );
    expect(artefactKeyFromUrl('https://cdn.example.com/no-org/a.png')).toBeNull();
    expect(artefactKeyFromUrl('not a url')).toBeNull();
    expect(artefactKeyFromUrl(null)).toBeNull();
  });

  it('builds the diff boxes key next to the build', () => {
    const location = buildLocation(`${BUILD_PREFIX}/base-screenshots/a.png`);
    expect(location).not.toBeNull();
    expect(diffBoxesKey(location!, 'ss-9')).toBe(`${BUILD_PREFIX}/diffs/ss-9.json`);
    expect(buildLocation('project/build')).toBeNull();
  });

  it('reads the comparison id from a compared-screenshots key', () => {
    expect(comparisonIdFromKey(`${BUILD_PREFIX}/compared-screenshots/abc-1.png`)).toBe('abc-1');
    expect(comparisonIdFromKey(null)).toBeNull();
  });
});

describe('toScreenshot', () => {
  it('finds the comparison id of a Smart Ignore screenshot from captured_diff', () => {
    const screenshot = toScreenshot(smartIgnoreScreenshotDto());
    expect(screenshot.comparisonId).toBe('0e20ae12-6500-4c24-a775-813cd23dc5aa');
    expect(screenshot.artefacts.diff).toBe(`${BUILD_PREFIX}/compared-screenshots/0e20ae12-6500-4c24-a775-813cd23dc5aa.png`);
    expect(screenshot.status).toBe('changes_found');
  });

  it('prefers an explicit compared_image_id', () => {
    expect(toScreenshot(smartIgnoreScreenshotDto({ compared_image_id: 'explicit' })).comparisonId).toBe('explicit');
  });

  it('leaves the comparison id empty for new screenshots', () => {
    const screenshot = toScreenshot(smartIgnoreScreenshotDto({ captured_diff: null, status: 'new-screenshot' }));
    expect(screenshot.comparisonId).toBeNull();
    expect(screenshot.status).toBe('new');
  });
});

describe('toStatus', () => {
  it.each([
    ['Approved', 'approved'],
    ['rejected', 'rejected'],
    ['Changes found', 'changes_found'],
    ['Under Screening', 'under_review'],
    ['new-screenshot', 'new'],
    ['something else', 'other'],
    [null, 'other'],
  ] as const)('%s -> %s', (raw, expected) => {
    expect(toStatus(raw)).toBe(expected);
  });
});

describe('toProject', () => {
  it('never carries the project token', () => {
    const project = toProject({ projectId: 'p1', name: 'Checkout', projectToken: 'secret-token' } as never);
    expect(JSON.stringify(project)).not.toContain('secret-token');
  });
});

describe('toBuild', () => {
  it("treats Go's zero time as no date", () => {
    expect(toBuild({ buildId: 'b1', createTimestamp: '0001-01-01T00:00:00Z' }).createdAt).toBeNull();
    expect(toBuild({ buildId: 'b1', createTimestamp: '2026-11-25T11:08:31Z' }).createdAt).toBe('2026-11-25T11:08:31Z');
  });
});
