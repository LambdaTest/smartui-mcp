import { z } from 'zod/v4';
import { ApiError, AppError, ErrorCode } from '../errors.js';
import { defineTool, READ_ONLY } from '../mcp/tool.js';

// The oldest patched release of each Node.js line this package supports; odd and older lines get no security fixes.
const SUPPORTED_NODE: Record<number, [number, number, number]> = { 22: [22, 23, 4], 24: [24, 22, 1], 26: [26, 12, 1] };

export function nodeSupported(version: string): boolean {
  const [major, minor, patch] = version.replace(/^v/, '').split('.').map(Number) as [number, number, number];
  const lowest = SUPPORTED_NODE[major] ?? (major > 26 ? ([major, 0, 0] as [number, number, number]) : null);
  if (!lowest) return false;
  return minor > lowest[1] || (minor === lowest[1] && patch >= lowest[2]);
}

const WRITES: Record<string, string> = {
  confirm: 'changes to the account ask the user first',
  auto: 'changes to the account run without asking',
  off: 'the server is read-only',
};

export const checkSetup = defineTool({
  name: 'smartui_check_setup',
  title: 'Check the SmartUI MCP setup',
  description:
    'Check that this server is set up to work: whether its credentials are set, where they came from (LT_USERNAME and ' +
    'LT_ACCESS_KEY, or the login stored by smartui login) and whether SmartUI accepts them, ' +
    'which environment and API host it uses, the write mode (SMARTUI_MCP_WRITES), the Node.js version and whether it ' +
    'is supported, and the server version. Call it when another tool fails with a setup or credential error, or when ' +
    'the user asks whether SmartUI MCP is connected. Read-only.',
  input: z.object({}).strict(),
  hints: READ_ONLY,
  async run(_input, { setup, api }) {
    const host = new URL(setup.apiBaseUrl).hostname;
    let credentials: 'missing' | 'accepted' | 'rejected' | 'not_allowed' | 'unreachable' | 'error' = 'missing';
    let problem: string | null = null;
    if (setup.username) {
      try {
        await api.verifyAccess();
        credentials = 'accepted';
      } catch (error) {
        const code = error instanceof AppError ? error.code : null;
        // SmartUI answered with an error (a 5xx, a 429, an unexpected body): not a network problem, so not "unreachable".
        const answered = error instanceof ApiError && error.status !== undefined;
        credentials = code === ErrorCode.Auth || code === ErrorCode.Config ? 'rejected' : code === ErrorCode.Forbidden ? 'not_allowed' : answered ? 'error' : 'unreachable';
        problem = error instanceof AppError ? error.message : 'SmartUI did not answer.';
      }
    }
    const node = process.versions.node;
    const supported = nodeSupported(node);
    const fix =
      credentials === 'missing' ? (setup.storedLoginUsable
        ? 'Run `smartui login` in a terminal, or set LT_USERNAME and LT_ACCESS_KEY in the env block of this server in the MCP client config, then restart the client.'
        : 'Set LT_USERNAME and LT_ACCESS_KEY in the env block of this server in the MCP client config, then restart the client. The login stored by `smartui login` is used only for production at the default API address.') :
      credentials === 'rejected' ? (setup.credentialSource === 'stored_login'
        ? 'These came from the login stored by `smartui login`: run it again with a current access key (Profile > Access key in TestMu AI), then restart the client.'
        : 'These came from LT_USERNAME and LT_ACCESS_KEY, which take priority over `smartui login`: fix them in the env block of this server in the MCP client config (the access key is under Profile > Access key in TestMu AI), then restart the client.') :
      credentials === 'not_allowed' ? 'The credentials work, but this user cannot read SmartUI projects; ask an admin of the organisation.' :
      credentials === 'unreachable' ? `Check the network connection to ${host}, then try again.` :
      credentials === 'error' ? 'SmartUI answered with an error; try again in a minute.' :
      !supported ? 'Update Node.js to 22.23.4, 24.22.1 or 26.12.1 or later; older releases get no security fixes.' : null;
    const who = setup.username ? ` for ${setup.username}` : '';
    const state = { missing: 'credentials are not set', accepted: `credentials work${who}`, rejected: `SmartUI refused the credentials${who}`, not_allowed: `credentials work${who} but SmartUI projects are not allowed`, unreachable: 'SmartUI could not be reached', error: `SmartUI answered with an error${who}` }[credentials];
    return {
      summary: `${state[0]!.toUpperCase()}${state.slice(1)} (${setup.environment}, ${host}); ${WRITES[setup.writes] ?? setup.writes}; Node.js ${node} ${supported ? 'is supported' : 'is not supported'}; server ${setup.version}.${fix ? ` ${fix}` : ''}`,
      data: {
        credentials,
        ...(setup.username ? { username: setup.username } : {}),
        ...(setup.credentialSource ? { credentials_source: setup.credentialSource } : {}),
        ...(problem ? { problem } : {}),
        environment: setup.environment,
        api_host: host,
        writes: setup.writes,
        node: { version: node, supported },
        server_version: setup.version,
        ...(fix ? { fix } : {}),
      },
    };
  },
});
