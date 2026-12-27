import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import toast from 'react-hot-toast';
import { useLocation } from 'react-router';
import { getAppOptions } from '@/api-client/@tanstack/react-query.gen';
import SearchAppActionDialog from '@/desktop/command-search-app-action';
import { AppUpdateReview } from '@/modules/app/components/app-update-review/app-update-review';
import { AddLinkDialog } from '@/modules/app/components/dialogs/add-link/add-link-dialog';
import { LateInstallDialog } from '@/modules/app/components/dialogs/install-dialog/late-install-dialog';
import { UninstallDialog } from '@/modules/app/components/dialogs/uninstall-dialog/uninstall-dialog';
import { UpdateSettingsDialog } from '@/modules/app/components/dialogs/update-settings-dialog/update-settings-dialog';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { UpdateAllDialog } from '@/modules/app/components/update-all-button/update-all-button';
import { catalogueInstallAllowed } from '@/modules/app/helpers/catalogue-compatibility';
import { placeName, useWindowNames } from '../workspace/page-names';
import { AddWidgetDialog } from './add-widget-dialog';
import { usePairedAppCommand, type PairedAppCommand } from '@/modules/app/containers/app-actions/paired-app-actions';
import { AppLifecycleDialog } from '@/modules/app/components/dialogs/app-lifecycle-dialog';
import type { ClusterApp } from '@/desktop/paired-apps';
import type { AppQuestion } from '@/modules/widgets/template-actions';
import { staying, type IconQuestion as IconQuestions } from './icon-actions';

/** The same questions the page of an app asks, for menus and icons that stand outside of it. */
export default function AppQuestions({ question, close }: { question: AppQuestion; close: () => void }) {
  const none = useRef<HTMLElement>(null);
  const { pathname, search } = useLocation();
  if (question.kind === 'install') return <InstallQuestion urn={question.urn} close={close} />;
  if (question.kind === 'paired') return <PairedQuestion action={question.action} app={question.paired} close={close} />;
  if (question.kind === 'add-link') return <AddLinkDialog anchor={none} isOpen onClose={close} />;
  if (question.kind === 'add-widget') return <AddWidgetDialog close={close} />;
  if (question.kind === 'update-all') return <UpdateAllDialog anchor={none} isOpen onClose={close} />;
  if (question.kind === 'delete-icon' || question.kind === 'delete-icons' || question.kind === 'empty-bin')
    return <IconQuestion question={question} close={close} />;
  const { info, app, metadata } = question.app;
  switch (question.kind) {
    case 'uninstall':
      return <UninstallDialog anchor={none} menuItem={none} isOpen onClose={close} info={info} />;
    case 'settings':
      return (
        <UpdateSettingsDialog
          isOpen
          onClose={close}
          info={info}
          config={app.config ?? {}}
          {...(app.settingsRevision && { revision: app.settingsRevision })}
        />
      );
    case 'update':
      return (
        <AppUpdateReview
          anchor={none}
          open
          onClose={close}
          urn={info.urn}
          appName={info.name}
          currentVersion={info.version}
          nextVersion={metadata.latestDockerVersion || String(metadata.latestVersion)}
          reviewPath={`/apps/${info.urn.split(':').reverse().map(encodeURIComponent).join('/')}/update`}
          returnPath={pathname + search}
        />
      );
    default:
      return <SearchAppActionDialog request={{ action: question.kind, urn: info.urn, name: info.name }} onClose={close} />;
  }
}

function PairedQuestion({ action, app, close }: { action: PairedAppCommand['action']; app: ClusterApp; close: () => void }) {
  const none = useRef<HTMLElement>(null);
  const { server, entry } = app;
  const { info } = entry;
  const command = usePairedAppCommand(server, info);
  const installation = { id: entry.app.id, createdAt: entry.app.createdAt };
  const named = { urn: info.urn, name: `${info.name} on ${server.name}` };
  if (action === 'uninstall')
    return (
      <UninstallDialog
        anchor={none}
        menuItem={none}
        isOpen
        onClose={close}
        info={named}
        run={(removeBackups) => command.mutate({ action, removeBackups, installation })}
      />
    );
  const run = () => command.mutate({ action, installation });
  if (action === 'update') return <AppLifecycleDialog action={action} anchor={none} isOpen onClose={close} info={named} run={run} />;
  return <SearchAppActionDialog request={{ action, ...named }} onClose={close} run={run} />;
}

function IconQuestion({ question, close }: { question: Extract<AppQuestion, { kind: IconQuestions['kind'] }>; close: () => void }) {
  const store = placeName(useWindowNames(), 'store');
  const run = () => {
    question.run();
    close();
  };
  const shared = { intent: 'danger' as const, size: 'sm' as const, isOpen: true, onClose: close, onConfirm: run };
  const plain = { ...shared, submitLabel: 'Yes', cancelLabel: 'No' };
  if (question.kind === 'delete-icons') {
    const { count, installed, stay } = question;
    return (
      <ConfirmDialog {...plain} title={count === 1 ? 'Confirm File Delete' : 'Confirm Multiple File Delete'}>
        Are you sure you want to send {count === 1 ? 'this item' : `these ${count} items`} to the Recycle Bin?
        {installed ? ' No program is uninstalled.' : null}
        {stay.length ? ` ${staying(stay)}` : null}
      </ConfirmDialog>
    );
  }
  if (question.kind === 'delete-icon' && !question.installed)
    return (
      <ConfirmDialog {...plain} title="Confirm File Delete">
        Are you sure you want to send ‘{question.title}’ to the Recycle Bin?
      </ConfirmDialog>
    );
  if (question.kind === 'delete-icon')
    return (
      <ConfirmDialog {...shared} title="Confirm Shortcut Delete" submitLabel="Delete Shortcut">
        Deleting the shortcut to {question.title} only removes the icon. It does not uninstall the program. To uninstall it, use {store}.
      </ConfirmDialog>
    );
  const [only] = question.titles;
  const one = question.titles.length === 1;
  return (
    <ConfirmDialog {...plain} title={one ? 'Confirm File Delete' : 'Confirm Multiple File Delete'}>
      {one ? `Are you sure you want to delete ‘${only}’?` : `Are you sure you want to delete these ${question.titles.length} items?`}
    </ConfirmDialog>
  );
}

function InstallQuestion({ urn, close }: { urn: string; close: () => void }) {
  const { data, isError, isFetchedAfterMount } = useQuery({ ...getAppOptions({ path: { urn } }), staleTime: 0, retry: false });
  const app = isFetchedAfterMount && !isError ? data : undefined;
  const here = app?.app && app.app.status !== 'missing' ? app.app.status : undefined;
  let problem: string | undefined;
  if (isError) problem = 'Installation options could not be loaded. Try again.';
  else if (here) problem = here === 'installing' ? 'Installation is already in progress.' : 'This app is already installed.';
  else if (app && !catalogueInstallAllowed(app.info)) problem = 'This app is unavailable for installation.';
  const leave = useRef(close);
  leave.current = close;
  useEffect(() => {
    if (!problem) return;
    toast.error(problem);
    leave.current();
  }, [problem]);
  if (!app || problem) return null;
  return <LateInstallDialog info={app.info} isOpen onClose={close} requireNew={app.app?.status !== 'missing'} repository={app.metadata.repository} />;
}
