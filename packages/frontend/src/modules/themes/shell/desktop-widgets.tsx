import type { DesktopWidget } from '@runtipi/common/schemas/desktop-widgets';
import { memo, type KeyboardEvent, type PointerEvent, useCallback, useEffect, useLayoutEffect, useRef } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { useWidgetAbout } from '@/modules/widgets/widget-data';
import { FoldContext, Widget } from '@/modules/widgets/widget-view';
import { arrangeDesk, useDeskWidgets } from './desk-widgets-here';
import { followDrag, swallowClick } from './pointer-drag';

const arrows: Partial<Record<string, [number, number]>> = { ArrowLeft: [-10, 0], ArrowRight: [10, 0], ArrowUp: [0, -10], ArrowDown: [0, 10] };

type Handling = { move: (key: string, to: { x: number; y: number }) => void; remove: (key: string) => void };
/** One widget with the frame of the theme around it. */
const Frame = memo(function Frame({
  id,
  widget,
  size,
  only,
  column,
  handling,
}: {
  id: string;
  widget: string;
  size: DesktopWidget['size'];
  only?: string | undefined;
  column: boolean;
  handling: { current: Handling };
}) {
  const { name = widget } = useWidgetAbout(widget);
  const stop = useRef<(() => void) | undefined>(undefined);
  useEffect(() => () => stop.current?.(), []);
  const start = (down: PointerEvent<HTMLElement>) => {
    if (down.button !== 0 || !down.isPrimary || (down.target as Element).closest('input, select, textarea')) return;
    const frame = down.currentTarget;
    const { offsetLeft: left, offsetTop: top, offsetWidth: width, offsetHeight: height, offsetParent: layer } = frame;
    const [most, lowest] = [(layer?.clientWidth ?? 0) - width, (layer?.clientHeight ?? 0) - height];
    const inside = (x: number, y: number) => ({ x: Math.max(0, Math.min(left + x, most)), y: Math.max(0, Math.min(top + y, lowest)) });
    stop.current?.();
    stop.current = followDrag(frame, down, {
      hold: true,
      begin: () => {
        if (!column) frame.dataset.dragging = 'true';
      },
      move: (x, y) => {
        const to = inside(x, y);
        if (!column) frame.style.translate = `${to.x - left}px ${to.y - top}px`;
      },
      end: (event) => {
        delete frame.dataset.dragging;
        frame.style.translate = '';
        if (!event) return;
        swallowClick();
        if (!column) handling.current.move(id, inside(event.clientX - down.clientX, event.clientY - down.clientY));
      },
    });
  };
  const keys = (event: KeyboardEvent<HTMLElement>) => {
    const by = arrows[event.key];
    if (event.target !== event.currentTarget || event.ctrlKey || event.metaKey || event.altKey || !(by || event.key === 'Delete')) return;
    if (by && column) return;
    event.preventDefault();
    const { offsetLeft, offsetTop } = event.currentTarget;
    if (by) handling.current.move(id, { x: offsetLeft + by[0], y: offsetTop + by[1] });
    else handling.current.remove(id);
  };
  return (
    <section
      part="desktop.widget"
      className="desktop-widget"
      data-desk-widget={id}
      data-size={size}
      aria-label={name}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: The keys for that need the focus.
      tabIndex={0}
      onPointerDown={start}
      onKeyDown={keys}
      onDragStart={(event) => event.preventDefault()}
    >
      <span part="desktop.widget.grip" aria-hidden="true" />
      <FoldContext value={`desktop:${id}:`}>
        <Widget id={widget} size={size} only={only} />
      </FoldContext>
    </section>
  );
});

function Layer({ column }: { column: boolean }) {
  const { widgets, move, remove } = useDeskWidgets();
  const layer = useRef<HTMLDivElement>(null);
  const handling = useRef<Handling>({ move, remove });
  handling.current = { move, remove };
  const newest = useRef(widgets);
  newest.current = widgets;
  const arrange = useCallback(() => arrangeDesk(newest.current), []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Every change of the list moves something.
  useLayoutEffect(arrange, [widgets]);
  const keys = widgets.map(({ key }) => key).join(' ');
  // biome-ignore lint/correctness/useExhaustiveDependencies: Another widget is another frame to watch.
  useLayoutEffect(() => {
    const desktop = layer.current;
    const icons = desktop?.closest('.theme-shell')?.querySelector('[part~="desktop.icons"]');
    if (!desktop || typeof ResizeObserver === 'undefined') return;
    const sizes = new ResizeObserver(arrange);
    for (const element of [desktop, ...desktop.children]) sizes.observe(element);
    // Both tell before the next frame is drawn, so nothing is ever seen under an icon.
    const moves = new MutationObserver(arrange);
    if (icons) moves.observe(icons, { childList: true, subtree: true, attributeFilter: ['style'] });
    return () => {
      sizes.disconnect();
      moves.disconnect();
    };
  }, [arrange, keys]);
  return (
    <div ref={layer} part="desktop.widgets" className="desktop-widgets" data-column={column || undefined}>
      {widgets.map(({ key, widget, size, only }) => (
        <Frame key={key} id={key} widget={widget} size={size} only={only} column={column} handling={handling} />
      ))}
    </div>
  );
}

/** The widgets on the desktop of a theme, under every window. In a `column` they stand below the icons and only scroll. */
export const DesktopWidgets = ({ column }: { column: boolean }) => (
  <ErrorBoundary fallback={null} onError={(error) => console.error('The widgets of the desktop broke.', error)}>
    <Layer column={column} />
  </ErrorBoundary>
);
