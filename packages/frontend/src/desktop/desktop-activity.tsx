/* biome-ignore-all lint/a11y/noNoninteractiveTabindex: The bounded activity list needs native keyboard scrolling. */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence, motion } from 'framer-motion';
import * as Dialog from '@radix-ui/react-dialog';
import { IconDatabase, IconApps, IconMinus, IconPackage, IconServerCog, IconHistory, IconShield } from '@tabler/icons-react';
import { Link } from 'react-router';
import { AppLogo } from '@/components/app-logo/app-logo';
import { getAppQueryKey, getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import type { GetAppDto } from '@/api-client';
import { useReducedMotion } from './motion-preferences';
import { prefersReducedMotion } from './motion-setting';
import { useHostUpdateWatch } from './host-update-watch';
import { useDriveTestActivity } from './drive-test-activity';
import { useTasks } from './tasks';
import { useDesktopWindows } from './window-viewport';
import { desktopActivityGroups, type DesktopActivity, type DesktopActivityItem } from './desktop-activity-state';
import { DockCompanion } from './dock-companion';
import { dockNavigationFocusTarget } from './dock-scroll-reveal';
import { useTimeMachineActivity } from '@/modules/time-machine/use-time-machine-activity';
import { useSentinelUpdateProgress } from '@/modules/updates/sentinel-update-progress';
import { RecoveryProgressBar } from '@/components/recovery-progress/recovery-progress';
import './desktop-activity.css';

const activityMotionDuration = 260;

function focusDock() {
  dockNavigationFocusTarget()?.focus({ preventScroll: true });
}

function ActivityIcon({ kind, appUrn }: Pick<DesktopActivityItem, 'kind' | 'appUrn'>) {
  if (kind === 'app' && appUrn) return <AppLogo urn={appUrn} size={28} alt="" />;
  const Icon = { drives: IconDatabase, app: IconApps, core: IconServerCog, packages: IconPackage, 'time-machine': IconHistory, sentinel: IconShield }[
    kind
  ];
  return <Icon size={22} stroke={1.7} aria-hidden="true" />;
}

export function DockActivity() {
  const tasks = useTasks();
  const queryClient = useQueryClient();
  const { data: installed } = useQuery({ ...getInstalledAppsOptions(), enabled: false });
  const capture = useTimeMachineActivity();
  const sentinel = useSentinelUpdateProgress(true, true);
  const { watch, packageJob } = useHostUpdateWatch();
  const desktop = useDesktopWindows();
  const names = useMemo(() => {
    const known = new Map(installed?.installed.map(({ info }) => [info.urn, info.name]));
    for (const { appUrn, status, displayName } of tasks.data?.tasks ?? []) {
      if (displayName || known.has(appUrn) || (status !== 'queued' && status !== 'running')) continue;
      const detail = queryClient.getQueryData<GetAppDto>(getAppQueryKey({ path: { urn: appUrn } }));
      if (detail?.info.name) known.set(appUrn, detail.info.name);
    }
    return known;
  }, [installed, queryClient, tasks.data]);
  const checks = useMutationState({
    filters: { mutationKey: ['orbis-compatibility'], status: 'pending' },
    select: (mutation) => {
      const value = mutation.state.variables;
      const target =
        typeof value === 'string'
          ? value
          : value && typeof value === 'object' && 'tag' in value && typeof value.tag === 'string'
            ? value.tag
            : 'Orbis';
      return {
        id: `compatibility-${mutation.state.submittedAt}-${target}`,
        target,
        operation: String(mutation.options.mutationKey?.[1] ?? 'update'),
        applying: mutation.options.mutationKey?.[4] === 'apply',
      };
    },
  });
  const drives = useDriveTestActivity(true);
  const groups = desktopActivityGroups(tasks.data?.tasks ?? [], names, watch, packageJob, checks, capture.activity, sentinel.jobs, drives);
  const retainedGroups = useRef(new Map<string, (typeof groups)[number]>());
  for (const group of groups) retainedGroups.current.set(group.category, group);
  const activeCategories = new Set(groups.map((group) => group.category));
  const signature = [...activeCategories].sort().join('|');
  const clock = useRef<{ signature: string; at: number | null }>({ signature: '', at: null });
  if (clock.current.signature !== signature) {
    const time = typeof document === 'undefined' ? null : document.timeline.currentTime;
    clock.current = { signature, at: typeof time === 'number' ? time : null };
  }
  return (
    <DockCompanion
      visible={desktop && groups.length > 0}
      side="left"
      duration={activityMotionDuration}
      motionStart={clock.current.at}
      retainOnExit
      expandedWidth={`min(calc(${groups.length} * clamp(164px, calc(174px * var(--orbis-text-scale, 1)), 230px) + ${Math.max(0, groups.length - 1) * 12}px), var(--orbis-activity-space, 230px))`}
    >
      <div
        className="desktop-activity-rail"
        data-activity-count={groups.length}
        style={
          {
            '--activity-count': Math.max(1, groups.length),
          } as CSSProperties
        }
      >
        {[...retainedGroups.current.values()].map((activity) => {
          const active = activeCategories.has(activity.category);
          return (
            <DockCompanion
              key={activity.category}
              visible={active}
              side="right"
              duration={activityMotionDuration}
              motionStart={clock.current.at}
              fluidWidth
            >
              <ActivityPill activity={activity} desktop={desktop && active} />
            </DockCompanion>
          );
        })}
      </div>
    </DockCompanion>
  );
}

function ActivityPill({ activity, desktop }: { activity: DesktopActivity; desktop: boolean }) {
  const reduced = useReducedMotion();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const flyover = useRef<HTMLElement>(null);
  const bindFlyover = useCallback((element: HTMLElement | null) => {
    flyover.current = element;
    if (element) element.style.clipPath = prefersReducedMotion() ? 'none' : 'inset(0 0 100% 0)';
  }, []);
  const focusWithin = useRef(false);
  useLayoutEffect(
    () => () => {
      if (focusWithin.current)
        requestAnimationFrame(() => {
          if (document.activeElement === document.body) focusDock();
        });
    },
    [],
  );
  const [shape, setShape] = useState({ width: 360, height: 280, triggerWidth: 210, triggerHeight: 68, left: 24, bottom: 110 });
  const hasActivity = Boolean(activity) && desktop;
  const lastActivity = useRef(activity);
  if (activity) lastActivity.current = activity;
  const displayed = activity ?? lastActivity.current;
  useEffect(() => {
    if (hasActivity) return;
    setOpen(false);
    if (focusWithin.current) {
      focusDock();
      focusWithin.current = false;
    }
  }, [hasActivity]);
  useLayoutEffect(() => {
    if (!open || !trigger.current || !panel.current) return;
    const measure = () => {
      const anchor = trigger.current?.getBoundingClientRect();
      const content = panel.current;
      if (!anchor || !content) return;
      setShape({
        width: Math.min(400, window.innerWidth - 32),
        height: Math.ceil(content.getBoundingClientRect().height) + 2,
        triggerWidth: anchor.width,
        triggerHeight: anchor.height,
        left: Math.max(16, Math.min(anchor.left, window.innerWidth - 416)),
        bottom: window.innerHeight - anchor.top + 12,
      });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(panel.current);
    observer.observe(trigger.current);
    const dock = trigger.current.closest('.desktop-dock');
    if (dock) observer.observe(dock);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [open]);
  const transition = { duration: reduced ? 0 : activityMotionDuration / 1000, ease: [0.32, 0.08, 0.24, 1] as [number, number, number, number] };
  return (
    <>
      {displayed ? (
        <div
          className="desktop-activity"
          key="desktop-activity"
          onFocusCapture={() => {
            focusWithin.current = true;
            trigger.current?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
          }}
          onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget)) focusWithin.current = false;
          }}
        >
          <Dialog.Root
            open={open && hasActivity}
            onOpenChange={(next) => {
              if (next) {
                const anchor = trigger.current?.getBoundingClientRect();
                if (anchor)
                  setShape((previous) => ({
                    ...previous,
                    triggerWidth: anchor.width,
                    triggerHeight: anchor.height,
                    left: Math.max(16, Math.min(anchor.left, window.innerWidth - 416)),
                    bottom: window.innerHeight - anchor.top + 12,
                  }));
              }
              setOpen(next);
            }}
            modal={false}
          >
            <Dialog.Trigger asChild>
              <button
                ref={trigger}
                type="button"
                className="desktop-activity-trigger"
                aria-label={`${displayed.title}: ${displayed.detail}. Open activity details.`}
              >
                <span className="desktop-activity-icon">
                  <ActivityIcon kind={displayed.kind} appUrn={displayed.appUrn} />
                </span>
                <span className="desktop-activity-summary">
                  <strong data-initialising={displayed.items[0]?.state === 'initialising' || undefined}>{displayed.title}</strong>
                  <small>{displayed.detail}</small>
                  {displayed.kind === 'time-machine' || displayed.kind === 'sentinel' || displayed.kind === 'drives' ? (
                    <RecoveryProgressBar
                      label={displayed.kind === 'time-machine' ? 'Time Machine capture' : displayed.title}
                      percentage={displayed.percentage}
                    />
                  ) : null}
                </span>
                {hasActivity ? <span className="desktop-activity-loading" aria-hidden="true" /> : null}
              </button>
            </Dialog.Trigger>
            <Dialog.Portal forceMount>
              <AnimatePresence>
                {open && hasActivity ? (
                  <Dialog.Content
                    asChild
                    forceMount
                    onCloseAutoFocus={(event) => {
                      if (!trigger.current?.isConnected || trigger.current.getClientRects().length === 0) {
                        event.preventDefault();
                        focusDock();
                      }
                    }}
                  >
                    <motion.section
                      ref={bindFlyover}
                      onUpdate={(latest) => {
                        const element = flyover.current;
                        const height = Number(latest.height);
                        const overlap = Math.max(0, Number(latest.y) - 12);
                        if (!element || !Number.isFinite(height) || height <= 0 || !Number.isFinite(overlap)) return;
                        const visible = Math.max(0, 1 - overlap / height);
                        element.style.clipPath =
                          overlap < 0.01 ? 'none' : visible < 0.001 ? 'inset(0 0 100% 0)' : `inset(-60px -60px ${overlap}px -60px)`;
                        element.style.setProperty('--activity-shadow-opacity', `${0.2 * visible}`);
                      }}
                      className="desktop-activity-flyover"
                      style={{ left: shape.left, bottom: shape.bottom }}
                      initial={{ width: shape.triggerWidth, height: shape.triggerHeight, y: shape.triggerHeight + 12, borderRadius: 20 }}
                      animate={{ width: shape.width, height: shape.height, y: 0, borderRadius: 22 }}
                      exit={{ width: shape.triggerWidth, height: shape.triggerHeight, y: shape.triggerHeight + 12, borderRadius: 20 }}
                      transition={transition}
                    >
                      <div ref={panel} className="desktop-activity-panel">
                        <div className="desktop-activity-heading">
                          <Dialog.Title>Activity</Dialog.Title>
                          <Dialog.Close asChild>
                            <button type="button" aria-label="Collapse activity details">
                              <IconMinus size={20} aria-hidden="true" />
                            </button>
                          </Dialog.Close>
                        </div>
                        <Dialog.Description className="desktop-activity-description">
                          {displayed.count} ongoing operation{displayed.count === 1 ? '' : 's'}
                        </Dialog.Description>
                        <ul className="desktop-activity-list" tabIndex={0} aria-label="Ongoing operations">
                          {displayed.items.slice(0, 50).map((item) => (
                            <li key={`${item.kind}-${item.id}`}>
                              <span className="desktop-activity-icon">
                                <ActivityIcon kind={item.kind} appUrn={item.appUrn} />
                              </span>
                              <span>
                                <strong>{item.title}</strong>
                                <small>{item.detail}</small>
                              </span>
                            </li>
                          ))}
                        </ul>
                        <div className="desktop-activity-links">
                          <Link to="/tasks" onClick={() => setOpen(false)}>
                            Task centre
                          </Link>
                          {displayed.items.some((item) => item.kind === 'core' || item.kind === 'packages' || item.kind === 'sentinel') ? (
                            <Link to="/updates" onClick={() => setOpen(false)}>
                              Updates
                            </Link>
                          ) : null}
                          {displayed.kind === 'drives' ? (
                            <Link to="/monitor?section=drives" onClick={() => setOpen(false)}>
                              Drive health
                            </Link>
                          ) : null}
                          {displayed.kind === 'time-machine' ? (
                            <Link to="/settings?tab=time-machine" onClick={() => setOpen(false)}>
                              Time Machine
                            </Link>
                          ) : null}
                        </div>
                      </div>
                    </motion.section>
                  </Dialog.Content>
                ) : null}
              </AnimatePresence>
            </Dialog.Portal>
          </Dialog.Root>
        </div>
      ) : null}
    </>
  );
}
