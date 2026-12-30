import type { AssistantMode } from '@runtipi/common/schemas/assistant';
import { sendJson } from '@/lib/dashboard-json';

type Preparation = { program: string; model?: string; effort?: string; speed?: string; mode?: AssistantMode; conversation?: string };

const every = 8000;
const last = new Map<string, number>();

/** Lets the server start the chosen program before the question arrives. It never waits and never fails. */
export function prepareAssistant({ program, model, effort, speed, mode, conversation }: Preparation) {
  const key = JSON.stringify([program, model, effort, speed, mode]);
  const now = Date.now();
  if (now - (last.get(key) ?? Number.NEGATIVE_INFINITY) < every) return;
  last.set(key, now);
  sendJson('/api/assistant/prepare', {
    body: { program, model: model || undefined, effort: effort || undefined, speed, mode, conversation },
    keepalive: true,
  }).catch(() => undefined);
}
