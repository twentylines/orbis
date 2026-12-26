import type { AssistantAction, AssistantLook, AssistantMessage, AssistantPart } from '@runtipi/common/schemas/assistant';

export type Seen = AssistantLook | AssistantAction;
export type NameOf = (app: string) => string | undefined;

export const phaseWords = (phase: string) => {
  const plain = phase.replaceAll('_', ' ');
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};
export const endings: Record<Exclude<AssistantAction['state'], 'waiting' | 'running'>, string> = {
  done: 'Done',
  failed: 'This did not work',
  declined: 'Declined. Nothing was changed.',
  expired: 'Too old to allow. Ask for it again.',
  unsure: 'Orbis cannot tell how this ended. Check it before you try again.',
};
export const wentWrong = (state: AssistantAction['state']) => state === 'failed' || state === 'unsure' || state === 'expired';

/** One word for screen readers and counts. */
export const outcomes: Record<AssistantAction['state'], string> = {
  waiting: 'waiting',
  running: 'running',
  done: 'done',
  failed: 'failed',
  declined: 'declined',
  expired: 'expired',
  unsure: 'not sure',
};

const aimOf = ({ server, approval, code, title }: AssistantAction) =>
  JSON.stringify([server?.id, approval?.tool, approval?.target.id, code ?? [title, approval?.changes.map(({ label }) => label)]]);

/** The assistant did the same thing again, and then it worked. */
export const wasRepeated = (one: Seen, parts: readonly AssistantPart[]) =>
  one.type === 'action' &&
  wentWrong(one.state) &&
  parts.slice(parts.indexOf(one) + 1).some((next) => next.type === 'action' && next.state === 'done' && aimOf(next) === aimOf(one));

export const toolOf = (one: Seen) => (one.type === 'action' ? one.approval?.tool : one.tool) ?? '';
export type Kind = 'read' | 'web' | 'command' | 'request' | 'file' | 'change';
const kinds: [RegExp, Kind][] = [
  [/^run_(on|in)_/, 'command'],
  [/^web_/, 'web'],
  [/^app_request$/, 'request'],
  [/^(read|list|write)_app_files?$/, 'file'],
];
export const kindOf = (one: Seen): Kind => kinds.find(([about]) => about.test(toolOf(one)))?.[1] ?? (one.type === 'action' ? 'change' : 'read');

const nouns: Record<Kind, string> = {
  read: 'things looked at',
  web: 'web searches',
  command: 'commands',
  request: 'requests',
  file: 'files',
  change: 'changes',
};

/** Says in plain words what one step was for. A command brings its reason along. */
export function wordsOf(one: Seen | NonNullable<AssistantMessage['now']>, nameOf?: NameOf) {
  const { title, subject } = one;
  const place = 'server' in one && one.server ? ` on ${one.server.name}` : '';
  const why = 'details' in one ? one.details?.find(({ label }) => label === 'Why')?.value.trim() : undefined;
  if (why) return `${why.replace(/\.$/, '')}${place}`;
  const about = subject && ((subject.app && nameOf?.(subject.app)) ?? subject.name);
  if (!about || 'state' in one) return `${title}${place}`;
  return `${/log/i.test(title) ? `${about} log` : `${about}: ${title.charAt(0).toLowerCase()}${title.slice(1)}`}${place}`;
}

/** How many steps went wrong, in words for the end of a line. */
const wrongOf = (steps: readonly Seen[]) => {
  const wrong = steps.flatMap((one) => (one.type === 'action' && wentWrong(one.state) ? [outcomes[one.state]] : []));
  return [...new Set(wrong)].map((word) => `${wrong.filter((one) => one === word).length} ${word}`);
};
export const stepsLine = (steps: readonly Seen[]) => [`${steps.length} steps`, ...wrongOf(steps)].join(', ');

/** One line for steps of the same kind. */
export function lineOf(kind: Kind, steps: readonly Seen[], nameOf?: NameOf) {
  const names = [...new Set(steps.map((one) => wordsOf(one, nameOf)))];
  const wrong = wrongOf(steps);
  if (steps.length === 1) return names[0] ?? '';
  if (kind === 'read' && names.length < 3 && !wrong.length) return names.join(', ');
  return [`${steps.length} ${nouns[kind]}`, ...wrong].join(', ');
}

export const tookWords = (took: number | undefined) => {
  if (took === undefined) return '';
  const seconds = took / 1000;
  if (seconds < 0.1) return '0.1 s';
  if (seconds < 10) return `${seconds.toFixed(1)} s`;
  return seconds < 60 ? `${Math.round(seconds)} s` : `${Math.floor(seconds / 60)} min ${Math.round(seconds % 60)} s`;
};

/** What came out of a step, without the wrapping of its tool. */
export function resultOf(one: Seen) {
  if (one.type === 'tool') return one.read ?? '';
  const { result = '' } = one;
  try {
    const value = JSON.parse(result) as Record<string, unknown> | null;
    if (typeof value?.exit !== 'number' || typeof value.output !== 'string') return result;
    const { exit, output, hint, backup, cut } = value;
    return [
      typeof hint === 'string' && hint,
      typeof backup === 'string' && backup && `Saved copy at ${backup}`,
      cut && !output.includes('[Middle of output omitted]') && 'Some output was omitted.',
      output || 'No output',
      exit < 0 ? 'Exit status unknown' : exit > 0 && `Exit status ${exit}`,
    ]
      .filter(Boolean)
      .join('\n');
  } catch {
    return result;
  }
}

const emoji = String.raw`(?:(?:\p{Emoji_Presentation}|\p{Extended_Pictographic}\uFE0F)[\p{Emoji_Modifier}\uFE0F\u200D]*)+`;
const emojis = new RegExp(String.raw`(^|\n)${emoji}[ \t]*|[ \t]?${emoji}`, 'gu');
/** An answer without the little pictures some AI tools like to add. Code stays as it is. */
export const withoutEmoji = (text: string) =>
  text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, index) => (index % 2 ? part : part.replace(emojis, '$1')))
    .join('');
