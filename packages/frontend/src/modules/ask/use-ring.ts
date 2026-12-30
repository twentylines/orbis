import type { AssistantMessage } from '@runtipi/common/schemas/assistant';
import { useEffect, useRef, useState } from 'react';
import { pulseLasts, type RingPulse } from './ask-ring';

type Seen = {
  id: string | null;
  isActive: boolean;
  /** How each action of the latest answer stands. */
  actions: ReadonlyMap<string, string>;
};
export type RingScene = {
  id: string | null;
  isActive: boolean;
  latest: AssistantMessage | undefined;
  problem: string | undefined;
};

export const seenIn = ({ id, isActive, latest }: RingScene): Seen => ({
  id,
  isActive,
  actions: new Map(latest?.parts.flatMap((part) => (part.type === 'action' ? [[part.id, part.state] as const] : []))),
});

/** What just ended in the conversation that was already open. Opening one that is long over reports nothing. */
export function endOf(before: Seen, scene: RingScene): RingPulse['kind'] | undefined {
  const isSame = before.id === scene.id || (before.id === null && before.isActive);
  if (!isSame) return undefined;
  const actions = [...seenIn(scene).actions];
  // One that ends at once is seen for the first time when it is over.
  const ended = actions.flatMap(([id, state]) => {
    const was = before.actions.get(id) ?? (before.isActive ? 'running' : state);
    return was === 'running' || was === 'waiting' ? [state] : [];
  });
  if (ended.includes('failed')) return 'failed';
  if (scene.isActive) return undefined;
  if (before.isActive) {
    if (scene.problem || scene.latest?.state === 'failed') return 'failed';
    if (actions.at(-1)?.[1] === 'failed') return undefined;
    return scene.latest?.role === 'assistant' && scene.latest.state === 'done' ? 'done' : undefined;
  }
  return ended.includes('done') ? 'done' : undefined;
}

export function useRingPulse(scene: RingScene): RingPulse | undefined {
  const before = useRef<Seen>(undefined);
  const [pulse, setPulse] = useState<RingPulse>();
  useEffect(() => {
    const kind = before.current && endOf(before.current, scene);
    before.current = seenIn(scene);
    if (kind) setPulse((last) => ({ kind, id: (last?.id ?? 0) + 1 }));
  });
  useEffect(() => {
    if (!pulse) return;
    const over = window.setTimeout(() => setPulse(undefined), pulseLasts[pulse.kind] * 1000);
    return () => window.clearTimeout(over);
  }, [pulse]);
  return pulse;
}
