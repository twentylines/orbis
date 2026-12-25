import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { UNSAFE_LocationContext, UNSAFE_RouteContext } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import { IconArrowsMaximize, IconArrowsMinimize, IconMinus, IconX } from '@tabler/icons-react';
import type { DesktopWindowBounds } from '@runtipi/common/schemas';
import { useAppWindowGeometry } from '@/desktop/app-window-geometry';
import type { ResizeEdge } from '@/desktop/app-window-layout';
import { DraftsContext, PageFrameContext, type CategoryView, type PageFrame } from '@/desktop/page-frame';
import type { WindowArea } from '@/desktop/window-geometry';
import { WindowVisibilityContext } from '@/desktop/window-visibility';
import { pageDetails } from './page-registry';
import { stackId, type PageWindow as WindowState, type PageWorkspace } from './page-workspace';
import { WindowTitleContext } from './window-page';
import { firstWindowDepth, topWindow, useTopWindow, useWindowDepth } from '@/desktop/window-stack';

const edges: ResizeEdge[] = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'];
const noRoute = { outlet: null, matches: [], isDataRoute: false };
const step = 32;

/** New windows start a little further down and right, and begin again at the top after a few. */
export function firstBounds(area: WindowArea, order: number, narrow: boolean): DesktopWindowBounds {
  const width = Math.min(area.width, narrow ? 760 : 1180, Math.max(420, Math.round(area.width * (narrow ? 0.55 : 0.74))));
  const height = Math.min(area.height, narrow ? 640 : 820, Math.max(300, Math.round(area.height * (narrow ? 0.72 : 0.84))));
  const steps = Math.max(1, Math.min(8, Math.floor((area.height - height) / step) + 1, Math.floor((area.width - width) / step) + 1));
  const shift = (order % steps) * step;
  return { x: area.x + Math.min(area.width - width, 24 + shift), y: area.y + Math.min(area.height - height, shift), width, height };
}

