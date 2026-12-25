import { useRef } from 'react';
import { useLocation } from 'react-router';
import SearchAppActionDialog from '@/desktop/command-search-app-action';
import { AppUpdateReview } from '@/modules/app/components/app-update-review/app-update-review';
import { AddLinkDialog } from '@/modules/app/components/dialogs/add-link/add-link-dialog';
import { UninstallDialog } from '@/modules/app/components/dialogs/uninstall-dialog/uninstall-dialog';
import { UpdateSettingsDialog } from '@/modules/app/components/dialogs/update-settings-dialog/update-settings-dialog';
import type { AppQuestion } from '@/modules/widgets/template-actions';

/** The same questions the page of an app asks, for menus and icons that stand outside of it. */
export default function AppQuestions({ question, close }: { question: AppQuestion; close: () => void }) {
  const none = useRef<HTMLElement>(null);
  const { pathname, search } = useLocation();
  if (question.kind === 'add-link') return <AddLinkDialog anchor={none} isOpen onClose={close} />;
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
