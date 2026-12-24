import { isRecord } from '@/common/values';
import { ToolError } from './agent-input';

export const HIDDEN = '[hidden]';

const secretName = /pass(?:word|wd|phrase)?|secret|token|credential|private.?key|api.?key|access.?key|encryption.?key|auth.?key|vapid|seed|salt/i;
const secretLine = /^(\s*(?:-\s*)?["']?[\w.-]*(?:pass|secret|token|credential|key|seed|salt)[\w.-]*["']?\s*[:=]\s*)(?!["']?\$\{)(\S.*)$/i;

const holdsValue = (value: unknown) => value !== undefined && value !== null && value !== '' && typeof value !== 'boolean';

/** Hides the values of an app's secret settings, by the type the app declares and by name. */
export function hideSecretSettings(config: Record<string, unknown>, fields: { env_variable: string; type: string }[]) {
  const declared = new Set(fields.filter((field) => field.type === 'password' || field.type === 'random').map((field) => field.env_variable));
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => [key, holdsValue(value) && (declared.has(key) || secretName.test(key)) ? HIDDEN : value]),
  );
}

const hideCredentials = (text: string) => text.replace(/(\w+:\/\/[^\s:/@]*):[^\s@/]+@/g, `$1:${HIDDEN}@`);

export const hideSecretLines = (text: string) =>
  text
    .split('\n')
    .map((line) => hideCredentials(line.replace(secretLine, `$1${HIDDEN}`)))
    .join('\n');

/** Puts back the values that were hidden when this text was read, so an edit never overwrites a secret it could not see. */
export function restoreSecretLines(edited: string, saved: string) {
  const originals = new Map<string, Set<string>>();
  for (const line of saved.split('\n')) {
    const hidden = hideSecretLines(line);
    if (hidden !== line) originals.set(hidden.trim(), (originals.get(hidden.trim()) ?? new Set()).add(line.trim()));
  }
  return edited
    .split('\n')
    .map((line) => {
      if (!line.includes(HIDDEN)) return line;
      const found = [...(originals.get(line.trim()) ?? [])];
      if (found.length !== 1)
        throw new ToolError(`Orbis cannot tell which saved value belongs to "${line.trim()}". Give the full value of that line.`);
      return line.slice(0, line.length - line.trimStart().length) + found[0];
    })
    .join('\n');
}

/** Drops secret-looking values from any API answer. */
export function hideSecretsDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(hideSecretsDeep);
  if (typeof value === 'string') return hideCredentials(value);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, typeof child === 'string' && child && secretName.test(key) ? HIDDEN : hideSecretsDeep(child)]),
  );
}
