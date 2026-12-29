import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useMemo } from 'react';
import { useAppContext } from '@/context/app-context';
import { accountSecurityKey, readAccountSecurity } from '@/desktop/account-security-api';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useAppNames } from '@/desktop/task-centre-records';
import { readDesk, readFolder, searchMoment, takeOut } from '../history/history-api';
import { useHistory, useHistoryActions } from '../history/use-history';
import { appIconPath, nameFromUrn, type LaneSource } from './lane-source';

/** Memory Lane for the signed-in account. */
export function useOrbisLaneSource(visible: boolean): LaneSource & { loading: boolean } {
  const { user } = useAppContext();
  const operator = user?.operator === true;
  const history = useHistory(visible && operator);
  const actions = useHistoryActions();
  const names = useAppNames(visible);
  const { preferences } = useDesktopPreferences();
  const security = useQuery({
    queryKey: accountSecurityKey(user.id),
    queryFn: ({ signal }) => readAccountSecurity(signal),
    enabled: operator && visible,
    retry: false,
  });
  const client = useQueryClient();
  const data = history.data;
  const check = actions.check.mutateAsync;
  const goBack = actions.goBack.mutateAsync;
  const add = actions.add.mutateAsync;
  const cancel = actions.cancel.mutateAsync;
  const cancelRestore = actions.cancelRestore.mutateAsync;
  return useMemo(
    () => ({
      loading: history.isPending && operator,
      history: data?.available ? data : undefined,
      problem: operator
        ? history.error
          ? history.error.message
          : data && !data.available
            ? 'This server runs an older Orbis without Memory Lane. Update Orbis to use it.'
            : null
        : 'An operator manages the history of this server.',
      operator,
      proof: {
        restore: security.data?.requireRestoreAuthentication === true,
        files: security.data?.requireCaptureAuthentication === true,
        code: Boolean(user?.totpEnabled),
      },
      serverName: preferences.serverName,
      appName: (urn: string) => names.get(urn) ?? nameFromUrn(urn),
      appIcon: appIconPath,
      present: [...names.keys()],
      check: (target) => check(target),
      goBack: (request) => goBack(request),
      addMoment: async () => {
        const next = await add();
        if (!next.available) throw new Error('This server runs an older Orbis without Memory Lane.');
        return next;
      },
      cancel: (id) => cancel(id),
      cancelRestore: (id, credentials) => cancelRestore({ id, credentials }),
      readDesk: (moment) =>
        client.fetchQuery({
          queryKey: ['history', 'desk', moment],
          queryFn: ({ signal }) => readDesk(moment, signal),
          staleTime: Number.POSITIVE_INFINITY,
          gcTime: 30 * 60_000,
        }),
      search: searchMoment,
      readFolder,
      takeOut,
    }),
    [
      client,
      data,
      history.error,
      history.isPending,
      operator,
      security.data,
      user?.totpEnabled,
      preferences.serverName,
      names,
      check,
      goBack,
      add,
      cancel,
      cancelRestore,
    ],
  );
}
