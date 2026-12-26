import type { AssistantConversation, AssistantLive, AssistantMessage } from '@runtipi/common/schemas/assistant';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { openDashboardEventStream } from '@/lib/dashboard-event-stream';
import { requestJson } from '@/lib/dashboard-json';
import { useRefusal } from '@/lib/use-refusal';
import { waitingIn } from '../ask/ask-waiting';
import { choiceMayDiffer } from '../themes/theme-choice';
import { assistantKey } from './assistant-access';

/** A line without a word for this long may be dead without having said so. Every new one starts with the whole answer so far. */
const quietAfter = 20_000;
const conversationKey = (id: string | null) => [...assistantKey, 'conversation', id];

export function withMessage(conversation: AssistantConversation, message: AssistantMessage): AssistantConversation {
  return { ...conversation, messages: conversation.messages.map((one) => (one.id === message.id ? message : one)) };
}

export const withLive = (
  conversation: AssistantConversation,
  { message, messages = conversation.messages, context, queued, steerable }: AssistantLive,
): AssistantConversation => ({
  ...(message ? withMessage({ ...conversation, messages }, message) : { ...conversation, messages }),
  ...(context ? { context } : {}),
  ...(queued ? { queued } : {}),
  ...(steerable === undefined ? {} : { steerable }),
});

type Delta = { id: string; index: number; offset: number; text: string };
type Live = AssistantLive & { delta?: Delta };

/** Adds the words that arrived to the text they continue. Anything that does not fit exactly is not guessed. */
export function withDelta(conversation: AssistantConversation, { id, index, offset, text }: Delta): AssistantConversation | undefined {
  const message = conversation.messages.at(-1);
  const part = message?.id === id ? message.parts[index] : undefined;
  if (!message || part?.type !== 'text' || index !== message.parts.length - 1 || part.text.length !== offset) return;
  const parts = message.parts.slice();
  parts[index] = { ...part, text: part.text + text };
  return withMessage(conversation, { ...message, parts });
}

const isTracking = (conversation: AssistantConversation | undefined) =>
  conversation?.messages.some(({ parts }) => parts.some((part) => part.type === 'action' && part.state === 'running')) ?? false;

const goesOn = (conversation: AssistantConversation) => {
  const { messages, queued } = conversation;
  const last = messages.at(-1);
  return (
    last?.state === 'running' ||
    (last?.state === 'done' && Boolean(queued?.length)) ||
    isTracking(conversation) ||
    messages.some((one) => waitingIn(one).length > 0)
  );
};

/** Follows one conversation while the panel is open. The answer itself is written on the server either way. */
export function useConversation(id: string | null, open: boolean) {
  const client = useQueryClient();
  const refused = useRefusal();
  const [attempt, setAttempt] = useState(0);
  // An answer that is still being written or waits for the person is followed even while nobody looks, and read once to know whether it is.
  const known = client.getQueryData<AssistantConversation>(conversationKey(id));
  const active = open || !known || goesOn(known);
  const query = useQuery({
    queryKey: conversationKey(id),
    queryFn: ({ signal }) =>
      requestJson(`/api/assistant/conversations/${id}`, { signal, timeout: 20_000, refused }) as Promise<AssistantConversation>,
    enabled: active && id !== null,
    retry: false,
    refetchInterval: ({ state }) =>
      isTracking(state.data) || state.data?.messages.some((one) => waitingIn(one).length > 0)
        ? // It may be answered on another device.
          3000
        : // The next question goes out by itself after an answer that ended well.
          state.data?.queued?.length && state.data.messages.at(-1)?.state === 'done'
          ? 1500
          : false,
  });
  const running = query.data?.messages.at(-1)?.state === 'running';
  const show = useCallback((next: AssistantConversation) => client.setQueryData(conversationKey(next.id), next), [client]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: A new attempt opens the stream again after it broke.
  useEffect(() => {
    if (!active || !running || !id) return;
    const queryKey = conversationKey(id);
    let timer: number | undefined;
    let quiet: number | undefined;
    const refresh = (wait: number) => {
      close();
      window.clearTimeout(quiet);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void client.invalidateQueries({ queryKey }).finally(() => setAttempt((count) => count + 1));
      }, wait);
    };
    const listen = () => {
      window.clearTimeout(quiet);
      quiet = window.setTimeout(() => refresh(0), quietAfter);
    };
    const back = () => document.visibilityState === 'visible' && refresh(0);
    const close = openDashboardEventStream(new URL(`/api/assistant/conversations/${id}/live?delta=1`, window.location.origin), {
      open: () => undefined,
      event: (event) => {
        listen();
        const live = JSON.parse(event.data) as Live;
        const { running: goes, message, messages, context, queued, steerable } = live;
        if (goes && !message && !messages && !context && !queued && steerable === undefined) return;
        if (live.delta) {
          const { delta } = live;
          const old = client.getQueryData<AssistantConversation>(queryKey);
          const next = old && withDelta(old, delta);
          if (!next) return refresh(0);
          client.setQueryData<AssistantConversation>(queryKey, withLive(next, { ...live, message: null }));
          return;
        }
        client.setQueryData<AssistantConversation>(queryKey, (old) => old && withLive(old, live));
        // The end of the answer ends this effect, so what follows it is read without its timer.
        if (live.running) return;
        window.setTimeout(() => void client.invalidateQueries({ queryKey }), 250);
        choiceMayDiffer();
      },
      error: () => refresh(2000),
    });
    listen();
    document.addEventListener('visibilitychange', back);
    window.addEventListener('online', back);
    return () => {
      document.removeEventListener('visibilitychange', back);
      window.removeEventListener('online', back);
      window.clearTimeout(quiet);
      window.clearTimeout(timer);
      close();
    };
  }, [active, running, id, client, attempt]);

  return { ...query, running: running || isTracking(query.data), show };
}
