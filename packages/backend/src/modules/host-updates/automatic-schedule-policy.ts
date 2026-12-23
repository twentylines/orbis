import { sha256Hex } from '@/common/values';
import { createPrivateFile } from '@/common/write-private-file';
import { absent, readPrivateFile, requirePrivateDirectory } from '@/common/read-private-file';
import fs from 'node:fs/promises';
import path from 'node:path';
import { type } from 'arktype';
import {
  automaticUpdateTimeSchema,
  automaticScheduleRevisionSchema,
  type AutomaticUpdateState,
  type SystemUpdateState,
} from './automatic-updates.model';
import { syncExactDirectory } from '@/common/sync-directory';

const revision = automaticScheduleRevisionSchema;
export const automaticSchedulePolicySchema = type({
  version: '1',
  orbis: type({ revision, enabled: 'boolean', time: automaticUpdateTimeSchema }).onUndeclaredKey('reject'),
  system: type({ revision, enabled: 'boolean', time: automaticUpdateTimeSchema.or('null') }).onUndeclaredKey('reject'),
})
  .onUndeclaredKey('reject')
  .narrow((value) => !value.system.enabled || value.system.time !== null);
export type AutomaticSchedulePolicy = typeof automaticSchedulePolicySchema.infer;

async function readScheduleRecord(file: string) {
  const directory = path.dirname(file);
  if (!(await requirePrivateDirectory(directory, () => new Error('Unsafe independent schedule directory')).catch(absent))) return null;
  return readPrivateFile(file, { maximum: 4096, fail: () => new Error('Unsafe independent schedule policy') }).catch(absent);
}

export async function readAutomaticSchedulePolicy(file: string): Promise<AutomaticSchedulePolicy | null> {
  const record = await readScheduleRecord(file);
  if (!record) return null;
  const data = record.bytes.toString();
  const parsed: unknown = JSON.parse(data);
  const value = automaticSchedulePolicySchema(parsed);
  if (value instanceof type.errors || data.trim() !== JSON.stringify(value)) throw new Error('Invalid independent schedule policy');
  return value;
}

const pendingSchema = type({ version: '1', sha256: '/^[a-f0-9]{64}$/' }).onUndeclaredKey('reject');
export async function readAutomaticSchedulePending(file: string) {
  const record = await readScheduleRecord(file);
  if (!record) return null;
  const data = record.bytes.toString();
  const value = pendingSchema(JSON.parse(data));
  if (value instanceof type.errors || data.trim() !== JSON.stringify(value)) throw new Error('Invalid pending schedule save');
  return { dev: record.info.dev, ino: record.info.ino, sha256: value.sha256 };
}
async function syncScheduleDirectory(file: string) {
  await syncExactDirectory(path.dirname(file));
}
export async function beginAutomaticScheduleSave(file: string, policy: AutomaticSchedulePolicy) {
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  if (await readAutomaticSchedulePending(file)) throw new Error('An earlier schedule save requires review');
  const sha256 = sha256Hex(JSON.stringify(policy));
  await createPrivateFile(file, JSON.stringify({ version: 1, sha256 }));
  await syncScheduleDirectory(file);
  const saved = await readAutomaticSchedulePending(file);
  if (saved?.sha256 !== sha256) throw new Error('Pending schedule save changed');
  return saved;
}
export async function finishAutomaticScheduleSave(file: string, proof: { dev: bigint; ino: bigint; sha256: string }) {
  const current = await readAutomaticSchedulePending(file);
  if (!current || current.dev !== proof.dev || current.ino !== proof.ino || current.sha256 !== proof.sha256)
    throw new Error('Pending schedule save changed');
  await fs.unlink(file);
  try {
    await syncScheduleDirectory(file);
    return true;
  } catch {
    // The policy was durably committed before release; a resurrected marker only pauses recovery.
    return false;
  }
}

export function schedulePolicyFor(
  state: AutomaticUpdateState,
  system: SystemUpdateState,
  previous: AutomaticSchedulePolicy | null,
  override: { orbisTime?: string; systemTime?: string } = {},
): AutomaticSchedulePolicy {
  const policy = {
    version: 1 as const,
    orbis: {
      revision: state.revision,
      enabled: state.settings.orbis.enabled,
      time: override.orbisTime ?? previous?.orbis.time ?? state.settings.schedule.time,
    },
    system: { revision: system.revision, enabled: system.enabled, time: override.systemTime ?? previous?.system.time ?? null },
  };
  if (!automaticSchedulePolicySchema.allows(policy)) throw new Error('Invalid independent schedule policy');
  return policy;
}

export function legacyScheduleProjection(state: AutomaticUpdateState, system: SystemUpdateState) {
  const apps = structuredClone(state);
  apps.settings.orbis.enabled = false;
  return { apps, system: { ...structuredClone(system), enabled: false } };
}
