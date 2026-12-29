import { IconHistory, IconLink, IconServer2 } from '@tabler/icons-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { ServerPicture } from '@/components/server-mark/server-picture';
import { Grow } from '@/components/ui/Grow/Grow';
import { clusterRequest } from '@/desktop/cluster';
import type { Picture } from './setup-looks';
import { bouncy, setupStill } from './setup-motion';
import { type Paired, SetupPairing } from './setup-pairing';

export type Way = 'restore' | 'transfer' | 'pair';
const ways = [
  { way: 'restore', label: 'Restore a backup', Icon: IconHistory },
  { way: 'transfer', label: 'Move from another server', Icon: IconServer2 },
  { way: 'pair', label: 'Pair with another server', Icon: IconLink },
] as const;

/** Grows out of the button it belongs to. */
export function SetupMenu({
  open,
  way,
  paired,
  name,
  picture,
  password,
  onOpen,
  onWay,
  onPaired,
}: {
  open: boolean;
  way: Way | null;
  paired: Paired | null;
  name: string;
  picture: Picture;
  password: string;
  onOpen: (open: boolean) => void;
  onWay: (way: Way | null) => void;
  onPaired: (other: Paired | null) => void;
}) {
  const place = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [present, setPresent] = useState(open);
  const [removing, setRemoving] = useState('');
  if (open && !present) setPresent(true);
  useLayoutEffect(() => {
    const element = popup.current;
    if (!element || !present) return;
    if (setupStill()) {
      if (!open) setPresent(false);
      return;
    }
    const animation = open
      ? element.animate([{ scale: 0.2, opacity: 0 }, { opacity: 1, offset: 0.4 }, { scale: 1 }], { duration: 560, easing: bouncy })
      : element.animate([{ scale: 0.4, opacity: 0 }], { duration: 170, easing: 'ease-in', fill: 'forwards' });
    if (!open) animation.onfinish = () => setPresent(false);
    return () => animation.cancel();
  }, [open, present]);
  useLayoutEffect(() => {
    if (!open) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !place.current?.contains(event.target)) onOpen(false);
    };
    const pressed = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      onOpen(false);
      button.current?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', outside);
    document.addEventListener('keydown', pressed);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('keydown', pressed);
    };
  }, [open, onOpen]);

  const unpair = async () => {
    setRemoving('…');
    try {
      await clusterRequest('/membership', 'DELETE');
      setRemoving('');
      onPaired(null);
      onOpen(false);
    } catch (error) {
      setRemoving(error instanceof Error ? error.message : 'This did not work');
    }
  };
  const step = way === 'pair' && !paired ? 'pair' : paired ? 'paired' : 'menu';
  return (
    <div ref={place} className="setup-more">
      <button ref={button} type="button" className="setup-second" aria-expanded={open} aria-haspopup="dialog" onClick={() => onOpen(!open)}>
        {paired ? (
          <>
            <ServerPicture {...paired.picture} />
            <span>Paired with {paired.name}</span>
          </>
        ) : (
          'Already have a server?'
        )}
      </button>
      {present ? (
        <div ref={popup} className="setup-pop" role="dialog" aria-label="Already have a server?" inert={!open}>
          <Grow step={step}>
            {step === 'pair' ? (
              <SetupPairing name={name} picture={picture} password={password} onBack={() => onWay(null)} onPaired={onPaired} />
            ) : paired ? (
              <div className="setup-pop-step">
                <h3>Paired with {paired.name}</h3>
                <p>{removing && removing !== '…' ? removing : `${paired.name} can manage this server.`}</p>
                <div className="setup-pop-buttons">
                  <button type="button" onClick={() => onOpen(false)}>
                    Close
                  </button>
                  <button type="button" disabled={removing === '…'} onClick={() => void unpair()}>
                    Remove
                  </button>
                </div>
              </div>
            ) : (
              <div className="setup-ways">
                {ways.map(({ way, label, Icon }) => (
                  <button key={way} type="button" onClick={() => onWay(way)}>
                    <Icon size={20} stroke={1.9} aria-hidden="true" />
                    {label}
                  </button>
                ))}
              </div>
            )}
          </Grow>
        </div>
      ) : null}
    </div>
  );
}
