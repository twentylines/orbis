import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { BackupCredentials } from '../system-backups/backup-api';
import {
  addMoment,
  beginNewHistory,
  cancelHistoryWork,
  checkMoment,
  chooseSchedule,
  confirmRecoveryKey,
  forgetMoment,
  goBack,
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
      mutationFn: ({ folder, credentials }: { folder: string | null; credentials: BackupCredentials }) => moveHistory(folder, credentials),
      ...settled,
    }),
    beginNew: useMutation({ mutationFn: (credentials: BackupCredentials) => beginNewHistory(credentials), ...settled }),
    /** Its answer says what `goBack` would replace, and until when that may be used. */
    check: useMutation({ mutationFn: ({ moment, app, path }: { moment: string; app?: string; path?: string }) => checkMoment(moment, app, path) }),
    goBack: useMutation({
      mutationFn: ({ moment, app, path, credentials }: { moment: string; app?: string; path?: string; credentials?: BackupCredentials }) =>
        goBack(moment, app, credentials, path),
      ...settled,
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
