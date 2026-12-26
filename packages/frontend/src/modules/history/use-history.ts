import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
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
  type HistorySchedule,
  type HistorySnapshot,
  type HistorySpot,
  readFolder,
  readHistory,
  unlockHistory,
} from './history-api';

const key = ['history'];

export const isHistoryBusy = (history?: HistorySnapshot) =>
  history?.available === true && (history.run?.status === 'running' || history.restore?.status === 'running');

export function useHistory(visible: boolean) {
  return useQuery({
    queryKey: key,
    queryFn: ({ signal }) => readHistory(signal),
    enabled: visible,
    // The schedule also adds moments while nobody does anything.
    refetchInterval: (query) => (visible ? (isHistoryBusy(query.state.data) ? 1500 : 60_000) : false),
  });
}

export function useHistoryActions() {
  const client = useQueryClient();
  const settled = {
    onSuccess: async (history: HistorySnapshot) => {
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData(key, history);
    },
    onError: () => client.invalidateQueries({ queryKey: key, exact: true }),
  };
  return {
    add: useMutation({ mutationFn: () => addMoment(), ...settled }),
    cancel: useMutation({ mutationFn: (id: string) => cancelHistoryWork(id), ...settled }),
    schedule: useMutation({ mutationFn: (schedule: HistorySchedule) => chooseSchedule(schedule), ...settled }),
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
    check: useMutation({ mutationFn: ({ moment, app, path }: { moment: string; app?: string; path?: string }) => checkMoment(moment, app, path) }),
    goBack: useMutation({ mutationFn: (request: GoBack) => goBack(request), ...settled }),
    cancelRestore: useMutation({
      mutationFn: ({ id, credentials }: { id: string; credentials?: BackupCredentials }) => cancelRestore(id, credentials),
      onSettled: () => client.invalidateQueries({ queryKey: key, exact: true }),
    }),
  };
}

/** What is in a folder of a moment. A moment never changes, so everything is read once. */
export function useHistoryFolder(spot: HistorySpot | null) {
  return useQuery({
    queryKey: [...key, 'folder', spot?.moment, spot?.app, spot?.path],
    queryFn: ({ signal }) => readFolder(spot as HistorySpot, signal),
    enabled: spot !== null,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 5 * 60_000,
    retry: false,
  });
}
