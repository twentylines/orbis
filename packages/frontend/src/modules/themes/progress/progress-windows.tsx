import { taskIsActive } from '@runtipi/common/schemas/task-labels';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ComponentType } from 'react';
import { createPortal } from 'react-dom';
import { ErrorBoundary } from 'react-error-boundary';
import { useAppContext } from '@/context/app-context';
import { knownAppName } from '@/desktop/app-name';
import { useAppWindowArea } from '@/desktop/app-window-area';
import { useAppWindowGeometry } from '@/desktop/app-window-geometry';
import type { WindowArea } from '@/desktop/window-geometry';
import { firstWindowDepth, raiseWindow, topWindow, useTopWindow, useWindowDepth } from '@/desktop/window-stack';
import type { Look } from '../active-look';
import { callFor } from '../workspace/attention';
import { PlainFrame } from '../workspace/page-window';
import type { PageWindow, PageWorkspace } from '../workspace/page-workspace';
import { useWindowBars, type FrameProps } from '../workspace/window-parts';
import { createProgressView, progressState, progressTitle, type ProgressViewProps } from './progress-view';
import {
  announceProgress,
  closeProgress,
  followTask,
  minimiseProgress,
  progressStack,
  startProgressWindows,
  useOnlyShownProgress,
  useProgressWindows,
  type ProgressWindow,
} from './progress-store';

const PlainView = createProgressView();
const usual = { width: 380, height: 120 };
const noBars = { fixed: true, bars: [] };
const still = { location: { pathname: '/tasks', search: '', hash: '' }, navigation: { state: 'idle' }, revalidation: 'idle' };
const handle = {
  router: { state: still, subscribe: () => () => undefined, navigate: () => undefined, revalidate: () => undefined },
  keyAt: () => undefined,
} as unknown as PageWindow['handle'];

const newPlace = (className: string, part?: string) => {
  const place = document.createElement('div');
  place.className = className;
  if (part) place.setAttribute('part', part);
  return place;
};

export const taskAppName = (client: Parameters<typeof knownAppName>[0], { displayName, appUrn }: ProgressWindow['task']) =>
  displayName ?? knownAppName(client, appUrn) ?? appUrn.split(':')[0] ?? appUrn;

/** A small window for every operation with an app that somebody began here. */
export function ProgressWindows({ look }: { look: Look }) {
  const { id: account } = useAppContext().user;
  const client = useQueryClient();
  const area = useAppWindowArea();
  const windows = useProgressWindows();
  useEffect(() => startProgressWindows(account), [account]);
  useOnlyShownProgress();
  useEffect(
    () =>
      client.getMutationCache().subscribe((event) => {
        if (event.type !== 'updated' || event.action.type !== 'success') return;
        const answer: unknown = event.action.data;
        if (answer && typeof answer === 'object' && 'requestId' in answer && typeof answer.requestId === 'string') {
          followTask(answer.requestId);
          void client.invalidateQueries({ queryKey: ['tasks'] });
        }
      }),
    [client],
  );
  useEffect(() => {
    for (const [at, { id, task }] of windows.entries())
      if (!taskIsActive(task) && windows.slice(at + 1).some((later) => later.task.appUrn === task.appUrn)) closeProgress(id);
  }, [windows]);
  return windows.map((window, at) => (
    <Progress key={window.id} window={window} at={at} area={area} look={look} name={taskAppName(client, window.task)} />
  ));
}

