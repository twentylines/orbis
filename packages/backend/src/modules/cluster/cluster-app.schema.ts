import { BadRequestException, ServiceUnavailableException } from '@nestjs/common';
import { type } from 'arktype';
import { taskPhaseSchema, type TaskRecord } from '@runtipi/common/schemas/task-history';
import type { AppUrn } from '@runtipi/common/types';
import { validateAppUrn } from '@/common/helpers/app-helpers';
import { isRecord, UUID_V4 } from '@/common/values';

/** An older Orbis answers the same to an action that it does not know. */
export const UNSUPPORTED_COMMAND = 'Unsupported cluster command.';
export const RESULT_BATCH = 50;
export const clusterAppActions = ['start', 'stop', 'restart', 'update', 'install', 'uninstall'] as const;

const urn = type('string <= 256').narrow((value) => {
  try {
    return Boolean(validateAppUrn(value));
  } catch {
    return false;
  }
});
const commandSchema = type.or(
  { '+': 'reject', action: "'start' | 'stop' | 'restart' | 'update'", urn: urn.as<AppUrn>() },
  { '+': 'reject', action: "'install'", urn: urn.as<AppUrn>(), form: 'object' },
  { '+': 'reject', action: "'uninstall'", urn: urn.as<AppUrn>(), removeBackups: 'boolean' },
);
export type ClusterAppCommand = typeof commandSchema.infer;

/** The admin server checks a command before it sends it, and the paired server before it carries it out. */
export function clusterAppCommand(value: unknown): ClusterAppCommand {
  if (!isRecord(value) || !clusterAppActions.some((action) => action === value.action)) throw new BadRequestException(UNSUPPORTED_COMMAND);
  const command = commandSchema(value);
  if (command instanceof type.errors) throw new BadRequestException('Check the app command.');
  return command;
}

const logRequest = type({ '+': 'reject', urn: urn.as<AppUrn>(), lines: '1 <= number.integer <= 1000' });
export function clusterLogRequest(value: unknown) {
  const request = logRequest(value);
  if (request instanceof type.errors) throw new BadRequestException('Check the requested log.');
  return request;
}

const log = type({ text: 'string', truncated: 'boolean' });
export function clusterAppLog(value: unknown) {
  const answer = log(value);
  if (answer instanceof type.errors) throw new ServiceUnavailableException('The paired server returned an invalid log.');
  return answer;
}

export const requestId = type(UUID_V4);
export const requestIds = requestId.array().atLeastLength(1).atMostLength(RESULT_BATCH);

/** What the paired server knows about one request. Without `known` it never began, and it never will. */
export type ClusterAppReport =
  | { id: string; known: false }
  | ({ id: string; known: true; settled: boolean; reason?: string } & Pick<TaskRecord, 'status' | 'phase'>);
const reportSchema = type({
  id: requestId,
  known: 'boolean',
  'settled?': 'boolean',
  'status?': 'string',
  'phase?': 'string',
  'reason?': 'string <= 2000',
});

/** A newer Orbis may name states and phases that this one does not know. They never count as a success. */
export function clusterAppReport(value: unknown): ClusterAppReport {
  const report = reportSchema(value);
  if (report instanceof type.errors) throw new Error('The paired server returned an invalid result.');
  const { id, known, settled = false, status: named, reason } = report;
  if (!known) return { id, known };
  const status = settled
    ? (['succeeded', 'failed', 'cancelled'] as const).find((state) => state === named)
    : (['queued', 'running', 'cancelling'] as const).find((state) => state === named);
  const phase = taskPhaseSchema(report.phase);
  return {
    id,
    known,
    settled,
    status: status ?? (settled ? 'interrupted' : 'running'),
    ...(phase instanceof type.errors ? {} : { phase }),
    ...(reason ? { reason } : {}),
  };
}

const inventorySchema = type({ 'actions?': 'string[]', installed: 'unknown[]' });
const installedApp = type({
  app: { status: 'string', version: 'number', 'ignoredVersion?': 'number | null' },
  info: { urn, name: 'string' },
  metadata: { latestVersion: 'number' },
});
export function clusterAppInventory(value: unknown) {
  const inventory = inventorySchema(value);
  if (inventory instanceof type.errors) throw new ServiceUnavailableException('The paired server returned an invalid app list.');
  return { actions: inventory.actions ?? [], installed: inventory.installed.filter((entry) => installedApp.allows(entry)) };
}
