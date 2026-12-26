import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { HistoryMoment } from '../history/history-api';
import { LaneScene } from './lane-scene';
import type { LaneSource } from './lane-source';
import { useMemoryLane } from './use-memory-lane';

vi.mock('@/desktop/preferences', () => ({ useDesktopDisplay: () => ({ resolvedMode: 'dark' }) }));
vi.mock('@/desktop/motion-preferences', () => ({ useReducedMotion: () => true }));

const moment = (id: string, at: number): HistoryMoment => ({ id, at, why: 'schedule', whole: true, addedBytes: 1, apps: [] });
const source = (moments: HistoryMoment[]) =>
  ({
    history: { moments, restore: null, run: null },
    operator: true,
    proof: { restore: false, files: false, code: false },
    serverName: 'Atlas',
    appName: (urn: string) => urn,
    appIcon: (urn: string) => urn,
    present: [],
  }) as unknown as LaneSource;
function Lane({ given }: { given: LaneSource }) {
  return <LaneScene lane={useMemoryLane(given, { onLeave: () => undefined })} />;
}

const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
beforeEach(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  document.body.innerHTML = '<div id="here"></div>';
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  Element.prototype.animate = vi.fn(() => ({ cancel() {}, finished: new Promise(() => undefined) })) as never;
});
afterEach(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(Element.prototype, 'animate');
});

it('puts a moment that just arrived in its place behind the present before anything is painted', async () => {
  const root = createRoot(document.querySelector('#here') as Element);
  root.render(<Lane given={source([moment('a', 3000)])} />);
  await vi.waitFor(() => expect(document.querySelector('.ml-card[data-i="1"]')).not.toBeNull());
  const arrived: string[] = [];
  const watch = new MutationObserver((changes) => {
    for (const { addedNodes } of changes) for (const node of addedNodes) arrived.push((node as HTMLElement).style.transform);
  });
  watch.observe(document.querySelector('.ml-stage') as Element, { childList: true });
  root.render(<Lane given={source([moment('new', 4000), moment('a', 3000)])} />);
  await vi.waitFor(() => expect(arrived.length).toBeGreaterThan(0));
  watch.disconnect();
  expect(arrived).toEqual([expect.stringMatching(/^translate3d\(0px, 0px, -\d/)]);
  root.unmount();
});
