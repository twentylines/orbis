import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import { type RefObject, useEffect, useRef, useState } from 'react';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { nearestTop, settle, type Tile } from '../home-layout';
import type { HomeGestures, HomeModel, Target } from './home-gestures';
import type { HomeStage } from './home-stage';

type Keys = {
  enabled: boolean;
  stage: RefObject<HomeStage | undefined>;
  gestures: RefObject<HomeGestures | undefined>;
  model: HomeModel;
  bounds: () => { top: number; bottom: number };
  say: (words: string) => void;
  undo: () => void;
  remove: (target: Target) => void;
  resize: (id: string, size: WidgetSize) => void;
  sizeOf: (id: string) => WidgetSize;
  choose: (target: Target) => void;
  /** One step out of what is open. */
  leave: () => void;
};
const directions: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
const layers = '[role="dialog"], [role="alertdialog"], [role="menu"]';

/** Everything the hand can do, with keys. */
export function useHomeKeys(keys: Keys) {
  const latest = useRef(keys);
  latest.current = keys;
  const picked = useRef<{ id: string; tiles: readonly Tile[] } | null>(null);
  const [carrying, setCarrying] = useState<string>();
  const { enabled } = keys;
  useEffect(() => {
    if (!enabled) return;
    const reveal = (id: string) => {
      const { stage, bounds } = latest.current;
      const home = stage.current;
      const tile = home?.tiles.find((one) => one.id === id);
      if (!home || !tile) return;
      const at = home.zoom.target / 100;
      const top = home.grid.getBoundingClientRect().top + tile.y * at;
      const bottom = top + home.room.high(tile) * at;
      const { top: low, bottom: high } = bounds();
      const by = top < low + 16 ? top - low - 16 : bottom > high - 16 ? Math.min(bottom - high + 16, top - low - 16) : 0;
      if (by) home.scroller.scrollBy({ top: by, behavior: prefersReducedMotion() ? 'instant' : 'smooth' });
    };
    const put = (good: boolean) => {
      const held = picked.current;
      const { stage, model, say } = latest.current;
      const figure = held && stage.current?.figures.get(held.id);
      picked.current = null;
      setCarrying(undefined);
      if (!held || !figure || !stage.current) return;
      delete figure.element.dataset.lifted;
      figure.lift.target = 100;
      stage.current.slotAt(null);
      const from = model.now();
      if (good) model.commit({ ...from, tiles: [...held.tiles] }, `${model.nameOf({ id: held.id })} placed.`);
      else model.show(from);
      say(good ? `${model.nameOf({ id: held.id })} placed. ${model.placeWords(held.id)}` : 'Put back.');
    };
    const carry = (step: [number, number]) => {
      const held = picked.current;
      const { stage, model } = latest.current;
      const home = stage.current;
      if (!held || !home) return;
      const { room, columns } = home;
      const from = model.now().tiles;
      const start = from.find(({ id }) => id === held.id);
      const at = held.tiles.find(({ id }) => id === held.id);
      if (!start || !at) return;
      const w = room.span(start);
      const [across, down] = step;
      let next: Tile[] | undefined;
      if (across) {
        const x = at.x + across;
        if (x >= 0 && x <= columns - w) next = settle(room, from, start, { x, y: nearestTop(room, from, start, x, at.y, start) }, start);
      } else {
        const beside = from.filter((one) => one.x < at.x + w && at.x < one.x + room.span(one));
        const rows = [...new Set(beside.flatMap((one) => [one.y, one.y + room.high(one) + room.gap]))].sort((a, b) => (a - b) * down);
        for (const y of rows) {
          const tried = settle(room, from, start, { x: at.x, y }, start);
          const place = tried.find(({ id }) => id === held.id);
          if (place?.x !== at.x || (place.y - at.y) * down < 1) continue;
          next = tried;
          break;
        }
      }
      if (!next) return setCarrying('It cannot go further this way.');
      held.tiles = home.show(next);
      home.slotAt(held.tiles.find(({ id }) => id === held.id));
      reveal(held.id);
      setCarrying(`Column ${(held.tiles.find(({ id }) => id === held.id)?.x ?? 0) + 1}.`);
    };
    const onKey = (event: KeyboardEvent) => {
      const { stage, gestures, model, undo, remove, resize, sizeOf, choose, leave } = latest.current;
      const home = stage.current;
      const focus = event.target instanceof HTMLElement ? event.target : null;
      if (!home || event.defaultPrevented || focus?.closest(layers)) return;
      const { key } = event;
      const typing = focus?.matches('input, textarea');
      if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'z' && !event.shiftKey && !typing) {
        event.preventDefault();
        if (!picked.current) undo();
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (key === 'Escape') {
        if (
          [...document.querySelectorAll(layers)].some((layer) => layer.getClientRects().length && (layer as HTMLElement).dataset.state !== 'closed')
        )
          return;
        event.preventDefault();
        if (gestures.current?.busy) gestures.current.cancel();
        else if (picked.current) put(false);
        else leave();
        return;
      }
      const id = focus?.dataset.homeTile;
      if (!id) return;
      const step = directions[key];
      if (picked.current) {
        if (key === 'Tab') return put(true);
        if (!step && key !== 'Enter' && key !== ' ') return;
        event.preventDefault();
        return step ? carry(step) : put(true);
      }
      const size = model.sizesOf(id);
      if (key === 'Enter') choose({ id });
      else if (key === ' ') {
        const figure = home.figures.get(id);
        if (!figure) return;
        picked.current = { id, tiles: home.tiles };
        figure.element.dataset.lifted = '';
        figure.lift.target = 103.5;
        home.slotAt(
          home.tiles.find((tile) => tile.id === id),
          true,
        );
        setCarrying(`${model.nameOf({ id })} picked up.`);
      } else if (key === '+' || key === '=' || key === '-') {
        const next = size[size.indexOf(sizeOf(id)) + (key === '-' ? -1 : 1)];
        if (next) resize(id, next);
      } else if (key === 'Delete' || key === 'Backspace') remove({ id });
      else if (step) {
        const middle = (tile: string) => {
          const figure = home.figures.get(tile);
          return figure ? [figure.x.target + figure.w.target / 2, figure.y.target + figure.h.target / 2] : [0, 0];
        };
        const [x = 0, y = 0] = middle(id);
        let best: { id: string; far: number } | undefined;
        for (const other of home.figures.keys()) {
          const [ox = 0, oy = 0] = middle(other);
          const along = (ox - x) * step[0] + (oy - y) * step[1];
          const off = Math.abs((ox - x) * step[1]) + Math.abs((oy - y) * step[0]);
          if (other !== id && along > 8 && (!best || along + off * 1.6 < best.far)) best = { id: other, far: along + off * 1.6 };
        }
        if (best) {
          home.figures.get(best.id)?.element.focus({ preventScroll: true });
          reveal(best.id);
        }
      } else return;
      event.preventDefault();
    };
    // A tile that loses the focus while it is carried would hang there.
    const onBlur = (event: FocusEvent) => {
      if (picked.current && event.relatedTarget instanceof Node) put(true);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('focusout', onBlur);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('focusout', onBlur);
    };
  }, [enabled]);
  return carrying;
}
