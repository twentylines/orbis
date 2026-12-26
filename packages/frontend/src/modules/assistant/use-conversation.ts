import type { AssistantConversation, AssistantLive, AssistantMessage } from '@runtipi/common/schemas/assistant';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { openDashboardEventStream } from '@/lib/dashboard-event-stream';
import { requestJson } from '@/lib/dashboard-json';
import { useRefusal } from '@/lib/use-refusal';
import { choiceMayDiffer } from '../themes/theme-choice';
import { assistantKey } from './assistant-access';

const conversationKey = (id: string | null) => [...assistantKey, 'conversation', id];

export function withMessage(conversation: AssistantConversation, message: AssistantMessage): AssistantConversation {
  return { ...conversation, messages: conversation.messages.map((one) => (one.id === message.id ? message : one)) };
}

export const withLive = (conversation: AssistantConversation, { message, context, queued }: AssistantLive): AssistantConversation => ({
  ...(message ? withMessage(conversation, message) : conversation),
  ...(context ? { context } : {}),
  ...(queued ? { queued } : {}),
});

/** Follows one conversation while the panel is open. The answer itself is written on the server either way. */
export function useConversation(id: string | null, open: boolean) {
  const client = useQueryClient();
  const refused = useRefusal();
  const [attempt, setAttempt] = useState(0);
  // An answer that is still being written is followed even while nobody looks.
  const active = open || client.getQueryData<AssistantConversation>(conversationKey(id))?.messages.at(-1)?.state === 'running';
  const query = useQuery({
    queryKey: conversationKey(id),
    queryFn: ({ signal }) =>
      requestJson(`/api/assistant/conversations/${id}`, { signal, timeout: 20_000, refused }) as Promise<AssistantConversation>,
    enabled: active && id !== null,
    retry: false,
    refetchInterval: ({ state }) =>
      state.data?.messages.some(({ parts }) => parts.some((part) => part.type === 'action' && part.state === 'running'))
        ? 3000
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
    const refresh = (wait: number) => {
      close();
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void client.invalidateQueries({ queryKey }).finally(() => setAttempt((count) => count + 1));
      }, wait);
    };
    const close = openDashboardEventStream(new URL(`/api/assistant/conversations/${id}/live`, window.location.origin), {
      open: () => undefined,
      event: (event) => {
        const live = JSON.parse(event.data) as AssistantLive;
        client.setQueryData<AssistantConversation>(queryKey, (old) => old && withLive(old, live));
        // The end of the answer ends this effect, so what follows it is read without its timer.
        if (live.running) return;
        window.setTimeout(() => void client.invalidateQueries({ queryKey }), 250);
        choiceMayDiffer();
      },
      error: () => refresh(2000),
    });
    return () => {
      window.clearTimeout(timer);
      close();
    };
  }, [active, running, id, client, attempt]);

  const tracking = query.data?.messages.some((m) => m.parts.some((p) => p.type === 'action' && p.state === 'running'));
  return { ...query, running: running || Boolean(tracking), show };
}