export const PageWindow = memo(function PageWindow({
  window: item,
  workspace,
  area,
  categories,
}: {
  window: WindowState;
  workspace: PageWorkspace;
  area: WindowArea;
  categories: CategoryView;
}) {
  const { key: id, page, category, title, handle, minimised, unsaved } = item;
  const active = useTopWindow() === stackId(id);
  const depth = useWindowDepth(stackId(id));
  const titleId = useId();
  const frame = useRef<HTMLElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const lastFocus = useRef<HTMLElement | null>(null);
  const [wide, setWide] = useState(true);
  const [saved, setSaved] = useState(() => item.bounds ?? firstBounds(area, item.order, category !== undefined));
  useEffect(() => workspace.placed(id, saved), [workspace, id, saved]);
  const small = area.width < 760;
  const maximised = item.maximised || small;
  const geometry = useAppWindowGeometry({
    area,
    mode: maximised ? 'maximized' : 'floating',
    ratio: 0.5,
    saved,
    canSnap: false,
    moveTarget: frame,
    save: setSaved,
    place: (mode) => workspace.maximise(id, mode === 'maximized'),
    onDetachChange: () => undefined,
  });
  const { x, y, width, height } = geometry.bounds;

  useLayoutEffect(() => {
    const element = body.current;
    if (!element) return;
    const measure = () => {
      if (element.clientWidth) setWide(element.clientWidth >= 1100 && element.clientHeight >= 640);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = frame.current;
    if (!active || !element || element.contains(document.activeElement)) return;
    const target = lastFocus.current;
    (target?.isConnected && element.contains(target) ? target : element).focus({ preventScroll: true });
  }, [active]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The workspace keeps the title of a window itself.
  const drafts = useMemo(() => workspace.drafts(id, title), [workspace, id]);
  const inUse = useCallback(() => topWindow() === stackId(id), [id]);
  const pageFrame = useMemo<PageFrame>(() => ({ wide, categories, only: category, inUse }), [wide, categories, category, inUse]);
  const details = pageDetails(page);
  const label = title;

  return (
    <section
      ref={frame}
      part="window"
      className="page-window"
      aria-labelledby={titleId}
      tabIndex={-1}
      data-focus-surface="parent"
      data-page={category ? `${page}.${category}` : page}
      data-active={active}
      data-maximised={maximised || undefined}
      data-dragging={geometry.gestureKind !== null || undefined}
      hidden={minimised}
      style={{ left: x, top: y, width, height, zIndex: firstWindowDepth + Math.max(0, depth ?? 0) }}
      onPointerDownCapture={() => workspace.used(id)}
      onFocusCapture={(event) => {
        if (event.target instanceof HTMLElement && body.current?.contains(event.target)) lastFocus.current = event.target;
        workspace.used(id);
      }}
      onKeyDown={(event) => {
        if (geometry.gestureKind) geometry.keyboard(event);
      }}
    >
      <header
        role="toolbar"
        aria-label={`${label} window controls`}
        part="window.title"
        className="page-window-title"
        data-active={active}
        {...(small ? {} : geometry.move)}
        onDoubleClick={(event) => {
          if (!small && !(event.target as HTMLElement).closest('button')) workspace.maximise(id, !maximised);
        }}
      >
        <span part="window.icon" className="page-window-icon" aria-hidden="true">
          {details ? <details.Icon size={16} stroke={1.8} /> : null}
        </span>
        <h2 id={titleId}>
          {label}
          {unsaved ? <span className="visually-hidden"> (unsaved changes)</span> : null}
        </h2>
        <button
          type="button"
          part="window.button.minimise"
          data-active={active}
          aria-label={`Minimize ${label}`}
          onClick={() => workspace.minimise(id)}
        >
          <IconMinus size={16} aria-hidden="true" />
        </button>
        {small ? null : (
          <button
            type="button"
            part="window.button.maximise"
            data-active={active}
            data-maximised={maximised || undefined}
            aria-label={maximised ? `Restore the size of ${label}` : `Maximize ${label}`}
            onClick={() => workspace.maximise(id, !maximised)}
          >
            {maximised ? <IconArrowsMinimize size={16} aria-hidden="true" /> : <IconArrowsMaximize size={16} aria-hidden="true" />}
          </button>
        )}
        <button type="button" part="window.button.close" data-active={active} aria-label={`Close ${label}`} onClick={() => void workspace.close(id)}>
          <IconX size={16} aria-hidden="true" />
        </button>
      </header>
      {/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: the label is the control. */}
      <div ref={body} part="window.body" className="page-window-body" data-page-frame onClick={(event) => clickOwnField(event, event.currentTarget)}>
        <div part="page" className="desktop-main" data-page={category ? `${page}.${category}` : page}>
          <PageFrameContext.Provider value={pageFrame}>
            <DraftsContext.Provider value={drafts}>
              <WindowVisibilityContext.Provider value={!minimised}>
                <WindowTitleContext.Provider value={title}>
                  <UNSAFE_RouteContext.Provider value={noRoute}>
                    <UNSAFE_LocationContext.Provider value={null as never}>
                      <RouterProvider router={handle.router} />
                    </UNSAFE_LocationContext.Provider>
                  </UNSAFE_RouteContext.Provider>
                </WindowTitleContext.Provider>
              </WindowVisibilityContext.Provider>
            </DraftsContext.Provider>
          </PageFrameContext.Provider>
        </div>
      </div>
      {maximised
        ? null
        : edges.map((edge) => <div key={edge} className="page-window-resize" data-edge={edge} aria-hidden="true" {...geometry.resize(edge)} />)}
    </section>
  );
});

/** Two windows can hold the same form. A label means the field beside it, not the first one in the document. */
function clickOwnField(event: MouseEvent<HTMLElement>, body: HTMLElement) {
  const label = event.target instanceof Element ? event.target.closest('label') : null;
  if (!label?.htmlFor || !body.contains(label) || event.defaultPrevented) return;
  const field = body.querySelector<HTMLElement>(`#${CSS.escape(label.htmlFor)}`);
  if (!field || field === label.control || field.contains(event.target as Node)) return;
  event.preventDefault();
  field.focus();
  field.click();
}
