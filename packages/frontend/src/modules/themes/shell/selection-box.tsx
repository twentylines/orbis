import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { followDrag } from './pointer-drag';
import {
  boxBetween,
  combine,
  combineOf,
  edgesOf,
  iconPlace,
  iconsHere,
  onApple,
  opensMenu,
  titleOf,
  touches,
  type Edges,
  type IconSelection,
} from './icon-selection';
import { barePlace } from './right-click-spots';

const passing = '[part~="menu"], [part~="popover"], [part~="notification"], [role="menu"], [role="dialog"], [role="alertdialog"]';
const inWindow = '[data-window], [data-app-window]';
/** Where the keyboard goes when somebody turns to something else. What a menu needs for itself is none of it. */
const elsewhere = `${inWindow}, [data-desk-widget], [part~="taskbar"], [part~="start.menu"]`;
const isBare = (target: Element) => barePlace(target) && !target.closest('[data-desk-widget], [data-pick]');
/** A menu or a question about the chosen icons leaves them chosen. */
const isPassing = (target: Element) => Boolean(!target.closest(inWindow) && target.closest(passing));
const shifted = ({ left, top, right, bottom }: Edges, by: number): Edges => ({ left, right, top: top - by, bottom: bottom - by });

const says = (ids: readonly string[]) => {
  const [only] = ids;
  if (only === undefined) return '';
  return ids.length > 1 ? `${ids.length} icons selected` : `${titleOf(iconsHere().get(only))} selected`;
};

