import { isRecord } from '@/common/values';
import type { LoggerService } from '@/core/logger/logger.service';
import { ToolError } from '../agent-access/agent-input';
import { hideSecretLines } from '../agent-access/agent-secrets';

type Input = Record<string, unknown>;
export const repairFiles = ['/etc/motd', '/etc/issue', '/etc/hosts', '/etc/systemd/resolved.conf', '/etc/systemd/timesyncd.conf'] as const;
export const rootWarning = 'This can change or break anything on this server, and Orbis cannot always undo it.';
export const isFull = (mode: string) => mode === 'full' || mode === 'unattended';
export const rootMode =
  'Commands as root require Full access or Unattended in this conversation and the owner’s Commands as root switch in Settings > Integrations > Orbis Agent.';

export const privateCommandText = (text: string) =>
  hideSecretLines(text.replace(/(--(?:password|token|secret|api-key|private-key)\s+)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1[hidden]'));

export function commandPlan(input: Input) {
  for (const value of [input.command, input.reason, input.changes, input.stdin]) {
    if (typeof value !== 'string') continue;
    if (value !== privateCommandText(value) || (value === input.command && value.includes('{{secret:')))
      throw new ToolError('Keep credentials out of commands. Use private references in standard input.');
    if (
      value
        .replaceAll('\n', '')
        .replaceAll('\t', '')
        .match(/[\p{Cc}\p{Cf}\p{Cs}]/u)
    )
      throw new ToolError('Remove hidden control characters and use plain text.');
  }
  const read = input.access === 'read';
  if (input.file && input.access !== 'repair') throw new ToolError('Only repair accepts a configuration file.');
  if (!read && !input.changes) throw new ToolError('Describe exactly what this command changes.');
  return {
    targets: [],
    effects: [
      { label: 'Access', value: read ? 'Read only' : input.access === 'repair' ? 'Repair' : 'Commands as root' },
      { label: 'Why', value: String(input.reason) },
      { label: 'Changes', value: read ? 'None' : String(input.changes) },
      ...(input.file ? [{ label: 'File', value: String(input.file) }] : []),
      { label: 'Time limit', value: `${input.timeout ?? 30} seconds` },
    ],
  };
}

export async function auditCommand<T>(logger: LoggerService, user: number, client: string, input: Input, run: () => Promise<T>) {
  const record = { user, client: hideSecretLines(client), access: input.access, command: privateCommandText(String(input.command)) };
  const log = (exit: number | string) => logger.info(`Server command ${JSON.stringify({ ...record, at: new Date().toISOString(), exit })}`);
  log('started');
  try {
    const result = await run();
    log(isRecord(result) && typeof result.exit === 'number' ? result.exit : 'unknown');
    return result;
  } catch (error) {
    log('stopped or refused');
    throw error;
  }
}
