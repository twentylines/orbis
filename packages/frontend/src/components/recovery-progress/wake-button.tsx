import { useEffect, useRef, useState } from 'react';
import './wake-button.css';

/** `ending` stands while the browser fetches the dashboard, so it costs no time. */
export type WakeState = 'asleep' | 'waking' | 'ending';

const PowerSign = ({ lit = false }: { lit?: boolean }) => (
  <svg className="wake-button-symbol" data-lit={lit || undefined} viewBox="0 0 48 48" aria-hidden="true" focusable="false">
    <path d="M14.77 13.18A15 15 0 1 0 33.23 13.18M24 7.5V23" />
  </svg>
);

const WakeFace = () => (
  <>
    <span className="wake-button-halo" />
    <span className="wake-button-breath">
      <span className="wake-button-glow" />
    </span>
    <span className="wake-button-orbit" />
    <span className="wake-button-closed" />
    <span className="wake-button-spread" />
    <span className="wake-button-cap">
      <PowerSign />
      <PowerSign lit />
    </span>
  </>
);

/** The power button of a suspended Orbis. It keeps its place and its focus from the first press until the dashboard is back. */
export function WakeButton({ state, onWake }: { state: WakeState; onWake: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [keys, setKeys] = useState(false);
  useEffect(() => {
    const active = document.activeElement;
    if (active && !active.contains(button.current)) return;
    // Nobody pressed a key yet. The first one shows the focus, which browsers do not do for an element that has it already.
    const quietly: FocusOptions & { focusVisible: boolean } = { preventScroll: true, focusVisible: false };
    button.current?.focus(quietly);
  }, []);
  const asleep = state === 'asleep';
  return (
    <button
      ref={button}
      type="button"
      className="wake-button"
      data-state={state}
      aria-label={asleep ? 'Wake Orbis' : 'Waking Orbis'}
      aria-busy={!asleep || undefined}
      data-keys={keys || undefined}
      onKeyDown={() => setKeys(true)}
      onPointerDown={() => setKeys(false)}
      onClick={() => {
        if (asleep) onWake();
      }}
    >
      <WakeFace />
    </button>
  );
}