/** Chooses icons with a box, a click on the empty desktop and the keyboard. */
export function SelectionBox({ selection, remove }: { selection: IconSelection; remove: (ids: string[]) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const drawing = useRef<(() => void) | undefined>(undefined);
  /** Whether the last press was on the desktop. Not every browser gives a button the focus with it. */
  const pressed = useRef(false);
  const touched = useRef(false);
  const [said, say] = useState('');

  const draw = (down: globalThis.PointerEvent, place: HTMLElement) => {
    const how = combineOf(down);
    const before = how === 'only' ? new Set<string>() : selection.read();
    const scroller = place.closest<HTMLElement>('.shell-desktop');
    const scrolled = () => scroller?.scrollTop ?? 0;
    const from = { x: down.clientX, y: down.clientY };
    const first = scrolled();
    let edges: [string, Edges[]][] = [];
    drawing.current?.();
    drawing.current = followDrag(place, down, {
      begin: () => {
        edges = [...iconsHere()].map(([id, icon]) => [id, edgesOf(icon)]);
        if (box.current) box.current.hidden = false;
      },
      move: (_x, _y, { clientX, clientY }) => {
        if (!box.current) return;
        const by = scrolled() - first;
        const now = boxBetween({ x: from.x, y: from.y - by }, { x: clientX, y: clientY }, (scroller ?? place).getBoundingClientRect());
        Object.assign(box.current.style, {
          left: `${now.left}px`,
          top: `${now.top}px`,
          width: `${Math.max(1, now.right - now.left)}px`,
          height: `${Math.max(1, now.bottom - now.top)}px`,
        });
        const inside = edges.filter(([, pieces]) => pieces.some((piece) => touches(now, shifted(piece, by))));
        selection.set(
          combine(
            before,
            inside.map(([id]) => id),
            how,
          ),
        );
      },
      end: (event) => {
        drawing.current = undefined;
        if (box.current) box.current.hidden = true;
        if (event) say(says(selection.present()));
        else selection.set(before);
      },
    });
  };
  const press = useEffectEvent((down: globalThis.PointerEvent) => {
    const { target, isPrimary, button, pointerType, clientX } = down;
    const place = iconPlace();
    if (!(target instanceof Element) || !place || !isPrimary) return;
    touched.current = pointerType === 'touch';
    if (isPassing(target)) return;
    const bare = isBare(target);
    pressed.current = bare || Boolean(target.closest('[data-pick]'));
    if (!pressed.current) return selection.set([]);
    if (!bare) return;
    const scroller = place.closest('.shell-desktop');
    if (scroller && clientX >= scroller.getBoundingClientRect().left + scroller.clientWidth) return;
    if (combineOf(down) === 'only' || opensMenu(down)) selection.set([]);
    if (button === 0 && !touched.current && !opensMenu(down)) draw(down, place);
  });
  const focusDesk = useEffectEvent((event: MouseEvent) => {
    const { target } = event;
    const place = iconPlace();
    if (!(target instanceof Element) || !place || touched.current || event.button !== 0 || !isBare(target)) return;
    // Otherwise the box would mark the words it passes, and take the keyboard away from the desktop again.
    event.preventDefault();
    place.tabIndex = -1;
    place.focus({ preventScroll: true });
  });
  const leave = useEffectEvent((event: FocusEvent) => {
    const { target } = event;
    if (!(target instanceof Element) || !target.closest(elsewhere)) return;
    pressed.current = false;
    selection.set([]);
  });
  const keys = useEffectEvent((event: KeyboardEvent) => {
    const place = iconPlace();
    const { target } = event;
    if (event.defaultPrevented || event.altKey || !place || !(target instanceof HTMLElement)) return;
    if (!place.contains(target) && !(pressed.current && target === document.body)) return;
    const here = iconsHere();
    const focused = target.dataset.pick;
    const chosen = selection.present();
    const about = focused !== undefined && !chosen.includes(focused) ? [focused] : chosen;
    const command = onApple() ? event.metaKey : event.ctrlKey;
    const { key } = event;
    if (command && !event.shiftKey && key.toLowerCase() === 'a') {
      selection.set(here.keys());
    } else if (key === 'Delete' || (key === 'Backspace' && command && onApple())) {
      if (about.length) remove(about);
    } else if (event.ctrlKey || event.metaKey) {
      return;
    } else if (key === 'Enter') {
      if (!about.length || (about.length === 1 && about[0] === focused)) return;
      selection.open(about);
    } else {
      const from = here.get(focused ?? chosen[0] ?? '');
      const next = /^(?:Arrow|Home$|End$)/.test(key) ? (from ? stepFrom(from, [...here.values()], key) : here.values().next().value) : undefined;
      if (!next) return;
      next.focus({ preventScroll: !place.closest('.shell-desktop') });
      selection.set(combine(new Set(chosen), [next.dataset.pick ?? ''], event.shiftKey ? 'add' : 'only'));
    }
    event.preventDefault();
  });
  useEffect(() => {
    const listening = new AbortController();
    const { signal } = listening;
    document.addEventListener('pointerdown', press, { signal });
    document.addEventListener('mousedown', focusDesk, { signal });
    document.addEventListener('focusin', leave, { signal });
    document.addEventListener('keydown', keys, { signal });
    return () => {
      listening.abort();
      drawing.current?.();
    };
  }, []);
  // While a box moves it would speak without an end.
  useEffect(
    () =>
      selection.subscribe(() => {
        if (!box.current || box.current.hidden) say(says(selection.present()));
      }),
    [selection],
  );
  return (
    <>
      <div ref={box} part="desktop.selection" className="shell-selection" aria-hidden="true" hidden />
      <output className="visually-hidden">{said}</output>
    </>
  );
}

/** The next icon in the direction of an arrow key, by where they stand. */
function stepFrom(from: HTMLElement, all: HTMLElement[], key: string): HTMLElement | undefined {
  if (key === 'Home' || key === 'End') return all.at(key === 'Home' ? 0 : -1);
  const middle = (icon: HTMLElement) => {
    const { left, top, width, height } = icon.getBoundingClientRect();
    return [left + width / 2, top + height / 2] as const;
  };
  const [x, y] = middle(from);
  const flat = key === 'ArrowLeft' || key === 'ArrowRight';
  const sign = key === 'ArrowLeft' || key === 'ArrowUp' ? -1 : 1;
  let best: HTMLElement | undefined;
  let least = Number.POSITIVE_INFINITY;
  for (const icon of all) {
    const [left, top] = middle(icon);
    const [ahead, aside] = flat ? [(left - x) * sign, Math.abs(top - y)] : [(top - y) * sign, Math.abs(left - x)];
    if (icon === from || ahead < 4 || aside > ahead * 2) continue;
    const far = ahead + aside * 2;
    if (far < least) {
      best = icon;
      least = far;
    }
  }
  return best;
}
