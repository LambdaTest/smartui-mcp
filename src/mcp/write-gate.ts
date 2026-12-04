import { createHash, randomBytes } from 'node:crypto';
import { ENV_VAR, type WriteMode } from '../constants/index.js';

export type Confirmation = 'accepted' | 'declined';
// Asks the person at the client. Absent when the client cannot show a question.
export type Confirmer = (action: string) => Promise<Confirmation>;

export const CONFIRMATION_TTL_MS = 10 * 60 * 1000;

export const HOW_TO_CHANGE_WRITES =
  `The user chooses this with ${ENV_VAR.WRITES} in the env block of this server in their MCP client config: confirm ` +
  '(default) asks before every change, auto makes changes without asking, off removes the tools that change the account. ' +
  'It takes effect when the client restarts the server, and no tool call or project file can change it. ' +
  'Explain this when the user asks; edit their client config only if they ask you to.';

interface Pending {
  fingerprint: string;
  expires: number;
  plan: unknown;
}

// For clients that cannot show a question: the first call hands back an id for exactly that tool and input, and the
// change runs only on a second call carrying it. Each id works once.
export class PendingConfirmations {
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly now: () => number = Date.now) {}

  issue(tool: string, input: unknown, plan?: unknown): string {
    for (const [id, entry] of this.pending) if (entry.expires <= this.now()) this.pending.delete(id);
    const id = `confirm-${randomBytes(6).toString('hex')}`;
    this.pending.set(id, { fingerprint: fingerprint(tool, input), expires: this.now() + CONFIRMATION_TTL_MS, plan });
    return id;
  }

  // The plan that was shown when the id was issued, so the second call changes what the first one described.
  redeem(id: string, tool: string, input: unknown): { plan: unknown } | null {
    const entry = this.pending.get(id);
    if (!entry || entry.expires <= this.now() || entry.fingerprint !== fingerprint(tool, input)) return null;
    this.pending.delete(id);
    return { plan: entry.plan };
  }
}

function fingerprint(tool: string, input: unknown): string {
  return createHash('sha256').update(tool).update(canonical(input)).digest('hex');
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, v]) => `${JSON.stringify(key)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function writesGuidance(mode: WriteMode): string {
  const tools = 'approve, reject, move to baseline, add or remove a region, run an AI diff, create a project';
  if (mode === 'off') return `This server is read-only (${ENV_VAR.WRITES}=off): the tools that change the account (${tools}) are not available. ${HOW_TO_CHANGE_WRITES}`;
  if (mode === 'auto') {
    return `Changes to the account (${tools}) run as soon as they are called (${ENV_VAR.WRITES}=auto), so call them only after the user agrees. ${HOW_TO_CHANGE_WRITES}`;
  }
  return (
    `Changes to the account (${tools}) need the user's confirmation (${ENV_VAR.WRITES}=confirm). The server asks the user itself; ` +
    'when the client cannot show the question, the tool changes nothing and returns status confirmation_required with a ' +
    'confirmation_id: show the user the action, and call again with the same input and that confirmation_id only after they agree. ' +
    HOW_TO_CHANGE_WRITES
  );
}
