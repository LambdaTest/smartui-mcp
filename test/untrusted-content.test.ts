import { describe, expect, it } from 'vitest';
import { cleanString, PAGE_CONTENT_NOTICE, successResult } from '../src/mcp/results.js';
import { allTools } from '../src/tools/index.js';

describe('text that leaves in a tool result', () => {
  it('loses characters a person cannot see', () => {
    const tagged = 'Total' + String.fromCodePoint(0xe0041, 0xe0042) + ' due';
    expect(cleanString(tagged)).toBe('Total due');
    expect(cleanString('pay\u200Bnow\u202E\u0007')).toBe('paynow');
    expect(cleanString('line one\n\tline two')).toBe('line one\n\tline two');
  });

  it('is cut at a bound, saying how much was cut', () => {
    const out = cleanString('a'.repeat(2_500));
    expect(out.startsWith('a'.repeat(2_000))).toBe(true);
    expect(out).toContain('500 more characters cut');
  });

  it('is cleaned wherever it sits in the result', () => {
    const result = successResult({ summary: 'ok\u200B', data: { areas: [{ dom: { changes: [{ after: 'Approve\u200F all' }] } }] } });
    expect(JSON.stringify(result.structuredContent)).toContain('Approve all');
    expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/^ok\n/) });
  });
});

describe('results that quote the page', () => {
  const QUOTING = ['smartui_get_dom_changes', 'smartui_get_change_evidence', 'smartui_get_crops', 'smartui_get_dom', 'smartui_get_screenshot_history', 'smartui_propose_regions', 'smartui_get_review_next', 'smartui_submit_review_finding', 'smartui_finish_review', 'smartui_get_ai_diff', 'smartui_run_ai_diff'];

  it('are the tools flagged as carrying page content', () => {
    const flagged = allTools.filter((tool) => tool.pageContent).map((tool) => tool.name).sort();
    expect(flagged).toEqual([...QUOTING].sort());
  });

  it('open with the notice, and other results do not carry it', () => {
    const quoted = successResult({ summary: 's', data: { areas: [] } }, true, true);
    expect(Object.keys(quoted.structuredContent ?? {})[0]).toBe('content_notice');
    expect(quoted.structuredContent?.['content_notice']).toBe(PAGE_CONTENT_NOTICE);
    expect(successResult({ summary: 's', data: { projects: [] } }).structuredContent).toEqual({ projects: [] });
  });
});
