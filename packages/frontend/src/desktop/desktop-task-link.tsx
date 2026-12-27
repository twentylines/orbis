import { panelPosition, usePanelPosition } from './use-panel-position';
import { useRestoreRequests } from '@/modules/host-transfer/receiver-request-context';
import * as Dialog from '@radix-ui/react-dialog';
import { IconActivity, IconAlertTriangle } from '@tabler/icons-react';
import { useCallback, useContext, useEffect, useMemo, useRef, useState, Suspense, useSyncExternalStore } from 'react';
import { useLocation } from 'react-router';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useReducedMotion } from './motion-preferences';
import { taskIsActive, useTasks } from './tasks';
import {
  clearRecoveredHistoryAcknowledgement,
  criticalUpdateAttentionKey,
  readTaskAcknowledgements,
  saveTaskAcknowledgements,
  mergeTaskAcknowledgements,
  requestTaskAcknowledgements,
  taskAttentionSession,
  taskAttentionKey,
} from './task-attention';
import { useHostUpdateWatch } from './host-update-watch';
import { useAppContext } from '@/context/app-context';
import { useUserContext } from '@/context/user-context';
import toast from 'react-hot-toast';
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
  const tasks = useTasks();
  const { user } = useAppContext();
  const { sessionEpoch, sessionAbortSignal } = useUserContext();
  const queryClient = useQueryClient();
  const session = taskAttentionSession(sessionEpoch);
  const scope = `${user.id}:${session}`;
  const current = useRef({ scope, signal: sessionAbortSignal });
  current.current = { scope, signal: sessionAbortSignal };
  const acknowledgementQueryKey = useMemo(() => ['task-attention', user.id, session], [user.id, session]);
  const saved = useQuery({
    queryKey: acknowledgementQueryKey,
    queryFn: ({ signal }) => requestTaskAcknowledgements(AbortSignal.any([signal, sessionAbortSignal])),
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
  });
  const local = useMemo(() => {
    try {
      return readTaskAcknowledgements(window.localStorage, user.id);
    } catch {
      return [];
    }
  }, [user.id]);
  const [acknowledged, setAcknowledged] = useState({ scope, keys: local });
  const pending = useRef(new Set<string>());
  const restoreRequests = useRestoreRequests();
  const pendingRequests = restoreRequests?.pendingCount ?? 0;
  const location = useLocation();
  const reducedMotion = Boolean(useReducedMotion());
  const { offer } = useHostUpdateWatch();
  const criticalKey = criticalUpdateAttentionKey(offer?.release, offer?.installed);
  const keys = useMemo(
    () => [
      ...(tasks.data?.tasks.flatMap((task) => {
        const key = taskAttentionKey(task);
        return key ? [key] : [];
      }) ?? []),
      ...(tasks.isError ? ['history-unavailable'] : []),
      ...(criticalKey ? [criticalKey] : []),
    ],
    [tasks.data?.tasks, tasks.isError, criticalKey],
  );
  const signature = keys.join('\n');
  const acknowledge = useCallback(() => {
    if (!keys.length || sessionAbortSignal.aborted) return;
    const observedScope = scope;
    const isCurrent = () => current.current.scope === observedScope && !sessionAbortSignal.aborted;
    setAcknowledged((previous) => {
      try {
        const merged = mergeTaskAcknowledgements(previous.scope === scope ? previous.keys : local, keys);
        return previous.scope === scope && merged.join('\n') === previous.keys.join('\n') ? previous : { scope, keys: merged };
      } catch {
        return previous;
      }
    });
    const extras = keys.filter((key) => key.startsWith('critical:') || key === 'history-unavailable');
    if (extras.length) {
      try {
        if (!saveTaskAcknowledgements(extras, window.localStorage, user.id)) throw new Error();
      } catch {
        toast.error('Update alert acknowledgements could not be saved on this browser.', { id: 'task-attention-storage' });
      }
    }
    const canonical = new Set(saved.data?.keys ?? []);
    const taskKeys = keys.filter((key) => !extras.includes(key) && !canonical.has(key));
    const requestKey = `${scope}:${taskKeys.join('\n')}`;
    if (!taskKeys.length || pending.current.has(requestKey)) return;
    pending.current.add(requestKey);
    void requestTaskAcknowledgements(sessionAbortSignal, taskKeys)
      .then((value) => {
        if (isCurrent()) queryClient.setQueryData(acknowledgementQueryKey, value);
      })
      .catch(() => {
        if (isCurrent()) toast.error('Task alerts could not be saved. Open Tasks and try again.', { id: 'task-attention-save' });
      })
      .finally(() => {
        pending.current.delete(requestKey);
      });
  }, [keys, scope, local, sessionAbortSignal, user.id, queryClient, acknowledgementQueryKey, saved.data]);
  useEffect(() => {
    if ((location.pathname === '/tasks' || open) && signature && saved.data) acknowledge();
  }, [location.pathname, open, signature, acknowledge, saved.data]);
  useEffect(() => {
    if (!tasks.isSuccess || !tasks.isFetchedAfterMount || sessionAbortSignal.aborted) return;
    setAcknowledged((previous) => {
      const keys = previous.scope === scope ? previous.keys : local;
      return previous.scope === scope && !keys.includes('history-unavailable')
        ? previous
        : { scope, keys: keys.filter((key) => key !== 'history-unavailable') };
    });
    try {
      clearRecoveredHistoryAcknowledgement(window.localStorage, user.id);
    } catch {
      /* Browser storage can be unavailable; task acknowledgements remain on the server. */
    }
  }, [tasks.isSuccess, tasks.isFetchedAfterMount, sessionAbortSignal, scope, local, user.id]);
  const seen = new Set([...(saved.data?.keys ?? []), ...(acknowledged.scope === scope ? acknowledged.keys : local)]);
  const attentionKnown = saved.isSuccess && saved.data !== undefined;
  const attentionState = saved.isError ? 'unavailable' : attentionKnown ? 'ready' : 'loading';
  const attentionStatus = saved.isError ? 'saved task alerts unavailable; open Tasks to retry' : attentionKnown ? null : 'checking saved task alerts';
  const alerts =
    location.pathname === '/tasks'
      ? 0
      : keys.filter((key) => !seen.has(key) && (attentionKnown || key.startsWith('critical:') || key === 'history-unavailable')).length;
  const activeTasks = tasks.data?.tasks.filter(taskIsActive).length ?? 0;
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
