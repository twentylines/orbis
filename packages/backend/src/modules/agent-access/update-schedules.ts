import type { AutomaticUpdateSettings } from '../host-updates/automatic-updates.model';
import type { AgentApi } from './agent-api';
import { ToolError } from './agent-input';
import { readBack } from './read-back';

type Input = Record<string, unknown>;
type Schedule = { revision: number; available: boolean; reason?: string };
type Core = Schedule & { settings: AutomaticUpdateSettings; orbisSchedule?: { time: string } };
type System = Schedule & { settings: { enabled: boolean; schedule?: { time: string } }; unsupported?: string };
const corePath = '/host-updates/automatic';
const systemPath = '/host-updates/automatic/system';
export async function schedules(input: Input, api: AgentApi) {
  const read = async () => {
    const [core, system] = await Promise.all([
      ['orbis', 'orbis_mode', 'orbis_time', 'apps', 'time'].some((key) => input[key] !== undefined)
        ? (api.get(corePath) as Promise<Core>)
        : undefined,
      input.system !== undefined || input.system_time !== undefined ? (api.get(systemPath) as Promise<System>) : undefined,
    ]);
    const state = {
      orbis: core?.settings.orbis.enabled,
      orbis_mode: core?.settings.orbis.mode,
      orbis_time: core?.orbisSchedule?.time,
      apps: core?.settings.apps?.enabled ?? false,
      time: core?.settings.schedule.time,
      system: system?.settings.enabled,
      system_time: system?.settings.schedule?.time,
    };
    return { core, system, state };
  };
  const { core, system, state } = await read();
  if (!core && !system) throw new ToolError('Choose at least one update setting.');
  for (const current of [core, system])
    if (current?.available === false) throw new ToolError(current.reason ?? 'These update settings are unavailable.');
  if (input.orbis_time !== undefined && !core?.orbisSchedule) throw new ToolError('Update Orbis to configure separate schedules.');
  if (input.system === true) {
    if (system?.unsupported) throw new ToolError(system.unsupported);
    if (!input.system_time && !state.system_time) throw new ToolError('Set system_time when enabling automatic system updates for the first time.');
  }
  return {
    state,
    save: async () => {
      const result: Input = {};
      if (core)
        result.automatic = await api.put(corePath, undefined, {
          orbis: { enabled: input.orbis ?? state.orbis, mode: input.orbis_mode ?? state.orbis_mode },
          ...(input.apps !== undefined && { apps: { enabled: input.apps } }),
          schedule: { ...core.settings.schedule, time: input.time ?? state.time },
          ...(input.orbis_time !== undefined && { orbisSchedule: { time: input.orbis_time } }),
          expectedRevision: core.revision,
        });
      if (system)
        try {
          result.automaticSystem = await api.put(systemPath, undefined, {
            enabled: input.system ?? state.system,
            ...(input.system_time !== undefined && { schedule: { time: input.system_time } }),
            expectedRevision: system.revision,
          });
        } catch (error) {
          if (!core) throw error;
          return {
            ...(await readBack(input, state, async () => (await read()).state)),
            verified: false,
            message: 'Orbis saved the first schedule but could not confirm the system package schedule. Check both before retrying.',
          };
        }
      return { ...result, ...(await readBack(input, state, async () => (await read()).state)) };
    },
  };
}

export async function updateRule(api: AgentApi, urn: unknown, rule: Input) {
  const path = '/host-updates/automatic/apps/:urn';
  const read = () => api.get(path, { urn }) as Promise<Input>;
  const before = await read();
  if (!before || (before.available === false && rule.mode !== 'disabled'))
    throw new ToolError('Choose an installed app with available automatic updates.');
  await api.put(path, { urn }, rule);
  return readBack({ rule }, before, read);
}

export async function skipVersion(api: AgentApi, urn: unknown, skip: boolean) {
  const read = async () => {
    const { app, metadata } = (await api.get('/apps/:urn', { urn })) as { app: Input | null; metadata: Input };
    if (!app) throw new ToolError('Choose an installed app.');
    return { ignoredVersion: app.ignoredVersion ?? null, latestVersion: metadata.latestVersion };
  };
  const before = await read();
  if (skip && before.latestVersion == null) throw new ToolError('Read get_app again when the store reports a version.');
  await api.patch('/apps/:urn/:change', { urn, change: skip ? 'ignore-version' : 'unignore-version' });
  return readBack({ ignoredVersion: skip ? before.latestVersion : null }, before, read);
}
