import { describe, expect, it, vi } from 'vitest';
import { basicAuthorization, HttpClient } from '../src/http/http-client.js';
import { data, testContext, text } from './helpers/context.js';

describe('input errors', () => {
  it('names every problem, required fields and unknown ones', async () => {
    const { registry } = testContext();
    const result = await registry.call('smartui_edit_region', { action: 'add', project_id: 'p', region_type: 'blur', colour: 'red' });
    expect(result.isError).toBe(true);
    const message = text(result);
    expect(message).toContain('build_id is required');
    expect(message).toContain('screenshot_id is required');
    expect(message).toContain('region_type:');
    expect(message).toMatch(/unknown field\(s\) colour; the fields are project_id, build_id, screenshot_id/);
    expect(message).toContain('Hint: Fix the fields listed and call the tool again.');
    expect(data(result).error).toMatchObject({ code: 'invalid_input', retryable: false });
  });
});

describe('upstream errors', () => {
  const clientReturning = (response: Response) =>
    new HttpClient({ baseUrl: 'https://api.example.com', authorization: () => basicAuthorization('u', 'k'), fetchImpl: vi.fn(async () => response), sleep: async () => {} });

  it("shows SmartUI's own reason from a JSON error body", async () => {
    const http = clientReturning(new Response(JSON.stringify({ error: 'tobeComparedScreenshotUrl is required' }), { status: 400 }));
    await expect(http.json('POST', '/x', { body: {} })).rejects.toThrow('POST /x failed with status 400: tobeComparedScreenshotUrl is required');
  });

  it('names an HTML gateway page instead of dumping it', async () => {
    const http = clientReturning(new Response('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>', { status: 502 }));
    await expect(http.json('POST', '/x', { body: {} })).rejects.toThrow('an HTML error page from the gateway');
  });
});
