import { useEffect, useRef, useState } from 'react';
import { useOwnTheme } from '@/modules/themes/active-look';
import { useWakeSpace } from './use-wake-space';
import './wake-button.css';

/** `ending` stands while the browser fetches the dashboard, so it costs no time. */
export type WakeState = 'asleep' | 'waking' | 'ending';

const WakeFace = () => (
  <>
    <span className="wake-button-halo" />
    <span className="wake-button-moon">
      <span className="wake-button-rim" />
      <svg className="wake-button-symbol" viewBox="0 0 48 48" aria-hidden="true" focusable="false">
        <path d="M14.77 13.18A15 15 0 1 0 33.23 13.18" />
        <path d="M24 7.5V23" />
      </svg>
    </span>
    <span className="wake-button-system">
      <span className="wake-button-path" />
      <span className="wake-button-path" />
      <span className="wake-button-star" />
    </span>
  </>
);

/**
 * The sleeping star of a suspended Orbis. It keeps its place in the page and its focus from the first press until the dashboard is back.
 * With `space` its light becomes the scene behind the words. `step` is how far waking really is: 1 asked, 2 Orbis runs.
 */
export function WakeButton({ state, onWake, space = false, step = 0 }: { state: WakeState; onWake: () => void; space?: boolean; step?: number }) {
  const button = useRef<HTMLButtonElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [keys, setKeys] = useState(false);
  const wide = !useOwnTheme() && space;
  const ready = useWakeSpace({ canvas, button, state, step, wide });
  useEffect(() => {
    const active = document.activeElement;
    if (active && !active.contains(button.current)) return;
    // Nobody pressed a key yet. The first one shows the focus, which browsers do not do for an element that has it already.
    const quietly: FocusOptions & { focusVisible: boolean } = { preventScroll: true, focusVisible: false };
    button.current?.focus(quietly);
  }, []);
  const asleep = state === 'asleep';
  return (
    <>
      {wide ? (
        <div className="wake-space" data-ready={ready || undefined} data-state={state} aria-hidden="true">
          <canvas ref={canvas} />
        </div>
      ) : null}
      <button
        ref={button}
        type="button"
        className="wake-button"
        data-state={state}
        data-space={ready || undefined}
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
    </>
  );
}
