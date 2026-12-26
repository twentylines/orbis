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
import { UpdateAllDialog } from '@/modules/app/components/update-all-button/update-all-button';
import { catalogueInstallAllowed } from '@/modules/app/helpers/catalogue-compatibility';
import type { AppQuestion } from '@/modules/widgets/template-actions';

/** The same questions the page of an app asks, for menus and icons that stand outside of it. */
export default function AppQuestions({ question, close }: { question: AppQuestion; close: () => void }) {
  const none = useRef<HTMLElement>(null);
  const { pathname, search } = useLocation();
  if (question.kind === 'install') return <InstallQuestion urn={question.urn} close={close} />;
  if (question.kind === 'add-link') return <AddLinkDialog anchor={none} isOpen onClose={close} />;
  if (question.kind === 'update-all') return <UpdateAllDialog anchor={none} isOpen onClose={close} />;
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
