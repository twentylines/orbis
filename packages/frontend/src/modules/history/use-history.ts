import { queryOptions, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { backupRunQuery } from '@/desktop/backup-activity';
import type { BackupCredentials } from '../system-backups/backup-api';
import {
  addMoment,
  beginNewHistory,
  cancelHistoryWork,
  cancelRestore,
  checkMoment,
  chooseSchedule,
  confirmRecoveryKey,
  forgetMoment,
  goBack,
  type GoBack,
  moveHistory,
  pairedHistory,
  type HistorySchedule,
  type HistorySnapshot,
  readHistory,
  unlockHistory,
} from './history-api';

/** Without a server it is the history of this one. */
export const historyKey = (server?: string) => (server ? ['history-of', server] : ['history']);

export const isHistoryBusy = (history?: HistorySnapshot) =>
  history?.available === true && (history.run?.status === 'running' || history.restore?.status === 'running');

export const historyQuery = (visible: boolean, server?: string) =>
  queryOptions({
    queryKey: historyKey(server),
    queryFn: ({ signal }) => (server ? pairedHistory(server).read(signal) : readHistory(signal)),
    enabled: visible,
    // The schedule also adds moments while nobody does anything.
    refetchInterval: (query) => (visible ? (isHistoryBusy(query.state.data) ? (server ? 2500 : 1500) : 60_000) : false),
    ...(server && { retry: 1 }),
  });
export const useHistory = (visible: boolean, server?: string) => useQuery(historyQuery(visible, server));

export function useHistoryActions(server?: string) {
  const client = useQueryClient();
  const key = historyKey(server);
  const paired = server ? pairedHistory(server) : undefined;
  const settled = {
    onSuccess: async (history: HistorySnapshot) => {
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData(key, history);
    },
    onError: () => client.invalidateQueries({ queryKey: key, exact: true }),
  };
  return {
    add: useMutation({
      mutationFn: () => (paired ? paired.add() : addMoment()),
      ...settled,
      onSuccess: async (history: HistorySnapshot) => {
        await settled.onSuccess(history);
        if (!server) void client.invalidateQueries({ queryKey: backupRunQuery.queryKey });
      },
    }),
    cancel: useMutation({ mutationFn: (id: string) => (paired ? paired.cancel(id) : cancelHistoryWork(id)), ...settled }),
    schedule: useMutation({ mutationFn: (schedule: HistorySchedule) => (paired ? paired.schedule(schedule) : chooseSchedule(schedule)), ...settled }),
    forget: useMutation({
      mutationFn: ({ moment, credentials }: { moment: string; credentials?: BackupCredentials }) => forgetMoment(moment, credentials),
      ...settled,
    }),
    keySaved: useMutation({ mutationFn: (end: string) => confirmRecoveryKey(end), ...settled }),
    unlock: useMutation({
      mutationFn: ({ recoveryKey, credentials }: { recoveryKey: string; credentials: BackupCredentials }) => unlockHistory(recoveryKey, credentials),
      ...settled,
    }),
    move: useMutation({
      mutationFn: ({ folder, credentials, acceptSameDisk }: { folder: string | null; credentials: BackupCredentials; acceptSameDisk?: boolean }) =>
        moveHistory(folder, credentials, acceptSameDisk),
      ...settled,
    }),
    beginNew: useMutation({ mutationFn: (credentials: BackupCredentials) => beginNewHistory(credentials), ...settled }),
    /** Its answer says what `goBack` would replace, and until when that may be used. */
    check: useMutation({
      mutationFn: ({ moment, app, path }: { moment: string; app?: string; path?: string }) => (paired?.check ?? checkMoment)(moment, app, path),
    }),
    goBack: useMutation({ mutationFn: (request: GoBack) => (paired?.goBack ?? goBack)(request), ...settled }),
    cancelRestore: useMutation({
      mutationFn: ({ id, credentials }: { id: string; credentials?: BackupCredentials }) =>
        paired ? paired.cancelRestore(id) : cancelRestore(id, credentials),
      onSettled: () => client.invalidateQueries({ queryKey: key, exact: true }),
    }),
  };
}
