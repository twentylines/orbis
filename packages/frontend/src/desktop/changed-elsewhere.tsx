import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { usePageFrame } from './page-frame';

type Conflict = { newer: string; save: () => void };

/**
 * The same text can be open in two windows. Saving the second one compares what the server has now with what this
 * window loaded, and asks before it replaces the other change. A page that fills the screen saves as it always did.
 */
export function useChangedElsewhere({
  edited,
  loaded,
  read,
  take,
}: {
  /** Whether this window differs from the given version. */
  edited: (from: string) => boolean;
  loaded: string;
  read: () => Promise<string>;
  take: (newer: string) => void;
}) {
  const windowed = usePageFrame() !== null;
  const base = useRef(loaded);
  const [conflict, setConflict] = useState<Conflict | null>(null);
  const latest = useRef({ edited, take });
  latest.current = { edited, take };
  const adopt = useCallback((newer: string) => {
    base.current = newer;
    latest.current.take(newer);
  }, []);
  useEffect(() => {
    if (windowed && loaded !== base.current && !latest.current.edited(base.current)) adopt(loaded);
  }, [windowed, loaded, adopt]);
  const guard = async (save: () => void) => {
    if (!windowed) return save();
    const now = await read().catch(() => base.current);
    if (now === base.current || !latest.current.edited(now)) return save();
    setConflict({ newer: now, save });
  };
  const saved = (mine: string) => {
    base.current = mine;
  };
  const question = (
    <Dialog open={conflict !== null} onOpenChange={(open) => !open && setConflict(null)}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>Changed in another window</DialogTitle>
        </DialogHeader>
        <DialogDescription>A newer version was saved after this one was opened. Saving yours replaces it.</DialogDescription>
        <DialogFooter>
          <Button
            variant="outline"
            onClick={() => {
              if (conflict) adopt(conflict.newer);
              setConflict(null);
            }}
          >
            Use the newer version
          </Button>
          <Button
            intent="danger"
            onClick={() => {
              conflict?.save();
              setConflict(null);
            }}
          >
            Save mine
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
  return { guard, saved, question };
}
