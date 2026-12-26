import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConversation } from '../assistant/use-conversation';
import type { DecisionProps } from './ask-chat';
import { waitingIn } from './ask-waiting';
import { useDecisions } from './use-decisions';

/** What one conversation wants from the person, and what to do with the answer. */
export type Asking = Pick<DecisionProps, 'onDecide' | 'onClaim' | 'onAnswer'> & {
  conversation: string;
  waiting: readonly DecisionProps['part'][];
  problem?: string;
  deciding: ReadonlySet<string>;
};
type Tell = (conversation: string, asking: Asking | undefined) => void;

function Watch({ id, checked, onAsking }: { id: string; checked: number; onAsking: Tell }) {
  const conversation = useConversation(id, false);
  const decisions = useDecisions(id, conversation);
  const { data } = conversation;
  const { deciding } = decisions;
  const problem = decisions.decide.error?.message;
  const latest = useRef(decisions);
  latest.current = decisions;
  const waiting = useMemo(() => data?.messages.flatMap(waitingIn) ?? [], [data]);
  const isFollowed = conversation.running || waiting.length > 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: The server says each time anew that this conversation goes on, whatever was known of it.
  useEffect(() => {
    if (data && !isFollowed) void conversation.refetch();
  }, [checked]);
  useEffect(() => {
    onAsking(
      id,
      waiting.length
        ? {
            conversation: id,
            waiting,
            problem,
            deciding,
            onDecide: (action, confirm, always) => latest.current.decide.mutate({ action, confirm, always }),
            onClaim: (action) => latest.current.claim(action),
            onAnswer: (request, given) => latest.current.answer(request, given),
          }
        : undefined,
    );
  }, [id, waiting, problem, deciding, onAsking]);
  useEffect(() => () => onAsking(id, undefined), [id, onAsking]);
  return null;
}

/** Follows conversations nobody looks at. The watchers have to be rendered. */
export function useWatched(ids: readonly string[], checked: number) {
  const [found, setFound] = useState<Readonly<Record<string, Asking>>>({});
  const tell = useCallback<Tell>(
    (id, asking) =>
      setFound((now) => {
        if (now[id] === asking) return now;
        const { [id]: _before, ...others } = now;
        return asking ? { ...others, [id]: asking } : others;
      }),
    [],
  );
  return {
    watchers: ids.map((id) => <Watch key={id} id={id} checked={checked} onAsking={tell} />),
    asking: ids.flatMap((id) => found[id] ?? []),
  };
}
