import type { AssistantLive, AssistantMessage } from '@runtipi/common/schemas/assistant';
import {
  type Observable,
  auditTime,
  concat,
  defer,
  distinctUntilChanged,
  endWith,
  ignoreElements,
  map,
  of,
  startWith,
  switchMap,
  takeUntil,
  tap,
  timer,
} from 'rxjs';

type Update = AssistantLive & { delta?: { id: string; index: number; offset: number; text: string } };

export function liveAnswer(
  changed: Observable<'state' | 'text'>,
  message: () => AssistantMessage,
  snapshot: () => AssistantLive,
  delta: boolean,
): Observable<{ data: Update }> {
  return defer(() => {
    let previous: { id: string; index: number; text: string } | undefined;
    const next = (): Update => {
      const state = snapshot();
      if (!delta || !state.running || !state.message) return state;
      const { id, parts } = state.message;
      const part = parts.at(-1);
      const index = parts.length - 1;
      const last = previous;
      previous = part?.type === 'text' ? { id, index, text: part.text } : undefined;
      if (!previous || !last || last.id !== id || last.index !== index || state.messages || !previous.text.startsWith(last.text)) return state;
      const offset = last.text.length;
      return { ...state, message: null, delta: { id, index, offset, text: previous.text.slice(offset) } };
    };
    return concat(
      changed.pipe(
        tap((kind) => {
          if (kind !== 'text') previous = undefined;
        }),
        startWith(undefined),
        map(() => message().now ?? message().parts.at(-1)),
        distinctUntilChanged(),
        switchMap(() => changed.pipe(auditTime(80), startWith(undefined))),
        map(next),
        switchMap((update) =>
          timer(10_000, 10_000).pipe(
            map(() => ({ running: true, message: null })),
            startWith(update),
          ),
        ),
        takeUntil(changed.pipe(ignoreElements(), endWith(undefined))),
      ),
      defer(() => of(snapshot())),
    ).pipe(map((data) => ({ data })));
  });
}
