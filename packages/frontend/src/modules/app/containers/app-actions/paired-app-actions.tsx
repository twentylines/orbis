import { approvePairedAddress } from '@/desktop/app-opening';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { type MouseEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { IconDots, IconDownload, IconExternalLink, IconPlayerPause, IconPlayerPlay, IconRotateClockwise, IconTrash } from '@tabler/icons-react';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/Button';
import { confirmationPointer, type ConfirmationPoint } from '@/components/ui/Dialog/anchor-position';
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { clusterRequest, type ClusterServer } from '@/desktop/cluster';
import type { ClusterManagedApp } from '@/desktop/paired-apps';
import { useTasks } from '@/desktop/tasks';
import { AppLifecycleDialog } from '../../components/dialogs/app-lifecycle-dialog';
import { UninstallDialog } from '../../components/dialogs/uninstall-dialog/uninstall-dialog';
import { ActionButton, menuItem } from './app-actions';

type Installation = { id: number; createdAt: number };
type PairedAppCommand = { installation: Installation } & (
  | { action: 'start' | 'stop' | 'restart' | 'update' }
  | { action: 'uninstall'; removeBackups: boolean }
);
type PairedAppAction = PairedAppCommand['action'];
type Confirming = { action: Exclude<PairedAppAction, 'start'>; installation: Installation };
type Answer = { accepted: true; requestId: string } | { accepted: false; message: string };

/** The latest action that this server asked for. While it is open, the app cannot be asked for another one. */
export function usePairedAppTask(server: ClusterServer, urn: string) {
  const queryClient = useQueryClient();
  const tasks = useTasks();
  const task = tasks.data?.tasks.find((entry) => entry.appUrn === `${server.id}/${urn}`);
  const finished = task?.finishedAt;
  useEffect(() => {
    if (finished) void queryClient.invalidateQueries({ queryKey: ['cluster-server', server.id] });
  }, [finished, queryClient, server.id]);
  return task && !finished ? task : undefined;
}

export function PairedAppActions({
  server,
  entry,
  offered,
  busy,
  settingsUrl,
  children,
}: {
  server: ClusterServer;
  entry: ClusterManagedApp;
  offered: readonly string[];
  busy: boolean;
  /** Settings and backups stay on the server itself. */
  settingsUrl?: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const access = usePlatformAccess();
  const queryClient = useQueryClient();
  const { app, info, metadata } = entry;
  const stopAnchor = useRef<HTMLButtonElement>(null);
  const moreAnchor = useRef<HTMLButtonElement>(null);
  const confirmedItem = useRef<HTMLElement | null>(null);
  const [confirming, setConfirming] = useState<Confirming | null>(null);
  const [point, setPoint] = useState<ConfirmationPoint>();
  const command = useMutation({
    meta: { invalidates: (key: readonly unknown[]) => key[0] === 'cluster-server' && key[1] === server.id },
    mutationFn: async (request: PairedAppCommand) => {
      const answer = await clusterRequest<Answer>(`/servers/${encodeURIComponent(server.id)}/command`, 'POST', {
        action: 'app',
        payload: { name: info.name, command: { ...request, urn: info.urn } },
      });
      if (!answer.accepted) throw new Error(answer.message);
    },
    onError: (error) => void toast.error(error.message),
    onSettled: () => queryClient.invalidateQueries({ queryKey: ['tasks'] }),
  });
  const installation = { id: app.id, createdAt: app.createdAt };
  // The question is about the app as it was when it was asked, even when the list changes underneath.
  const ask = (action: Confirming['action']) => setConfirming({ action, installation });
  const can = (action: PairedAppAction) => offered.includes(action);
  const confirm = (action: 'restart' | 'update' | 'uninstall') => ({
    onClick: (event: MouseEvent<HTMLElement>) => {
      confirmedItem.current = event.currentTarget;
      setPoint(confirmationPointer(event, moreAnchor.current));
    },
    onSelect: (event: Event) => {
      event.preventDefault();
      ask(action);
    },
  });
  const working = busy || command.isPending || !['running', 'stopped', 'missing'].includes(app.status);
  const running = app.status === 'running';
  const updateAvailable =
    app.status !== 'missing' && Number(app.version) < Number(metadata.latestVersion) && app.ignoredVersion !== metadata.latestVersion;
  const items = [
    ...(running && can('restart') ? [menuItem('restart', IconRotateClockwise, t('APP_ACTION_RESTART'), confirm('restart'))] : []),
    ...(updateAvailable && can('update')
      ? [
          menuItem(
            'update',
            IconDownload,
            <div>
              {t('APP_ACTION_UPDATE')}
              <span className="ms-2 badge bg-red" />
            </div>,
            confirm('update'),
          ),
        ]
      : []),
    ...(settingsUrl
      ? [
          menuItem('settings', IconExternalLink, `Settings on ${server.name}`, {
            onSelect: () => {
              if (access.restricted || approvePairedAddress(server, settingsUrl)) window.open(settingsUrl, '_blank', 'noopener,noreferrer');
            },
          }),
        ]
      : []),
    ...(can('uninstall')
      ? [menuItem('remove', IconTrash, t('APP_ACTION_REMOVE'), { ...confirm('uninstall'), className: 'app-uninstall-item' })]
      : []),
  ];
  const named = { urn: info.urn, name: `${info.name} on ${server.name}` };
  return (
    <>
      {(['stop', 'restart', 'update'] as const).map((action) => (
        <AppLifecycleDialog
          key={action}
          action={action}
          run={() => confirming && command.mutate({ action, installation: confirming.installation })}
          anchor={action === 'stop' ? stopAnchor : moreAnchor}
          point={point}
          menuItem={action === 'stop' ? undefined : confirmedItem}
          info={named}
          isOpen={confirming?.action === action}
          onClose={() => setConfirming(null)}
        />
      ))}
      <UninstallDialog
        anchor={moreAnchor}
        menuItem={confirmedItem}
        info={named}
        run={(removeBackups) => confirming && command.mutate({ action: 'uninstall', removeBackups, installation: confirming.installation })}
        isOpen={confirming?.action === 'uninstall'}
        onClose={() => setConfirming(null)}
      />
      <fieldset className="app-actions" aria-label="Application actions" tabIndex={-1} data-dialog-focus-fallback>
        <div className="app-actions-primary">
          {children}
          {working ? (
            <ActionButton loading intent="success" title={t('APP_ACTION_LOADING')} />
          ) : running && can('stop') ? (
            <ActionButton
              ref={stopAnchor}
              IconComponent={IconPlayerPause}
              aria-haspopup="dialog"
              aria-expanded={confirming?.action === 'stop'}
              onClick={(event) => {
                setPoint(confirmationPointer(event, stopAnchor.current));
                ask('stop');
              }}
              title={t('APP_ACTION_STOP')}
              intent="default"
            />
          ) : app.status === 'stopped' && can('start') ? (
            <ActionButton
              IconComponent={IconPlayerPlay}
              onClick={() => command.mutate({ action: 'start', installation })}
              title={t('APP_ACTION_START')}
              intent="success"
            />
          ) : null}
        </div>
        {!working && items.length ? (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button ref={moreAnchor} name="more" className="more-button" aria-label="More application actions">
                <IconDots size={14} />
                {updateAvailable && can('update') ? <span className="app-action-notice" aria-hidden="true" /> : null}
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              inert={confirming !== null}
              onInteractOutside={(event) => {
                if (confirming) event.preventDefault();
              }}
            >
              <DropdownMenuGroup>{items}</DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </fieldset>
    </>
  );
}
