import { isRecord } from '@/common/values';
import type { AgentApi } from './agent-api';
import type { Effect } from './agent-effects';
import { ToolError } from './agent-input';
import { readBack } from './read-back';
import type { InstalledApp, Tool } from './agent-tools';
import { findApp } from './desktop-tools';

type Input = Record<string, unknown>;
type Zone = { name: string | null; offsetMinutes: number } | null | undefined;
type Schedule = { every: 'never' | 'day' | 'week'; day: number; hour: number; minute: number };
type Moment = {
  id: string;
  at: number;
  why: string;
  whole: boolean;
  addedBytes: number | null;
  apps: { urn: string; complete: boolean; bytes: number | null }[];
};
type Lane = {
  problem: string | null;
  locked: boolean;
  keySaved: boolean | null;
  place: { folder: string | null; state: 'ready' | 'away' | 'wrong' | 'full' | null; sameDisk: boolean; freeBytes: number | null };
  schedule: Schedule;
  zone: Zone;
  next: number | null;
  run: { id: string; status: string; message: string; percent: number | null; createdAt: number; addedBytes: number | null; notes?: string[] } | null;
  moments: Moment[];
  restore: {
    id: string;
    app: string | null;
    path?: string;
    moment: string;
    status: string;
    message: string;
    percent: number | null;
    canCancel: boolean;
  } | null;
};
const route = '/system-backups/history';
const weekdays = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
const day = 24 * 60 * 60_000;

