import { useEffect, useEffectEvent, useId, useRef, useSyncExternalStore, type ReactNode } from 'react';
import { own } from '@/modules/widgets/template-view';
import type { DesktopIconsHere } from './desktop-icons-here';
import { binIcon, useIconDrag } from './icon-drag';
import { combine, combineOf, opensMenu, type IconSelection } from './icon-selection';
import { iconIdOf, statusOf, type Part } from './shell-parts';

/** One icon of the desktop. A press chooses it before the button comes up, so that it can be carried away at once. */
export function DesktopIcon({
  node,
  twice,
  open,
  icons,
  selection,
  children,
}: {
  node: Part;
  twice: boolean;
  open: () => void;
  icons: DesktopIconsHere;
  selection: IconSelection;
  children: ReactNode;
}) {
  const unnamed = useId();
  const id = iconIdOf(node);
  const pick = id ?? unnamed;
  const chosen = useSyncExternalStore(selection.subscribe, () => selection.read().has(pick));
  const touched = useRef(false);
  const before = useRef<boolean | undefined>(undefined);
  const { start, dragged } = useIconDrag({
    id,
    movable: icons.movable,
    group: selection.group,
    hold: icons.scrolls,
    over: icons.hover,
    drop: icons.drop,
  });
  const opens = useEffectEvent(open);
  useEffect(() => selection.opens(pick, () => opens()), [selection, pick]);
  return (
    <button
      type="button"
      part="desktop.icon"
      className="shell-control"
      data-icon={id}
      data-pick={pick}
      data-state={chosen || (icons.hovered && id === binIcon) ? 'active' : undefined}
      aria-pressed={chosen || undefined}
      style={icons.styleOf(id)}
      {...statusOf(node.row)}
      {...own(node.classes)}
      onPointerDown={(event) => {
        touched.current = event.pointerType === 'touch';
        before.current = chosen;
        if (opensMenu(event)) {
          if (!chosen) selection.set([pick]);
          return;
        }
        const how = combineOf(event);
        if (event.button === 0 && !touched.current && !chosen) selection.set(how === 'only' && !twice ? [] : combine(selection.read(), [pick], how));
        start(event);
      }}
      onClick={(event) => {
        const was = before.current ?? chosen;
        before.current = undefined;
        if (dragged()) return;
        const how = combineOf(event);
        if (event.detail === 0 || touched.current) open();
        else if (how !== 'only') selection.set(combine(selection.read(), [pick], how === 'toggle' && !was ? 'add' : how));
        else if (twice) selection.set([pick]);
        else open();
      }}
      onDoubleClick={(event) => {
        if (twice && !touched.current && combineOf(event) === 'only') open();
      }}
    >
      {children}
    </button>
  );
}
