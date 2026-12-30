import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { useLocation } from 'react-router';
import { useAppContext } from '@/context/app-context';
import { useUserContext } from '@/context/user-context';
import { useRestoreRequests } from '@/modules/host-transfer/receiver-request-context';
import { useHostUpdateWatch } from './host-update-watch';
import {
  clearRecoveredHistoryAcknowledgement,
  criticalUpdateAttentionKey,
  mergeTaskAcknowledgements,
  readTaskAcknowledgements,
  requestTaskAcknowledgements,
  saveTaskAcknowledgements,
  taskAttentionKey,
  taskAttentionSession,
} from './task-attention';
import { taskIsActive, useTasks } from './tasks';

/** What of the tasks nobody has seen yet. While it is `open`, everything counts as seen. */
export function useTaskAttention(open: boolean) {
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
  return { tasks, saved, acknowledge, alerts, activeTasks, pendingRequests, restoreRequests, criticalKey, attentionState, attentionStatus } as const;
}
