import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { TranslatableError } from '@/types/error.types';
import { useDrafts } from './page-frame';

/** What the server holds, and the name it gave exactly this state. An older server gives none. */
export type Version<Value> = { value: Value; revision?: string };
type Send<Value> = (headers: { 'if-match'?: string }, value: Value) => Promise<unknown>;

const outdated = (error: unknown) => error instanceof TranslatableError && error.status === 412;

/**
 * The same thing can be open in two windows. Each save says which version it began with, and the server refuses it when
 * a newer one was saved since. A page that fills the screen saves as it always did.
 */
export function useChangedElsewhere<Value>({
  edited,
  loaded,
  same,
  read,
  take,
  failed,
}: {
  /** Whether something was typed since this value was shown. */
  edited: (since: Value) => boolean;
  loaded: Version<Value>;
  same: (left: Value, right: Value) => boolean;
  read: () => Promise<Version<Value>>;
  /** Shows the newer version instead of what was typed. */
  take: (newer: Value) => void;
  /** Nothing was saved. */
  failed: (error: unknown) => void;
}) {
  const windowed = useDrafts() !== null;
  const base = useRef(loaded);
  const [conflict, setConflict] = useState<{ newer: Version<Value>; again: () => void } | null>(null);
  const latest = useRef({ edited, same, take });
  latest.current = { edited, same, take };
  const adopt = useCallback((newer: Version<Value>) => {
    base.current = newer;
    latest.current.take(newer.value);
  }, []);
  const { value, revision } = loaded;
  // biome-ignore lint/correctness/useExhaustiveDependencies: The revision names the value, which can be a new object with the same contents.
  useEffect(() => {
    if (!windowed || (revision === base.current.revision && latest.current.same(value, base.current.value))) return;
    if (!latest.current.edited(base.current.value)) adopt({ value, revision });
    else if (latest.current.same(value, base.current.value)) base.current = { value, revision };
  }, [windowed, revision, adopt]);

  /**
   * Nothing is saved without knowing that it replaces the version this window began with. `mine` says what is saved over a
   * version, so that everything nobody can change here is taken from that version.
   */
  const save = (mine: (over: Value) => Value, send: Send<Value>) => {
    if (!windowed) return send({}, mine(value)).then(() => undefined, failed);
    const attempt = async (over: Version<Value>, checked = false): Promise<void> => {
      const { revision: from } = over;
      const next = mine(over.value);
      try {
        await send(from ? { 'if-match': from } : {}, next);
        base.current = { value: next, revision: from };
      } catch (error) {
        if (!outdated(error)) throw error;
        const newer = await read().catch(() => {
          throw new Error('Nothing was saved. The version on the server could not be read.');
        });
        // What this window saved itself a moment ago is not news.
        if (!checked && latest.current.same(newer.value, base.current.value)) return attempt(newer, true);
        setConflict({ newer, again: () => void attempt(newer, true).catch(failed) });
      }
    };
    return attempt(base.current).catch(failed);
  };
  const question = conflict ? (
    <Dialog open onOpenChange={(open) => !open && setConflict(null)}>
      <PressedDialogContent kind="question" data-destructive size="sm">
        <DialogHeader>
          <DialogTitle>Changed in another window</DialogTitle>
        </DialogHeader>
        <DialogDescription>A newer version was saved after this one was opened. Saving yours replaces it.</DialogDescription>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => {
              adopt(conflict.newer);
              setConflict(null);
            }}
          >
            Use the newer version
          </Button>
          <Button
            intent="danger"
            onClick={() => {
              setConflict(null);
              conflict.again();
            }}
          >
            Save mine
          </Button>
        </DialogFooter>
      </PressedDialogContent>
    </Dialog>
  ) : null;
  return { save, question };
}
