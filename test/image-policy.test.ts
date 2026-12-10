import { describe, expect, it } from 'vitest';
import { shouldInlineImages } from '../src/mcp/image-policy.js';
import { successResult } from '../src/mcp/results.js';

describe('shouldInlineImages', () => {
  it('inlines for clients known to show images, and as the mode says otherwise', () => {
    for (const [mode, client, expected] of [
      ['auto', 'claude-code', true],
      ['auto', 'claude-ai', true],
      ['auto', 'cursor-vscode', false],
      ['auto', undefined, false],
      ['always', 'opencode', true],
      ['never', 'claude-code', false],
    ] as const) expect(shouldInlineImages(mode, client), `${mode} ${client}`).toBe(expected);
  });
});

describe('successResult', () => {
  const output = { summary: 'Done.', data: { crops: [{ file: '/tmp/a1-current.png' }] }, images: [{ label: 'a1 current', png: Buffer.from('png') }] };

  it('sends each crop as a labelled image block when the client shows images', () => {
    expect(successResult(output).content.map((c) => c.type)).toEqual(['text', 'text', 'image']);
  });

  it('points to the crop files instead when it does not', () => {
    const { content } = successResult(output, false);
    expect(content.map((c) => c.type)).toEqual(['text', 'text']);
    expect(content[1]).toMatchObject({ text: expect.stringContaining('1 crop image(s) were not sent') });
  });
});
