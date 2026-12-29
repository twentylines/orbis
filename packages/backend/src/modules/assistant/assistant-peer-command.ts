import { canonicalJson, sha256Hex } from '@/common/values';
import type { AssistantAction } from '@runtipi/common/schemas/assistant';
import { ToolError } from '../agent-access/agent-input';
import type { AssistantFrom } from '@runtipi/common/schemas/cluster';

export type CommandScope = {
  from: string;
  to: string;
  pairing: string;
  actor: number;
  conversation: string;
  access: AssistantFrom;
};

export function commandDigest(scope: CommandScope, card: AssistantAction, input: Record<string, unknown>) {
  const { id, at, approval, code, details, rootCommand } = card;
  return sha256Hex(canonicalJson({ scope, id, at, approval, code, details, rootCommand, input }));
}

export const decisionDigest = (digest: string, confirmed: boolean, values: unknown) => sha256Hex(canonicalJson({ digest, confirmed, values }));

export const suggestionLife = 60 * 60_000;
export const rootOff = (name: string) =>
  `Commands as root is off on ${name}. The owner can turn it on there in Settings > Integrations > Orbis Agent.`;
export const unknownCommand = 'It is not known if it ran. Check the target server before trying again.';

export class CommandDecisions {
  private readonly pending = new Map<string, { pairing: string; digest: string; expires: number; signal: AbortSignal }>();

  async dispatch<T>(id: string, pairing: string, digest: string, expires: number, signal: AbortSignal, send: () => Promise<T>) {
    if (this.pending.has(id) || signal.aborted || Date.now() >= expires) throw new ToolError('The command approval expired or was already used.');
    this.pending.set(id, { pairing, digest, expires, signal });
    try {
      return await send();
    } finally {
      this.pending.delete(id);
    }
  }

  take(id: string, pairing: string, digest: unknown) {
    const pending = this.pending.get(id);
    if (!pending || pending.pairing !== pairing || pending.digest !== digest || pending.signal.aborted || Date.now() >= pending.expires)
      return { error: 'Ask Orbis has no matching command approval.' };
    this.pending.delete(id);
    return { approved: digest };
  }
}
