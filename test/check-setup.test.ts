import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/errors.js';
import { nodeSupported } from '../src/tools/check-setup.js';
import { data, testContext, text } from './helpers/context.js';

describe('smartui_check_setup', () => {
  it('reports working credentials, the environment, the write mode and the server version', async () => {
    const { registry } = testContext();
    const result = await registry.call('smartui_check_setup', {});
    expect(result.isError).toBeFalsy();
    expect(data(result)).toMatchObject({ credentials: 'accepted', username: 'tester', environment: 'prod', api_host: 'api.lambdatest.com', writes: 'auto', server_version: '0.0.0-test' });
    expect(text(result)).toContain('Credentials work for tester');
    expect(JSON.stringify(result)).not.toContain('accessKey');
  });

  it('says what to fix when the credentials are missing, without calling SmartUI', async () => {
    const ctx = testContext();
    ctx.context.setup.username = null;
    let called = false;
    ctx.api.verifyAccess = async () => { called = true; };
    const result = await ctx.registry.call('smartui_check_setup', {});
    expect(data(result)).toMatchObject({ credentials: 'missing' });
    expect(data(result).fix).toContain('LT_USERNAME and LT_ACCESS_KEY');
    expect(called).toBe(false);
    ctx.context.setup.storedLoginUsable = false;
    expect(data(await ctx.registry.call('smartui_check_setup', {})).fix).toContain('used only for production');
  });

  it('says where refused credentials came from and how to fix that source', async () => {
    const ctx = testContext();
    ctx.api.verifyAccess = async () => { throw new ApiError('Unauthorized', { status: 401, path: '/p' }); };
    expect(data(await ctx.registry.call('smartui_check_setup', {}))).toMatchObject({ credentials: 'rejected', credentials_source: 'environment', fix: expect.stringContaining('take priority') });
    ctx.context.setup.credentialSource = 'stored_login';
    expect(data(await ctx.registry.call('smartui_check_setup', {})).fix).toContain('run it again');
  });

  it('tells refused credentials apart from a network failure', async () => {
    const refused = testContext();
    refused.api.verifyAccess = async () => { throw new ApiError('Unauthorized', { status: 401, path: '/p' }); };
    expect(data(await refused.registry.call('smartui_check_setup', {}))).toMatchObject({ credentials: 'rejected' });

    const busy = testContext();
    busy.api.verifyAccess = async () => { throw new ApiError('Server error', { status: 503, path: '/p' }); };
    expect(data(await busy.registry.call('smartui_check_setup', {}))).toMatchObject({ credentials: 'error' });

    const down = testContext();
    down.api.verifyAccess = async () => { throw new ApiError('SmartUI did not answer', { path: '/p' }); };
    const result = data(await down.registry.call('smartui_check_setup', {}));
    expect(result).toMatchObject({ credentials: 'unreachable' });
    expect(result.fix).toContain('api.lambdatest.com');
  });

  it('knows which Node.js releases are supported', () => {
    expect(nodeSupported('22.23.4')).toBe(true);
    expect(nodeSupported('22.23.3')).toBe(false);
    expect(nodeSupported('24.22.1')).toBe(true);
    expect(nodeSupported('v24.19.0')).toBe(false);
    expect(nodeSupported('26.12.1')).toBe(true);
    expect(nodeSupported('27.0.0')).toBe(true);
    expect(nodeSupported('20.20.2')).toBe(false);
    expect(nodeSupported('23.11.0')).toBe(false);
    expect(nodeSupported('25.9.0')).toBe(false);
  });
});
