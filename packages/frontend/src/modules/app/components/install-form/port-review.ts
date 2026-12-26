import { sendJson } from '@/lib/dashboard-json';
import type { TaskRecord } from '@runtipi/common/schemas/task-history';
import type { FormValues } from './install-form';

export type PortReview = { notices?: TaskRecord['portChanges']; error?: string; port?: number; field?: string };
export async function reviewPorts(urn: string, values: Partial<FormValues>, signal?: AbortSignal): Promise<PortReview> {
  try {
    const body = {
      ...values,
      port: Number(values.port) || undefined,
      localSubdomain: values.localSubdomain || undefined,
      maxBackups: Number.isNaN(values.maxBackups) ? undefined : values.maxBackups,
    };
    const response = await sendJson(`/api/app-lifecycle/${encodeURIComponent(urn)}/ports`, { body, timeout: 1600, signal });
    if (response.ok) return await response.json();
  } catch {
    return {};
  }
  return {};
}
