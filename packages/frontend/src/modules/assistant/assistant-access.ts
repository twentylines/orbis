import { queryOptions } from '@tanstack/react-query';
import type { AssistantLimit, AssistantReport, AssistantStatus } from '@runtipi/common/schemas/assistant';
import { readJson } from '@/lib/dashboard-json';

export const assistantEvent = 'orbis-open-assistant';

/** A question is only filled in, because sending it hands it to the AI company. With `send` or `now` the press on the button was the consent. */
type AssistantWish = { conversation?: string; send?: boolean; now?: boolean; context?: AssistantReport };

/** Opens the panel. */
export function openAssistant(question = '', wish: AssistantWish = {}) {
  window.dispatchEvent(new CustomEvent(assistantEvent, { detail: { question, ...wish } }));
}
const wishOf = (event: Event): AssistantWish => (event instanceof CustomEvent ? (event.detail ?? {}) : {});
export const assistantConversation = (event: Event) => wishOf(event).conversation;
/** An error that goes out at once, in a conversation of its own. */
export const assistantReport = (event: Event) => {
  const { send, context } = wishOf(event);
  return send ? (context ?? { action: 'Something' }) : undefined;
};

/** Words from a search that said they go to Orbis. */
export const assistantNow = (event: Event) => wishOf(event).now === true;

export function assistantQuestion(event: Event) {
  const question: unknown = event instanceof CustomEvent ? event.detail?.question : undefined;
  return typeof question === 'string' ? question : '';
}

export const assistantKey = ['orbis-assistant'];
export const assistantStatus = queryOptions({
  queryKey: [...assistantKey, 'status'],
  queryFn: ({ signal }) =>
    readJson<AssistantStatus>(
      '/api/assistant',
      AbortSignal.any([signal, AbortSignal.timeout(90_000)]),
      'The AI tools on this server could not be read. Try again.',
    ),
  refetchInterval: (query) => (query.state.data?.programs.some((one) => one.refreshing) ? 2000 : false),
  retry: false,
});
/** Asking the AI tool takes it a few seconds, so the last answer stays while a new one is on its way. */
export const assistantLimits = (program: string) =>
  queryOptions({
    queryKey: [...assistantKey, 'limits', program],
    queryFn: ({ signal }) =>
      readJson<{ limits: AssistantLimit[] }>(
        `/api/assistant/limits/${encodeURIComponent(program)}`,
        AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
        'The limits of this AI tool could not be read.',
      ),
    staleTime: 60_000,
    gcTime: 60 * 60_000,
    retry: false,
  });
/** What the server works on for this person, also when it was asked in another tab or on another device. */
export const assistantRunning = queryOptions({
  queryKey: [...assistantKey, 'running'],
  queryFn: ({ signal }) =>
    readJson<{ conversations?: string[] }>(
      '/api/assistant/running',
      AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      'Orbis did not answer. Try again.',
    ),
  refetchInterval: 15_000,
  refetchOnWindowFocus: true,
  retry: false,
});
