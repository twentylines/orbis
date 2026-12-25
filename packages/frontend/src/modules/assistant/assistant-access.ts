import { queryOptions } from '@tanstack/react-query';
import type { AssistantStatus } from '@runtipi/common/schemas/assistant';
import { readJson } from '@/lib/dashboard-json';

export const assistantEvent = 'orbis-open-assistant';

/** Opens the panel. A question is only filled in, because sending it hands it to the AI company. */
export function openAssistant(question = '') {
  window.dispatchEvent(new CustomEvent(assistantEvent, { detail: { question } }));
}

export function assistantQuestion(event: Event) {
  const question: unknown = event instanceof CustomEvent ? event.detail?.question : undefined;
  return typeof question === 'string' ? question : '';
}

export const assistantKey = ['orbis-assistant'];
export const assistantEnabled = queryOptions({
  queryKey: [...assistantKey, 'enabled'],
  queryFn: ({ signal }) =>
    readJson<{ enabled: boolean }>('/api/assistant/enabled', AbortSignal.any([signal, AbortSignal.timeout(20_000)]), 'Ask Orbis could not be read.'),
  retry: false,
});
export const assistantStatus = queryOptions({
  queryKey: [...assistantKey, 'status'],
  queryFn: ({ signal }) =>
    readJson<AssistantStatus>(
      '/api/assistant',
      AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
      'The AI tools on this server could not be read. Try again.',
    ),
  retry: false,
});
