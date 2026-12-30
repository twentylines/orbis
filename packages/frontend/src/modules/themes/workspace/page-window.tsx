import { useQueryClient } from '@tanstack/react-query';
import { memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { ErrorBoundary } from 'react-error-boundary';
import { UNSAFE_LocationContext, UNSAFE_RouteContext } from 'react-router';
import { RouterProvider } from 'react-router/dom';
import type { DesktopWindowBounds } from '@runtipi/common/schemas';
import type { WindowLook } from '@runtipi/common/schemas/theme/manifest';
import { AppLogo } from '@/components/app-logo/app-logo';
import { useAppWindowGeometry } from '@/desktop/app-window-geometry';
import type { ResizeEdge } from '@/desktop/app-window-layout';
import { DraftsContext, PageFrameContext, type CategoryView, type PageFrame } from '@/desktop/page-frame';
import type { WindowArea } from '@/desktop/window-geometry';
import { WindowVisibilityContext } from '@/desktop/window-visibility';
import { ShellActionsContext } from '@/modules/widgets/template-actions';
import { useLook } from '../active-look';
import { callFor } from './attention';
import { pageDetails } from './page-registry';
import { stackId, windowName, type PageWindow as WindowState, type PageWorkspace } from './page-workspace';
import { windowActionsOf } from './workspace-actions';
import { useWindowSteps } from './window-steps';
import { WindowTitleContext } from './window-title';
import { BodyPlace, useWindowBars, WindowButtons, WindowName, type FrameProps } from './window-parts';
import { firstWindowDepth, topWindow, useTopWindow, useWindowDepth } from '@/desktop/window-stack';

const edges: ResizeEdge[] = ['n', 'ne', 'e', 'se', 's', 'sw', 'w', 'nw'];
const noRoute = { outlet: null, matches: [], isDataRoute: false };
const step = 32;

/** New windows start a little further down and right, and begin again at the top after a few. */
export function firstBounds(
  area: WindowArea,
  order: number,
  narrow: boolean,
  wanted: Pick<WindowLook, 'width' | 'height'> = {},
): DesktopWindowBounds {
  const width = Math.min(area.width, wanted.width ?? Math.min(narrow ? 760 : 1180, Math.max(420, Math.round(area.width * (narrow ? 0.55 : 0.74)))));
  const height = Math.min(
    area.height,
    wanted.height ?? Math.min(narrow ? 640 : 820, Math.max(300, Math.round(area.height * (narrow ? 0.72 : 0.84)))),
  );
  const steps = Math.max(1, Math.min(8, Math.floor((area.height - height) / step) + 1, Math.floor((area.width - width) / step) + 1));
  const shift = (order % steps) * step;
  return { x: area.x + Math.min(area.width - width, 24 + shift), y: area.y + Math.min(area.height - height, shift), width, height };
}

const newBody = () => {
  const body = document.createElement('div');
  body.className = 'page-window-body';
  body.setAttribute('part', 'window.body');
  body.dataset.pageFrame = '';
  return body;
};

const newQuestion = () => {
  const question = document.createElement('div');
  question.className = 'page-window-question';
  return question;
};

export function PlainFrame(props: FrameProps) {
  const { item, workspace, titleId, active, small, maximised, handle, body, question } = props;
  const details = pageDetails(item.page);
  return (
    <>
      <header
        role="toolbar"
        aria-label={`${item.title} window controls`}
        part="window.title"
        className="page-window-title page-window-grip"
        data-active={active}
        {...(small ? {} : handle)}
        onDoubleClick={(event) => {
          if (!small && !props.look?.fixed && !(event.target as HTMLElement).closest('button')) workspace.maximise(item.key, !maximised);
        }}
      >
        <span part="window.icon" className="page-window-icon" aria-hidden="true">
          {props.icon ? <AppLogo urn={props.icon} size={16} alt="" /> : details ? <details.Icon size={16} stroke={1.8} /> : null}
        </span>
        <WindowName item={item} titleId={titleId} />
        <WindowButtons {...props} />
      </header>
      <BodyPlace body={question} />
      <BodyPlace body={body} />
    </>
  );
}

/** A theme that shows one page at a time has no use for the frame of a window. */
function BareFrame({ item, titleId, question, body }: FrameProps) {
  return (
    <>
      <WindowName item={item} titleId={titleId} hidden />
      <BodyPlace body={question} />
      <BodyPlace body={body} />
    </>
  );
}

export const PageWindow = memo(function PageWindow({
  window: item,
  workspace,
  area,
  categories,
  fills = false,
  front = true,
}: {
  window: WindowState;
  workspace: PageWorkspace;
  area: WindowArea;
  categories: CategoryView;
  /** It takes the whole place that the theme gives to pages. */
  fills?: boolean;
  /** Of pages that fill their place only one is seen. */
  front?: boolean;
}) {
  const { key: id, page, category, title, handle, arranged } = item;
  const minimised = item.minimised || (fills && !front);
  const look = useLook();
  const own = look?.theme?.windows?.[windowName(item)];
  const active = useTopWindow() === stackId(id);
  const depth = useWindowDepth(stackId(id));
  const titleId = useId();
  const frame = useRef<HTMLElement>(null);
  const [body] = useState(newBody);
  const [question] = useState(newQuestion);
  const lastFocus = useRef<HTMLElement | null>(null);
  const [wide, setWide] = useState(true);
  const [place, setPlace] = useState<HTMLElement | null>(null);
  const [saved, setSaved] = useState(() => {
    const first = firstBounds(area, item.order, category !== undefined, own);
    return item.bounds ? { ...item.bounds, ...(own?.fixed && { width: first.width, height: first.height }) } : first;
  });
  useEffect(() => workspace.placed(id, saved), [workspace, id, saved]);
  const small = fills || area.width < 760;
  const maximised = (item.maximised && !own?.fixed) || small;
  const geometry = useAppWindowGeometry({
    area,
    mode: maximised ? 'maximized' : 'floating',
    ratio: 0.5,
    saved,
    canSnap: false,
    minimum: own && { width: Math.min(420, own.width ?? 420), height: Math.min(300, own.height ?? 300) },
    moveTarget: frame,
    save: setSaved,
    place: (mode) => workspace.maximise(id, mode === 'maximized'),
    onDetachChange: () => undefined,
  });
  const filling = maximised && !geometry.pulledLoose;
  const { x, y, width, height } = geometry.bounds;
  const put = useRef(geometry.put);
  put.current = geometry.put;
  useEffect(() => {
    if (arranged) put.current(arranged);
  }, [arranged]);

  useLayoutEffect(() => {
    const measure = () => {
      if (body.clientWidth) setWide(body.clientWidth >= 1100 && body.clientHeight >= 640);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [body]);

  useEffect(() => {
    const element = frame.current;
    if (!active || !element || element.contains(document.activeElement)) return;
    const target = lastFocus.current;
    (target?.isConnected && element.contains(target) ? target : element).focus({ preventScroll: true });
  }, [active]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The workspace keeps the title of a window itself.
  const drafts = useMemo(() => workspace.drafts(id, title), [workspace, id]);
  const inUse = useCallback(() => topWindow() === stackId(id), [id]);
  const { places, brought, placeBar, bringBar } = useWindowBars();
  const bars = useMemo(() => ({ brought, placeBar }), [brought, placeBar]);
  const pageFrame = useMemo<PageFrame>(
    () => ({ wide, categories, only: category, inUse, place, bars: places, bringBar, callFor: () => callFor(stackId(id)) }),
    [wide, categories, category, inUse, place, places, bringBar, id],
  );
  const Frame = look?.theme?.window ?? (fills ? BareFrame : PlainFrame);
  const frameProps: FrameProps = {
    item,
    workspace,
    titleId,
    active,
    small,
    fills,
    maximised: filling,
    look: own,
    handle: geometry.move,
    body,
    question,
    bars,
  };

  const client = useQueryClient();
  const outer = useContext(ShellActionsContext);
  const { maximised: filled } = item;
  const fixed = Boolean(own?.fixed);
  const steps = useWindowSteps(item, workspace);
  const actions = useMemo(
    () => ({ ...outer, ...steps, ...windowActionsOf({ key: id, minimised, maximised: filled }, workspace, { small, fixed, client }) }),
    [outer, steps, id, minimised, filled, workspace, small, fixed, client],
  );

  return (
    <ShellActionsContext value={actions}>
      <section
        ref={frame}
        part="window"
        className="page-window"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-focus-surface="parent"
        data-page={category ? `${page}.${category}` : page}
        data-window={stackId(id)}
        data-active={active}
        data-maximised={filling || undefined}
        data-fills={fills || undefined}
        data-dragging={geometry.gestureKind !== null || undefined}
        hidden={minimised}
        style={{ left: x, top: y, width, height, zIndex: fills ? 1 : firstWindowDepth + Math.max(0, depth ?? 0) }}
        onPointerDownCapture={() => workspace.used(id)}
        onFocusCapture={(event) => {
          // A menu of this window stands elsewhere. When it closes, the keyboard passes through it once more.
          if (event.target instanceof Element && event.target.closest('[part~="menu"]') && !event.currentTarget.contains(event.target)) return;
          if (event.target instanceof HTMLElement && body.contains(event.target)) lastFocus.current = event.target;
          workspace.used(id);
        }}
        onKeyDown={(event) => {
          if (geometry.gestureKind) geometry.keyboard(event);
        }}
      >
        <ErrorBoundary
          key={look?.theme?.identity}
          fallback={<PlainFrame {...frameProps} />}
          onError={(error) => console.error('The window frame of this theme broke, so Orbis draws its own.', error)}
        >
          <Frame {...frameProps} />
        </ErrorBoundary>
        {createPortal(
          // biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: the label is the control.
          <div
            ref={setPlace}
            part="page"
            className="desktop-main"
            data-page={category ? `${page}.${category}` : page}
            onClick={(event) => clickOwnField(event, event.currentTarget)}
          >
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
          </div>,
          body,
        )}
        {maximised || own?.fixed
          ? null
          : edges.map((edge) => <div key={edge} className="page-window-resize" data-edge={edge} aria-hidden="true" {...geometry.resize(edge)} />)}
      </section>
    </ShellActionsContext>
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