function Progress({
  window: { id, minimised, task },
  at,
  area,
  look,
  name,
}: {
  window: ProgressWindow;
  at: number;
  area: WindowArea;
  look: Look;
  name: string;
}) {
  const stack = progressStack(id);
  const wanted = { ...usual, ...look.theme?.windows?.progress };
  const active = useTopWindow() === stack;
  const depth = useWindowDepth(stack);
  const titleId = useId();
  const frame = useRef<HTMLElement>(null);
  const [body] = useState(() => newPlace('page-window-body', 'window.body'));
  const [question] = useState(() => newPlace('page-window-question'));
  const [bounds, save] = useState(() => {
    const width = Math.min(area.width - 16, wanted.width);
    const height = Math.min(area.height, wanted.height);
    const shift = (at % 5) * 26;
    return {
      x: Math.min(area.x + Math.round((area.width - width) / 2) + shift, area.x + area.width - width),
      y: area.y + Math.round((area.height - height) / 2.6) + shift,
      width,
      height,
    };
  });
  const geometry = useAppWindowGeometry({
    area,
    mode: 'floating',
    ratio: 0.5,
    saved: bounds,
    canSnap: false,
    minimum: { width: Math.min(200, bounds.width), height: 60 },
    moveTarget: frame,
    save,
    place: () => undefined,
    onDetachChange: () => undefined,
  });
  const placed = useRef(geometry);
  placed.current = geometry;
  useLayoutEffect(() => {
    const element = frame.current;
    if (!element) return;
    const measure = () => {
      const { bounds, put, gestureKind } = placed.current;
      if (element.offsetHeight && !gestureKind && Math.abs(bounds.height - element.offsetHeight) > 1)
        put({ ...bounds, height: element.offsetHeight });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const shown = !minimised;
  useLayoutEffect(() => {
    if (shown) raiseWindow(stack);
  }, [shown, stack]);
  useEffect(() => {
    const element = frame.current;
    if (active && element && !element.contains(document.activeElement)) element.focus({ preventScroll: true });
  }, [active]);
  useLayoutEffect(() => (shown ? announceProgress(task) : undefined), [shown, task]);
  const state = progressState(task);
  const ended = state !== 'running' && state !== 'cancelling';
  const wasRunning = useRef(!ended);
  useEffect(() => {
    if (wasRunning.current && ended && topWindow() !== stack) callFor(stack);
    wasRunning.current = !ended;
  }, [ended, stack]);

  const title = progressTitle(task, name);
  const item = useMemo(() => ({ key: id, page: 'tasks', title, handle, minimised: false, maximised: false }) as unknown as PageWindow, [id, title]);
  const workspace = useMemo(
    () => ({ minimise: () => minimiseProgress(id), close: () => closeProgress(id), maximise: () => undefined }) as unknown as PageWorkspace,
    [id],
  );
  const { brought, placeBar } = useWindowBars();
  const frameProps: FrameProps = {
    item,
    workspace,
    titleId,
    active,
    small: false,
    maximised: false,
    look: noBars as FrameProps['look'],
    handle: geometry.move,
    body,
    question,
    bars: { brought, placeBar },
    icon: task.appUrn,
    closes: false,
  };
  const Frame = look.theme?.window ?? PlainFrame;
  const View: ComponentType<ProgressViewProps> = look.theme?.progress ?? PlainView;
  const view = { task, name, close: () => closeProgress(id) };
  const { x, y, width } = geometry.bounds;
  return (
    <section
      ref={frame}
      part="window"
      className="page-window progress-window"
      aria-labelledby={titleId}
      tabIndex={-1}
      data-focus-surface="parent"
      data-window={stack}
      data-progress={state}
      data-active={active}
      data-dragging={geometry.gestureKind !== null || undefined}
      hidden={minimised}
      style={{
        left: x,
        top: y,
        width,
        minHeight: Math.min(area.height, wanted.height),
        maxHeight: area.height,
        zIndex: firstWindowDepth + Math.max(0, depth ?? 0),
      }}
      onPointerDownCapture={() => raiseWindow(stack)}
      onFocusCapture={() => raiseWindow(stack)}
      onKeyDown={(event) => {
        if (geometry.gestureKind) geometry.keyboard(event);
      }}
    >
      <ErrorBoundary
        key={look.theme?.identity}
        fallback={<PlainFrame {...frameProps} />}
        onError={(error) => console.error('The window frame of this theme broke, so Orbis draws its own.', error)}
      >
        <Frame {...frameProps} />
      </ErrorBoundary>
      {createPortal(
        <div className={View === PlainView ? 'progress-view progress-view-plain' : 'progress-view'} aria-live="polite">
          <ErrorBoundary
            key={look.theme?.identity}
            fallback={<PlainView {...view} />}
            onError={(error) => console.error('The progress of this theme broke, so Orbis draws its own.', error)}
          >
            <View {...view} />
          </ErrorBoundary>
        </div>,
        body,
      )}
    </section>
  );
}