const two = (value: number) => String(value).padStart(2, '0');
/** The clock of the server, because schedules count by it and people mean its days. */
export function serverTime(at: number, zone: Zone) {
  const parts = (options: Intl.DateTimeFormatOptions, shift = 0) => new Intl.DateTimeFormat('en-GB', options).formatToParts(new Date(at + shift));
  const wanted = { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' } as const;
  let found: Intl.DateTimeFormatPart[];
  try {
    found = zone?.name ? parts({ ...wanted, timeZone: zone.name }) : parts({ ...wanted, timeZone: 'UTC' }, (zone?.offsetMinutes ?? 0) * 60_000);
  } catch {
    found = parts({ ...wanted, timeZone: 'UTC' }, (zone?.offsetMinutes ?? 0) * 60_000);
  }
  const value = Object.fromEntries(found.map((one) => [one.type, one.value]));
  const date = `${value.year}-${value.month}-${value.day}`;
  const weekday = weekdays[new Date(`${date}T00:00:00Z`).getUTCDay()] ?? '';
  return { date, time: `${value.hour}:${value.minute}`, weekday };
}
const byAge = (left: Moment, right: Moment) => right.at - left.at;
const newestFirst = (moments: Moment[]) => [...moments].sort(byAge);
const words = (at: number | null, zone: Zone) => {
  if (at === null) return null;
  const { date, time, weekday } = serverTime(at, zone);
  return `${weekday.slice(0, 3)} ${date} ${time}`;
};
export const size = (bytes: number | null | undefined) => {
  if (bytes === null || bytes === undefined) return 'unknown';
  const step = bytes < 1000 ? 0 : Math.min(4, Math.floor(Math.log10(bytes) / 3));
  return `${step ? (bytes / 1000 ** step).toFixed(1).replace(/\.0$/, '') : bytes} ${['B', 'KB', 'MB', 'GB', 'TB'][step]}`;
};
const scheduleWords = ({ every, day: at, hour, minute }: Schedule) =>
  every === 'never'
    ? 'Off'
    : `${every === 'day' ? 'Every day' : `Every ${weekdays[at]?.replace(/^./, (letter) => letter.toUpperCase())}`} at ${two(hour)}:${two(minute)}`;

async function readLane(api: AgentApi): Promise<Lane> {
  const lane = await api.get(route);
  if (isRecord(lane) && lane.available === true) return lane as unknown as Lane;
  throw new ToolError(
    'Memory Lane needs a newer Orbis service on this server. Look for an update with get_updates. Until then back up one app with back_up_app.',
  );
}
/** The Host says why it refused. This adds where the assistant sees what it can do about it. */
export function withNextStep(error: unknown): never {
  if (error instanceof ToolError && !/get_memory_lane/.test(error.message))
    throw new ToolError(`${error.message} get_memory_lane shows the state and what helps.`);
  throw error;
}
const send = (api: AgentApi, action: string, body?: Input) => api.post(`${route}${action}`, {}, body).catch(withNextStep);
const appsOf = async (api: AgentApi) =>
  ((await api.get('/apps/installed')) as { installed: InstalledApp[] }).installed.map(({ info }) => ({
    id: String(info.urn),
    name: String(info.name),
  }));

/** Why no new moment can be made, and what helps. */
function trouble({ locked, problem, place }: Lane): { reason: string; do: string } | undefined {
  if (locked)
    return {
      reason: 'This server lost the recovery key of its Memory Lane.',
      do: 'Ask the person for the key with ask_person and use run_orbis_action memory_lane_unlock, or start a new one with memory_lane_new. The old moments stay on the disk.',
    };
  if (place.state === 'away')
    return {
      reason: `The disk with the folder ${place.folder ?? 'for Memory Lane'} is not connected.`,
      do: 'Ask the person to connect it, or choose another folder with run_orbis_action memory_lane_place.',
    };
  if (place.state === 'wrong')
    return {
      reason: 'The chosen folder holds another Memory Lane or cannot be used.',
      do: 'Choose another folder with run_orbis_action memory_lane_place.',
    };
  if (place.state === 'full')
    return {
      reason: 'The disk of Memory Lane is full.',
      do: 'Free space, forget old moments with run_orbis_action memory_lane_forget, or choose another disk with memory_lane_place.',
    };
  return problem ? { reason: problem, do: 'Tell the person this reason. get_server with load shows the space on the disks.' } : undefined;
}
const running = (lane: Lane) => (lane.run?.status === 'running' ? lane.run : undefined);
const restoring = (lane: Lane) => (lane.restore?.status === 'running' ? lane.restore : undefined);

const reasons: Record<string, string> = { schedule: 'by the schedule', hand: 'by hand', update: 'before an update' };
const described = (moment: Moment, zone: Zone, names: Map<string, string>) => ({
  moment: moment.id,
  made: words(moment.at, zone),
  why: reasons[moment.why] ?? moment.why,
  ...(moment.whole ? {} : { whole_server: false }),
  apps: moment.apps.map(({ urn, complete }) => `${names.get(urn) ?? urn}${complete ? '' : ' (incomplete)'}`),
});

/** Which moment somebody means: its id, or a day in the clock of the server. */
function choose(lane: Lane, when: unknown, app?: string): Moment {
  const all = lane.moments.filter(({ whole, apps }) => (app ? apps.some(({ urn }) => urn === app) : whole || apps.length)).sort(byAge);
  const wanted = String(when ?? 'latest').trim();
  const exact = all.find(({ id }) => id === wanted);
  if (exact) return exact;
  if (!all.length)
    throw new ToolError(`${app ? 'This app is in no moment' : 'There is no moment'} of Memory Lane yet. Make one with back_up_to_memory_lane.`);
  const [latest] = all;
  if (wanted === 'latest' && latest) return latest;
  const { date: today } = serverTime(Date.now(), lane.zone);
  const [, date, time] = /^(\d{4}-\d{2}-\d{2}|today|yesterday)(?:[ T](\d{2}:\d{2}))?$/.exec(wanted) ?? [];
  if (!date) throw new ToolError('Give when as latest, today, yesterday, YYYY-MM-DD, YYYY-MM-DD HH:MM or a moment id from get_memory_lane.');
  const wholeDay =
    date === 'today' ? today : date === 'yesterday' ? new Date(Date.parse(`${today}T00:00:00Z`) - day).toISOString().slice(0, 10) : date;
  const found = all.find(({ at }) => {
    const made = serverTime(at, lane.zone);
    return made.date === wholeDay && (!time || made.time <= time);
  });
  if (found) return found;
  const before = all.find(({ at }) => serverTime(at, lane.zone).date < wholeDay);
  const after = [...all].reverse().find(({ at }) => serverTime(at, lane.zone).date > wholeDay);
  const near = [
    before && `the last one before is ${words(before.at, lane.zone)}, moment ${before.id}`,
    after && `the first one after is ${words(after.at, lane.zone)}, moment ${after.id}`,
  ];
  throw new ToolError(
    `There is no moment ${app ? 'with this app ' : ''}from ${wholeDay}${time ? ` up to ${time}` : ''}: ${near.filter(Boolean).join(', and ')}. Ask which one is meant, or use one of them.`,
  );
}
const putBack = (moment: string, app?: string | null, path?: string) =>
  app
    ? { run_orbis_action: { action: 'memory_lane_restore_app', body: { moment, app, ...(path && { path }) } } }
    : { run_orbis_action: { action: 'memory_lane_restore_server', body: { moment } } };

function overview(lane: Lane, moments: Moment[], names: Map<string, string>) {
  const wrong = trouble(lane);
  const [run, restore] = [running(lane), restoring(lane)];
  const last = newestFirst(lane.moments)[0];
  return {
    server_time: words(Date.now(), lane.zone),
    ...(wrong && { problem: wrong.reason, what_helps: wrong.do }),
    schedule: scheduleWords(lane.schedule),
    next: words(lane.next, lane.zone),
    last: words(last?.at ?? null, lane.zone),
    ...(run && {
      working_on: {
        id: run.id,
        message: run.message,
        percent: run.percent,
        cancel: { run_orbis_action: { action: 'memory_lane_cancel', params: { id: run.id } } },
      },
    }),
    ...(lane.run?.status === 'failed' && { last_attempt_failed: lane.run.message }),
    ...(restore && {
      putting_back: {
        id: restore.id,
        app: restore.app ?? 'the whole server',
        message: restore.message,
        percent: restore.percent,
        ...(restore.canCancel && { cancel: { run_orbis_action: { action: 'cancel_system_restore', params: { id: restore.id } } } }),
      },
    }),
    folder: lane.place.folder ?? 'the usual place next to Orbis',
    ...(lane.place.sameDisk && { same_disk_as_the_apps: 'If this disk breaks, the moments are gone too. Suggest a folder on another disk.' }),
    free_space: size(lane.place.freeBytes),
    recovery_key:
      lane.keySaved === null
        ? 'None yet, it comes with the first moment'
        : lane.keySaved
          ? 'Written down'
          : 'Nobody has written it down. Show the page with open_page memory-lane.',
    moments_kept: lane.moments.length,
    moments: moments.map((one) => described(one, lane.zone, names)),
  };
}

/** A few words for the summary of the server. */
export function laneSummary(value: Input) {
  if (value.available !== true || !Array.isArray(value.moments)) return;
  const lane = value as unknown as Lane;
  return {
    last: words(newestFirst(lane.moments)[0]?.at ?? null, lane.zone) ?? 'none',
    next: words(lane.next, lane.zone) ?? 'none, the schedule is off',
    ...(running(lane) && { running: true }),
    ...(trouble(lane) && { problem: trouble(lane)?.reason }),
  };
}

const when = {
  type: 'string',
  maxLength: 40,
  description: 'latest, today, yesterday, YYYY-MM-DD, YYYY-MM-DD HH:MM (server time) or a moment id',
} as const;
const app = { type: 'string', maxLength: 200, description: 'App by name or id' } as const;

type Item = { name: string; app: string | null; path: string; size: number; changed: number };
type Found = {
  name: string;
  app: string | null;
  path: string;
  size: string;
  changed: string | null;
  newest: { moment: string; made: string | null };
  oldest?: string | null;
  in_moments: number;
  put_back?: unknown;
};

async function search(input: Input, api: AgentApi) {
  const [lane, installed] = await Promise.all([readLane(api), appsOf(api)]);
  const only = input.app === undefined ? undefined : inMoments(input.app, lane, installed);
  const days = Number(input.days ?? 7);
  const newest = lane.moments.filter(({ whole, apps }) => whole || apps.length).sort(byAge);
  const range = input.when === undefined ? newest.filter(({ at }) => at > Date.now() - days * day) : [choose(lane, input.when, only)];
  if (!range.length)
    throw new ToolError(
      `No moment was made in the last ${days} days. ${newest[0] ? `The latest is from ${words(newest[0].at, lane.zone)}: use when latest, or more days.` : 'Make one with back_up_to_memory_lane.'}`,
    );
  const end = Date.now() + 40_000;
  const found = new Map<string, Found>();
  const skipped: string[] = [];
  let looked = 0;
  let more = false;
  for (const moment of range) {
    if (Date.now() > end) break;
    try {
      const answer = (await api.post(`${route}/search`, {}, { moment: moment.id, name: input.name, limit: 100, ...(only && { app: only }) })) as {
        items: Item[];
        more: boolean;
      };
      looked += 1;
      more ||= answer.more;
      for (const item of answer.items) {
        if (only && item.app !== only) continue;
        const key = JSON.stringify([item.app, item.path, item.size, item.changed]);
        const known = found.get(key);
        if (known) {
          known.in_moments += 1;
          known.oldest = words(moment.at, lane.zone);
          continue;
        }
        found.set(key, {
          name: item.name,
          app: item.app,
          path: item.path,
          size: size(item.size),
          changed: words(item.changed, lane.zone),
          newest: { moment: moment.id, made: words(moment.at, lane.zone) },
          in_moments: 1,
          ...(item.app && { put_back: putBack(moment.id, item.app, item.path) }),
        });
      }
    } catch (error) {
      skipped.push(`${words(moment.at, lane.zone)}: ${error instanceof Error ? error.message : 'no answer'}`);
    }
  }
  if (!looked)
    throw new ToolError(`None of the moments could be searched. ${skipped[0] ?? ''} Try a longer part of the name, or one moment with when.`);
  const files = [...found.values()];
  return {
    searched_moments: looked,
    incomplete: more || looked !== range.length || files.length > 50,
    of: range.length,
    ...(looked + skipped.length < range.length && { not_searched: 'Time ran out before the older ones. Search them with when.' }),
    ...(skipped.length && { problems: skipped.slice(0, 3) }),
    ...(more && { more: 'A moment has more than 100 matches. Use a longer part of the name.' }),
    files: files.slice(0, 50),
    ...(files.length > 50 && { left_out: files.length - 50 }),
    ...(!files.length && {
      message:
        more || looked !== range.length
          ? 'Search was incomplete. Try a more specific name or choose one moment.'
          : `No file with "${input.name}" in its name was found there. Names inside of app data only; try a shorter part of the name or more days.`,
    }),
  };
}

/** An app may be uninstalled by now and still be in a moment. */
function inMoments(wanted: unknown, lane: Lane, installed: { id: string; name: string }[]) {
  const old = new Set(lane.moments.flatMap(({ apps }) => apps.map(({ urn }) => urn)));
  const gone = [...old].filter((urn) => !installed.some(({ id }) => id === urn)).map((id) => ({ id, name: id.split(':')[0] ?? id }));
  return findApp(wanted, [...installed, ...gone]).id;
}

async function browse(input: Input, api: AgentApi) {
  const [lane, installed] = await Promise.all([readLane(api), appsOf(api)]);
  const urn = input.app === undefined ? undefined : inMoments(input.app, lane, installed);
  const moment = choose(lane, input.when, urn);
  const names = new Map(installed.map(({ id, name }) => [id, name]));
  const base = { ...described(moment, lane.zone, names) };
  if (!urn && input.folder === undefined)
    return {
      ...base,
      new_data: size(moment.addedBytes),
      apps: moment.apps.map(({ urn, complete, bytes }) => ({
        app: urn,
        name: names.get(urn) ?? urn,
        size: size(bytes),
        ...(complete ? {} : { incomplete: true }),
        ...(names.has(urn) ? {} : { not_installed_now: true }),
      })),
      put_back_whole_server: putBack(moment.id),
      hint: 'Give app to see its files.',
    };
  const folder = String(input.folder ?? '').replace(/^\/+|\/+$/g, '');
  const { items, more } = (await send(api, '/browse', { moment: moment.id, ...(urn && { app: urn }), path: folder })) as {
    items: { name: string; kind: string; size: number; changed: number }[];
    more: boolean;
  };
  const own = moment.apps.find((one) => one.urn === urn);
  return {
    moment: moment.id,
    made: base.made,
    ...(urn && { app: urn, name: names.get(urn) ?? urn, size: size(own?.bytes), complete: own?.complete }),
    folder: folder || '/',
    items: items.slice(0, 200).map(({ name, kind, size: bytes, changed }) => ({
      name,
      kind,
      ...(kind === 'file' && { size: size(bytes) }),
      changed: words(changed, lane.zone),
    })),
    ...((more || items.length > 200) && { more: 'There is more in this folder. Find a file by name with search_memory_lane.' }),
    ...(urn && { put_back: putBack(moment.id, urn, folder.includes('/') ? folder : undefined) }),
  };
}

function nextSchedule({ schedule }: Lane, input: Input): Schedule {
  if (!Object.keys(input).length) throw new ToolError('Say what to change: every, time or weekday.');
  const [hour, minute] = input.time === undefined ? [schedule.hour, schedule.minute] : String(input.time).split(':').map(Number);
  const weekday = weekdays.indexOf(input.weekday as (typeof weekdays)[number]);
  const every = (input.every ?? (input.weekday !== undefined ? 'week' : schedule.every === 'never' ? 'day' : schedule.every)) as Schedule['every'];
  if (input.weekday !== undefined && every !== 'week') throw new ToolError('A weekday only counts with every week.');
  return { every, day: weekday < 0 ? schedule.day : weekday, hour: hour ?? 0, minute: minute ?? 0 };
}

function requireReady(lane: Lane) {
  const [run, restore, wrong] = [running(lane), restoring(lane), trouble(lane)];
  if (run) throw new ToolError(`Memory Lane is already making a moment: ${run.message} ${run.percent ?? 0}%. Follow it with get_memory_lane.`);
  if (restore)
    throw new ToolError(
      `Orbis is putting something back right now: ${restore.message} Follow it with get_memory_lane and try again when it is done.`,
    );
  if (wrong) throw new ToolError(`${wrong.reason} ${wrong.do}`);
}

const tools: Record<string, Omit<Tool, 'access'>> = {
  get_memory_lane: {
    prepares: true,
    title: 'Look at Memory Lane',
    description:
      'The backups of this server over time: schedule, next and last one, what is running, problems, folder, free space, recovery key, and the moments with their apps. Filter with app. Then browse_memory_lane or search_memory_lane look inside, and back_up_to_memory_lane, schedule_memory_lane and run_orbis_action memory_lane_restore_app change things.',
    input: { app, limit: { type: 'integer', minimum: 1, maximum: 60, description: 'How many moments, 10 if left out' } },
    run: async (input, { api }) => {
      const [lane, installed] = await Promise.all([readLane(api), appsOf(api)]);
      const urn = input.app === undefined ? undefined : inMoments(input.app, lane, installed);
      const moments = lane.moments.filter(({ apps }) => !urn || apps.some((one) => one.urn === urn)).sort(byAge);
      const names = new Map(installed.map(({ id, name }) => [id, name]));
      const shown = moments.slice(0, Number(input.limit ?? 10));
      return {
        ...overview(lane, shown, names),
        ...(urn && { with_this_app: moments.length }),
        ...(urn && shown[0] && { put_back_the_latest: putBack(shown[0].id, urn) }),
      };
    },
  },
  browse_memory_lane: {
    prepares: true,
    title: 'Look into a moment of Memory Lane',
    description:
      'What a backup holds. {when:"yesterday"} lists its apps with sizes, {when:"yesterday", app:"immich"} its files, and folder goes deeper. The answer says how to put it back.',
    input: { when, app, folder: { type: 'string', maxLength: 4096, description: 'Folder in the data of the app, such as data/config' } },
    run: (input, { api }) => browse(input, api),
  },
  search_memory_lane: {
    prepares: true,
    title: 'Find a file in Memory Lane',
    description:
      'Finds files by a part of their name in the backups of the last days. {name:"report.pdf", days:7}. Says which app, folder and moments have it, and how to put it back.',
    input: {
      name: { type: 'string', maxLength: 255, description: 'Part of the file name, no folders' },
      days: { type: 'integer', minimum: 1, maximum: 3650, description: 'How far back, 7 if left out. For last week use 14.' },
      when: { ...when, description: `Only one moment instead of days: ${when.description}` },
      app,
    },
    required: ['name'],
    run: (input, { api }) => {
      const name = String(input.name).trim();
      if (!name || name.includes('/')) throw new ToolError('Give a part of the file name, without folders.');
      return search({ ...input, name }, api);
    },
  },
  back_up_to_memory_lane: {
    title: 'Back up the server now',
    description:
      'Adds a moment of the whole server to Memory Lane: Orbis and every app. Use it for "back up now". For one app alone use back_up_app. Follow it with get_memory_lane.',
    run: async (_input, { api }) => {
      requireReady(await readLane(api));
      const lane = (await send(api, '')) as Lane;
      if (!lane.run) return { verified: false, message: 'Orbis did not say that a backup started. Look at get_memory_lane.' };
      return {
        verified: true,
        jobId: lane.run.id,
        state: lane.run.status,
        message: lane.run.message,
        follow: 'get_memory_lane shows how far it is and when it is done.',
      };
    },
  },
  schedule_memory_lane: {
    title: 'Change when the server is backed up',
    description:
      'When Memory Lane backs up the whole server by itself, in server time. Only name what changes. {every:"day", time:"02:00"}, {weekday:"sunday"} or {every:"never"}. There is no single planned backup: for tonight only, the daily one does it, or back up now.',
    input: {
      every: { type: 'string', enum: ['never', 'day', 'week'] },
      time: { type: 'string', pattern: '^([01][0-9]|2[0-3]):[0-5][0-9]$', description: 'HH:MM in server time' },
      weekday: { type: 'string', enum: weekdays, description: 'For every week' },
    },
    run: async (input, { api }) => {
      const before = await readLane(api);
      const wanted = nextSchedule(before, input);
      await send(api, '/schedule', wanted);
      let now = before;
      const checked = await readBack({ ...wanted }, before.schedule, async () => {
        now = await readLane(api);
        return now.schedule;
      });
      const wrong = trouble(now);
      const { every, day: weekday, hour, minute } = before.schedule;
      return {
        ...checked,
        current: scheduleWords(now.schedule),
        next: words(now.next, now.zone),
        ...(wrong && wanted.every !== 'never' && { but: `${wrong.reason} Until that is solved no backup is made. ${wrong.do}` }),
        ...(checked.changed && {
          undo: {
            tool: 'schedule_memory_lane',
            arguments: { every, time: `${two(hour)}:${two(minute)}`, ...(every === 'week' && { weekday: weekdays[weekday] }) },
          },
        }),
      };
    },
  },
};

export const memoryLaneEffects: Record<string, (input: Input, api: AgentApi) => Promise<Effect[] | { effects: Effect[]; downtime: boolean }>> = {
  back_up_to_memory_lane: async (_input, api) => {
    const lane = await readLane(api);
    requireReady(lane);
    const last = newestFirst(lane.moments)[0];
    const { installed } = (await api.get('/apps/installed')) as { installed: { app: { status: string } }[] };
    const downtime = installed.some(({ app }) => app?.status !== 'stopped');
    return {
      downtime,
      effects: [
        { label: 'Backs up', value: 'Orbis and every app' },
        { label: 'While it runs', value: downtime ? 'All running apps stop during the backup' : 'No apps are running' },
        { label: 'Folder', value: lane.place.folder ?? 'The usual place next to Orbis' },
        { label: 'Last backup', value: words(last?.at ?? null, lane.zone) ?? 'None' },
      ],
    };
  },
  schedule_memory_lane: async (input, api) => {
    const lane = await readLane(api);
    const [before, after] = [scheduleWords(lane.schedule), scheduleWords(nextSchedule(lane, input))];
    return [
      { label: 'Backup of the server', value: before === after ? `${after}, as now` : `${before} → ${after}` },
      { label: 'Used', value: 'In the clock of the server' },
    ];
  },
};

const laneRoute = (name: string) => name.startsWith('memory_lane_');
/** The routes answer with the whole history. This is the part that says what the action did. */
export function laneAnswer(name: string, result: unknown): unknown {
  if (!laneRoute(name) || !isRecord(result) || !Array.isArray(result.moments)) return result;
  const lane = result as unknown as Lane;
  const wrong = trouble(lane);
  const job = name.startsWith('memory_lane_restore') ? lane.restore : name === 'memory_lane_cancel' ? lane.run : undefined;
  return {
    ...(job && { jobId: job.id, state: job.status, message: job.message, percent: job.percent }),
    ...(name.startsWith('memory_lane_restore') &&
      !job && { verified: false, message: 'Orbis did not say that it started. Look at get_memory_lane.' }),
    moments_kept: lane.moments.length,
    folder: lane.place.folder ?? 'the usual place next to Orbis',
    ...(wrong && { problem: wrong.reason, what_helps: wrong.do }),
    follow: 'get_memory_lane shows the state now.',
  };
}

type Check = {
  apps?: { urn: string; at: number; bytes: number; complete: boolean; replaces: boolean }[];
  gone?: string[];
  notes?: string[];
  bytes?: number;
  version?: string;
};
/** What putting it back would do, for the person who decides. */
export async function restoreRows(
  api: AgentApi,
  check: Check,
  { app: urn, path, unsafe }: { app?: unknown; path?: unknown; unsafe: boolean },
): Promise<Effect[]> {
  const [lane, installed] = await Promise.all([readLane(api).catch(() => undefined), appsOf(api).catch(() => [])]);
  const name = (id: string) => installed.find((one) => one.id === id)?.name ?? id;
  const [first] = check.apps ?? [];
  const list = (ids: string[]) => ids.map(name).join(', ');
  return [
    ...(first?.at ? [{ label: 'From', value: words(first.at, lane?.zone) ?? '' }] : []),
    {
      label: 'Is replaced',
      value: path
        ? `${path} in ${name(String(urn))}`
        : urn
          ? `All data of ${name(String(urn))}`
          : `Settings, accounts and the data of ${list((check.apps ?? []).filter(({ replaces }) => replaces).map((one) => one.urn))}`,
    },
    ...(check.gone?.length ? [{ label: 'Is removed with its data', value: list(check.gone) }] : []),
    ...((check.apps ?? []).some(({ complete }) => !complete)
      ? [{ label: 'Incomplete in this backup', value: list((check.apps ?? []).filter(({ complete }) => !complete).map((one) => one.urn)) }]
      : []),
    { label: 'Size', value: size(check.bytes) },
    {
      label: 'Safety copy',
      value: unsafe ? 'None. What is there now is lost.' : urn ? 'What is there now is kept in a moment first' : 'Orbis keeps what it can first',
    },
    { label: 'While it runs', value: urn ? `${name(String(urn))} stops for a moment` : 'All apps stop and Orbis restarts' },
    ...(check.notes?.length ? [{ label: 'Note', value: check.notes.join(' ') }] : []),
  ];
}

export const memoryLaneTools: Record<string, Tool> = Object.fromEntries(
  Object.entries(tools).map(([name, tool]) => [name, { ...tool, access: 'full' as const }]),
);
