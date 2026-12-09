import { describe, expect, it } from 'vitest';
import { artefactKeyFromUrl, buildLocation, comparisonIdFromKey, diffBoxesKey, screenshotLocation } from '../src/domain/artefact-path.js';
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
    expect(buildLocation('project')).toBeNull();
  });

  it('accepts a PDF page key, which has no org folder, and takes the org from the diff image', () => {
    const page = '01M8XDDK5G62W9B75H12XGGWXP/79c0dda7-e7ec-4c21-b29b-5eb372ad6b58/base-screenshots/159293f2.png';
    expect(artefactKeyFromUrl(`https://cdn.example.com/${page}?sig=x`)).toBe(page);
    const location = screenshotLocation({ current: page, baseline: null, diff: `org-7/01M8XDDK5G62W9B75H12XGGWXP/79c0dda7-e7ec-4c21-b29b-5eb372ad6b58/compared-screenshots/c.png`, baselineDiff: null });
    expect(location).toEqual({ orgPrefix: 'org-7', projectId: '01M8XDDK5G62W9B75H12XGGWXP', buildId: '79c0dda7-e7ec-4c21-b29b-5eb372ad6b58' });
    expect(diffBoxesKey(location!, 'ss-9')).toBe('org-7/01M8XDDK5G62W9B75H12XGGWXP/79c0dda7-e7ec-4c21-b29b-5eb372ad6b58/diffs/ss-9.json');
    expect(diffBoxesKey({ ...location!, orgPrefix: null }, 'ss-9')).toBeNull();
  });

  it('never returns a key with dot segments', () => {
    // URL parsing resolves dot segments; ones hidden behind an encoded slash survive it and are refused.
    expect(artefactKeyFromUrl('https://cdn.example.com/zz/../org-1/p/b/a.png')).toBe('org-1/p/b/a.png');
    expect(artefactKeyFromUrl('https://cdn.example.com/org-1/p/b/..%2F..%2F..%2Forg-2/secret.png')).toBeNull();
    expect(artefactKeyFromUrl('https://cdn.example.com/a/b.png')).toBeNull();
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

  it('gives a new revision when SmartUI rewrote something stored for the screenshot, and only then', () => {
    const base = 'https://cdn.example.com/org-1/p/base/base-screenshots/Login_chrome.png';
    const row = smartIgnoreScreenshotDto({ captured_image: 'https://cdn.example.com/org-1/p/b/base-screenshots/Login_chrome.png', baseline_image: base, compared_image_id: 'cmp-1', captured_image_timestamp: '2026-12-09 08:48:27', compared_image_timestamp: '2026-12-09 08:48:27' });
    const revision = (over: Partial<typeof row>) => toScreenshot({ ...row, ...over }).revision;
    const first = revision({});
    expect(revision({ status: 'Approved', mismatch_percentage: 0 })).toBe(first);
    expect(revision({ captured_image: row.captured_image!.replace('cdn.example.com', 'cdn2.example.com') })).toBe(first);
    // Uploaded again under the same build name.
    expect(revision({ captured_image: `${row.captured_image}?x=1`, captured_image_timestamp: '2026-12-09 08:52:44' })).not.toBe(first);
    // Compared again, as after a region change.
    expect(revision({ compared_image_id: 'cmp-2', compared_image_timestamp: '2026-12-09 08:54:11' })).not.toBe(first);
    // Its baseline was replaced by another build's screenshot.
    expect(revision({ baseline_image: `${base}?buildId=b1&x=1` })).not.toBe(first);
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

describe('PDF pages', () => {
  const row = (name: string, browser: string) => smartIgnoreScreenshotDto({ screenshot_name: name, browser_name: browser });

  it('reads the document and page of an omni PDF row', () => {
    expect(toScreenshot(row('statement.pdf#2', 'statement.pdf'), 'omni').document).toEqual({ name: 'statement.pdf', page: 2 });
  });

  it('reads every row of a legacy PDF build as a page', () => {
    expect(toScreenshot(row('report v2.pdf#11', 'default'), 'pdf').document).toEqual({ name: 'report v2.pdf', page: 11 });
  });

  it('leaves a web screenshot that ends in #3 alone', () => {
    expect(toScreenshot(row('checkout#3', 'chrome'), 'omni').document).toBeNull();
    expect(toScreenshot(row('swatches.png', 'default'), 'omni').document).toBeNull();
  });
});

describe('toStatus', () => {
  it('maps every SmartUI status, and anything else to other', () => {
    for (const [raw, expected] of [
      ['Approved', 'approved'],
      ['rejected', 'rejected'],
      ['Changes found', 'changes_found'],
      ['Under Screening', 'under_review'],
      ['new-screenshot', 'new'],
      ['something else', 'other'],
      [null, 'other'],
    ] as const) expect(toStatus(raw), String(raw)).toBe(expected);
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
