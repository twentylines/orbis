import { hostCount, hostName, hostRecord } from '@/modules/system/host-readings';
import { readHostSocket } from '@/modules/system/host-socket';
import { lists, markPrefix } from '@runtipi/common/schemas/theme/registry';
import type { AssistantLimit } from '@runtipi/common/schemas/assistant';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { type Contents, NotAvailable, PlainFailure } from './shared-reading';

const tools: Record<string, { name: string; mark: string }> = {
  claude: { name: 'Claude Code', mark: 'claude' },
  codex: { name: 'Codex', mark: 'openai' },
};
/** Limits run for some hours, for a week, or both. Everything up to a day counts as the short one. */
const shortWindow = 24 * 60;

type Tool = { title: string; icon: string; days?: number[]; today: number; week: number; windows: AssistantLimit[]; note?: string };

export function readAiLimit(input: unknown): AssistantLimit {
  const { minutes, used, resetsAt, model } = hostRecord(input);
  if (typeof used !== 'number' || !Number.isFinite(used) || used < 0) throw new Error('Invalid AI limit');
  return {
    minutes: hostCount(minutes, 60 * 24 * 400),
    left: Math.max(0, 100 - used),
    resetsAt: hostCount(resetsAt),
    ...(model !== undefined && { model: hostName(model, 64) }),
  };
}

function readTool(input: unknown): Tool {
  const { tool, account, today, week, days, limits, note } = hostRecord(input);
  const known = typeof tool === 'string' && Object.hasOwn(tools, tool) ? tools[tool] : undefined;
  if (!known) throw new Error('Unknown AI tool');
  const { name, mark } = known;
  const windows = Array.isArray(limits) ? limits.slice(0, 8) : [];
  return {
    title: account === undefined || account === null ? name : `${name} (${hostName(account, 64)})`,
    icon: markPrefix + mark,
    // An older host service does not count single days.
    ...(Array.isArray(days) && { days: days.slice(-7).map((day) => hostCount(day)) }),
    today: hostCount(today),
    week: hostCount(week),
    windows: windows.map(readAiLimit),
    ...(note === undefined || note === null ? {} : { note: hostName(note, 200) }),
  };
}

export function parseAiUsage(input: unknown): { counting: boolean; tools: Tool[] } {
  const value = hostRecord(input);
  if (!Array.isArray(value.tools)) throw new Error('Invalid AI usage');
  return {
    counting: value.counting === true,
    tools: value.tools.slice(0, lists['ai-tools'].limit).map(readTool),
  };
}

export function aiUsageContents({ counting, tools: found }: ReturnType<typeof parseAiUsage>, now = Date.now()): Contents {
  if (counting) throw new PlainFailure('Orbis is counting the AI usage for the first time. That can take a few minutes.');
  if (!found.length) throw new NotAvailable('Neither Claude Code nor Codex was used on this server yet.');
  // A window that has started again since it was measured says nothing about the new one.
  const open = (windows: AssistantLimit[]) => windows.filter(({ resetsAt }) => resetsAt * 1000 > now);
  const resets = ({ resetsAt }: AssistantLimit) => Math.round(resetsAt - now / 1000);
  const tightest = (windows: AssistantLimit[]) => [...windows].sort((left, right) => left.left - right.left)[0];
  const next = tightest(found.flatMap(({ windows }) => open(windows)));
  return {
    values: {
      'ai.today': found.reduce((sum, { today }) => sum + today, 0),
      'ai.week': found.reduce((sum, { week }) => sum + week, 0),
      ...(found.every(({ days }) => days?.length === 7)
        ? { 'ai.days': Array.from({ length: 7 }, (_, at) => found.reduce((sum, { days }) => sum + (days?.[at] ?? 0), 0)) }
        : {}),
      ...(next ? { 'ai.left': next.left, 'ai.resets': resets(next) } : {}),
    },
    lists: {
      'ai-tools': found.map(({ title, icon, today, week, days, windows, note }): WidgetRow => {
        const session = tightest(open(windows).filter(({ minutes }) => minutes <= shortWindow));
        const weekly = tightest(open(windows).filter(({ minutes }) => minutes > shortWindow));
        return {
          title,
          icon,
          today,
          week,
          ...(days ? { days } : {}),
          ...(session ? { sessionLeft: session.left, sessionResets: resets(session) } : {}),
          ...(weekly ? { weekLeft: weekly.left, weekResets: resets(weekly) } : {}),
          ...(note && !session && !weekly ? { note } : {}),
        };
      }),
    },
  };
}

export async function readAiUsage(socket: string | undefined): Promise<Contents> {
  const unanswered = (reason: string) =>
    new PlainFailure(`The Orbis host service could not read the AI usage${reason}. Orbis tries again by itself.`);
  const answer = await readHostSocket<ReturnType<typeof parseAiUsage> | Error>(socket, '/v1/ai-usage', parseAiUsage, (reason) => {
    if (reason === 'missing') return new NotAvailable('Connect the Orbis host service to see AI usage.');
    return reason === 'older' ? new NotAvailable('Update the Orbis host service to see AI usage.') : unanswered('');
  }).catch((error: Error) => unanswered(error.name === 'TimeoutError' ? ' in time' : ''));
  if (answer instanceof Error) throw answer;
  return aiUsageContents(answer);
}
