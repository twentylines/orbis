import { panelPosition, usePanelPosition } from './use-panel-position';
import * as Dialog from '@radix-ui/react-dialog';
import { IconActivity, IconAlertTriangle } from '@tabler/icons-react';
import { useContext, useEffect, useState, Suspense, useSyncExternalStore } from 'react';
import { useReducedMotion } from './motion-preferences';
import { useTaskAttention } from './use-task-attention';
import { useAppContext } from '@/context/app-context';
import { TrayFormContext } from './tray-form';
import { TaskPillFace, useTaskPill } from './task-pill';
import { createLazy } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';

const taskPopover = createLazy(
  () => import('./desktop-task-popover'),
  (module) => module.DesktopTaskPopoverContent,
);
const DesktopTaskPopoverContent = taskPopover.Component;
const animatedTaskBadge = createLazy(
  () => import('./task-pill-motion'),
  (module) => module.AnimatedTaskBadge,
);
export const preloadTaskBadge = animatedTaskBadge.preload;

/** `quiet` leaves the running task to the pill beside the search field. */
export function DesktopTaskLink({ quiet = false }: { quiet?: boolean }) {
  const [open, setOpen] = useState(false);
  const tray = useContext(TrayFormContext);
  const live = useTaskPill();
  const pill = quiet ? null : live;
  // The button grows from its right edge, so the panel hangs from there.
  const { trigger, panel, position } = usePanelPosition(open, ({ right, bottom }, width, viewport) =>
    panelPosition({ left: right - 40, right, bottom: quiet ? bottom + 11 : bottom }, width, viewport),
  );
  const { user } = useAppContext();
  const { tasks, saved, acknowledge, alerts, activeTasks, pendingRequests, restoreRequests, criticalKey, attentionState, attentionStatus } =
    useTaskAttention(open);
  const reducedMotion = Boolean(useReducedMotion());
  const count = (pill ? 0 : activeTasks) + pendingRequests || alerts;
  const LoadedBadge = useSyncExternalStore(
    animatedTaskBadge.subscribe,
    () => animatedTaskBadge.getLoaded(),
    () => null,
  );
  useIdlePreload(taskPopover.preload);
  useIdlePreload(animatedTaskBadge.preload, !LoadedBadge);
  useEffect(() => {
    if (count > 0 && !LoadedBadge) void animatedTaskBadge.preload();
  }, [count, LoadedBadge]);
  return (
    <Dialog.Root
      open={open}
      modal={false}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          if (saved.isError) void saved.refetch();
          acknowledge();
        }
      }}
    >
      <Dialog.Trigger asChild>
        <button
          ref={trigger}
          type="button"
          className={tray ? 'shell-control' : 'desktop-task-trigger'}
          {...(tray && {
            part: 'tray.item',
            'data-tray': 'tasks',
            'data-status': activeTasks ? 'busy' : undefined,
            'data-level': alerts || saved.isError ? 'warning' : undefined,
          })}
          data-attention-state={attentionState}
          aria-busy={attentionState === 'loading' || undefined}
          onPointerEnter={taskPopover.preload}
          onFocus={taskPopover.preload}
          aria-label={`Open task centre, ${activeTasks} active operation${activeTasks === 1 ? '' : 's'}${pendingRequests ? `, ${pendingRequests} pending restore request${pendingRequests === 1 ? '' : 's'}` : ''}${alerts ? `, ${alerts} new alert${alerts === 1 ? '' : 's'}` : ''}${attentionStatus ? `, ${attentionStatus}` : ''}${pill ? `, ${pill.label}` : ''}`}
        >
          {tray ? (
            <>
              <span part="tray.item.icon">{tray.picture('tasks', <IconActivity stroke={1.75} aria-hidden="true" />)}</span>
              {alerts || activeTasks + pendingRequests ? (
                <span part="tray.item.count" aria-hidden="true">
                  {alerts || activeTasks + pendingRequests}
                </span>
              ) : null}
            </>
          ) : (
            <>
              <TaskPillFace pill={pill}>
                {saved.isError ? (
                  <IconAlertTriangle size={20} style={{ color: 'var(--orbis-chrome-warning, var(--desktop-warning))' }} aria-hidden="true" />
                ) : (
                  <IconActivity size={20} aria-hidden="true" />
                )}
              </TaskPillFace>
              {LoadedBadge ? (
                <LoadedBadge count={count} alert={alerts > 0} reducedMotion={reducedMotion} />
              ) : count > 0 ? (
                <span className="desktop-task-badge desktop-task-count" data-alert={alerts > 0 || undefined} aria-hidden="true">
                  {count}
                </span>
              ) : null}
            </>
          )}
        </button>
      </Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Content
          ref={panel}
          part="popover"
          className="desktop-task-panel"
          style={{ ...position.style, maxHeight: `min(760px, 82dvh, calc(100dvh - ${position.taken}px - 16px))` }}
          aria-describedby={undefined}
          tabIndex={-1}
          onOpenAutoFocus={(event) => {
            if (event.target instanceof HTMLElement) {
              event.preventDefault();
              event.target.focus({ preventScroll: true });
            }
          }}
        >
          <Dialog.Title className="visually-hidden">Task centre</Dialog.Title>
          <Suspense fallback={null}>
            <DesktopTaskPopoverContent
              visibilityOwner={String(user.id)}
              attentionUnavailable={saved.isError}
              retryAttention={() => saved.refetch({ cancelRefetch: false })}
              tasks={tasks.data?.tasks ?? []}
              restoreRequests={restoreRequests}
              loading={tasks.isPending}
              failed={tasks.isError}
              storageUnavailable={tasks.data?.storage === 'unavailable'}
              pendingRequests={pendingRequests}
              criticalUpdate={Boolean(criticalKey)}
              retry={() => tasks.refetch({ cancelRefetch: false })}
              close={() => setOpen(false)}
            />
          </Suspense>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
