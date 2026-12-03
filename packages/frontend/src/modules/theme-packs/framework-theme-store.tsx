import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { confirmationPointer, type ConfirmationPoint } from '@/components/ui/Dialog/anchor-position';
import { useWindowVisible } from '@/desktop/window-visibility';
import { lazy, Suspense, useEffect, useId, useRef, useState, type MouseEvent } from 'react';
import { frameworkCatalogueNotice, type FrameworkCatalogueResponse } from './framework-catalogue';
import type { FrameworkPackageAction, frameworkStoreEntries } from './framework-packages';
import { compareThemeVersions } from './theme-catalogue';
import type { useFrameworkPackages } from './use-framework-packages';

type Confirmation = { action: FrameworkPackageAction; name: string; point?: ConfirmationPoint; headingId: string; open: boolean };
type Customisation = { theme: { id: string; version: string }; name: string; open: boolean };
const FrameworkCustomisation = lazy(() => import('./framework-customisation'));
const labels = { install: 'Install', update: 'Update', rollback: 'Roll back', remove: 'Remove' } as const;
const completed = { install: 'installed', update: 'updated', rollback: 'restored', remove: 'removed' } as const;
const working = { install: 'Installing', update: 'Updating', rollback: 'Restoring', remove: 'Removing' } as const;

export function FrameworkThemeStore({
  entries,
  accountId,
  catalogue,
  catalogueError,
  packages,
  busy,
  refreshId,
}: {
  entries: ReturnType<typeof frameworkStoreEntries>;
  accountId: number;
  catalogue: FrameworkCatalogueResponse | null;
  catalogueError: string;
  packages: ReturnType<typeof useFrameworkPackages>;
  busy: boolean;
  refreshId: string;
}) {
  const visible = useWindowVisible();
  const id = useId();
  const anchor = useRef<HTMLButtonElement | null>(null);
  const settingsAnchor = useRef<HTMLButtonElement | null>(null);
  const running = useRef(false);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [settings, setSettings] = useState<Customisation | null>(null);

  useEffect(() => {
    if (!visible) {
      setConfirmation((current) => (current?.open ? { ...current, open: false } : current));
      setSettings((current) => (current?.open ? { ...current, open: false } : current));
    }
  }, [visible]);

  function dismiss() {
    setConfirmation((current) => (current?.open ? { ...current, open: false } : current));
  }

  function dismissSettings() {
    setSettings((current) => (current?.open ? { ...current, open: false } : current));
  }

  function ask(event: MouseEvent<HTMLButtonElement>, action: FrameworkPackageAction, name: string, headingId: string) {
    if (busy || packages.busy || running.current) return;
    anchor.current = event.currentTarget;
    setFeedback('');
    setError('');
    setConfirmation({ action, name, headingId, open: true, point: confirmationPointer(event, event.currentTarget) });
  }

  async function confirm() {
    if (!confirmation?.open || running.current) return;
    running.current = true;
    setError('');
    const { action, name } = confirmation;
    try {
      await packages.change(action);
      setFeedback(`${name} ${completed[action.kind]}.`);
      dismiss();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The theme package change could not be saved.');
    } finally {
      running.current = false;
    }
  }

  const notice = frameworkCatalogueNotice(catalogue, catalogueError);
  const canInstall = catalogue?.status === 'ready' && !catalogueError && Boolean(packages.data);
  const disabled = busy || packages.busy;
  if (!entries.length && !notice && !packages.error && !packages.pending && !feedback && !confirmation) return null;
  return (
    <section className="theme-framework-store" aria-label="Framework themes">
      {entries.length && packages.data?.runtimeAvailable === false ? (
        <p className="theme-framework-status">Applying framework themes is unavailable in this version.</p>
      ) : null}
      {packages.error ? <InlineFeedback role="status">{packages.error.message}</InlineFeedback> : null}
      {notice ? (
        <InlineFeedback variant={catalogueError ? 'danger' : catalogue?.status === 'ready' || !catalogue ? 'info' : 'warning'} role="status">
          {notice}
        </InlineFeedback>
      ) : null}
      {catalogue && packages.pending && !packages.data ? <output className="theme-framework-status">Loading installed themes…</output> : null}
      <output className="theme-packs-message" aria-live="polite">
        {feedback}
      </output>
      {entries.length ? (
        <div className="theme-packs-grid" aria-busy={packages.busy || undefined}>
          {entries.map(({ id: themeId, catalogue: available, installed }) => {
            const headingId = `${id}-${themeId}`;
            const themeName = installed?.name ?? available?.name ?? themeId;
            const update = installed && available && compareThemeVersions(available.version, installed.version) > 0;
            return (
              <article className="theme-pack-card" key={themeId} aria-labelledby={headingId}>
                <div className="theme-pack-body">
                  <div className="theme-pack-heading">
                    <h3 id={headingId} tabIndex={-1}>
                      {themeName}
                    </h3>
                    <span>{installed ? 'Installed' : canInstall ? 'Available' : 'Unavailable'}</span>
                  </div>
                  {available?.description ? <p>{available.description}</p> : null}
                  {available?.author ? <p>By {available.author}</p> : null}
                  <p className="theme-pack-version">
                    {installed ? `Version ${installed.version}` : `Version ${available?.version}`}
                    {update ? ` · Update ${available.version}` : null}
                  </p>
                  <div className="theme-pack-actions">
                    {available && (!installed || update) ? (
                      <button
                        type="button"
                        disabled={disabled || !canInstall}
                        onClick={(event) =>
                          ask(event, { kind: installed ? 'update' : 'install', id: themeId, version: available.version }, themeName, headingId)
                        }
                      >
                        {installed ? labels.update : labels.install}
                      </button>
                    ) : null}
                    {installed?.previousVersion ? (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={(event) => {
                          if (installed.previousVersion)
                            ask(event, { kind: 'rollback', id: themeId, version: installed.previousVersion }, themeName, headingId);
                        }}
                      >
                        Roll back to {installed.previousVersion}
                      </button>
                    ) : null}
                    {installed ? (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={(event) => {
                          settingsAnchor.current = event.currentTarget;
                          setSettings({ theme: { id: themeId, version: installed.version }, name: themeName, open: true });
                        }}
                      >
                        Customise
                      </button>
                    ) : null}
                    {installed ? (
                      <button
                        type="button"
                        disabled={disabled}
                        onClick={(event) => ask(event, { kind: 'remove', id: themeId, version: installed.version }, themeName, headingId)}
                      >
                        Remove
                      </button>
                    ) : null}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      ) : null}
      <Dialog
        modal={false}
        open={visible && confirmation?.open === true}
        onOpenChange={(open) => {
          if (!open && !running.current) dismiss();
        }}
      >
        {confirmation ? (
          <AnchoredDialogContent
            action
            anchor={anchor}
            point={confirmation.point}
            closeDisabled={packages.busy}
            size="sm"
            data-action-tint={confirmation.action.kind === 'remove' ? 'warning' : undefined}
            onCloseAutoFocus={(event) => {
              if (event.defaultPrevented || (anchor.current?.isConnected && !anchor.current.disabled)) return;
              event.preventDefault();
              const heading = document.getElementById(confirmation.headingId);
              const refresh = document.getElementById(refreshId);
              (heading ?? refresh)?.focus({ preventScroll: true });
            }}
          >
            <DialogHeader>
              <DialogTitle>
                {labels[confirmation.action.kind]} {confirmation.name}?
              </DialogTitle>
            </DialogHeader>
            <DialogDescription>
              {packages.busy ? `${working[confirmation.action.kind]} ${confirmation.action.version}…` : `Version ${confirmation.action.version}`}
            </DialogDescription>
            {error ? <p role="alert">{error}</p> : null}
            <ActionConfirmationChoices
              confirmLabel={labels[confirmation.action.kind]}
              cancelLabel="Cancel"
              pending={packages.busy}
              cancelDisabled={packages.busy}
              onConfirm={() => void confirm()}
              onCancel={dismiss}
            />
          </AnchoredDialogContent>
        ) : null}
      </Dialog>
      <Dialog
        open={visible && settings?.open === true}
        onOpenChange={(open) => {
          if (!open) dismissSettings();
        }}
      >
        {settings ? (
          <DialogContent size="lg" className="theme-framework-settings-dialog" restoreFocusTo={settingsAnchor}>
            <DialogHeader>
              <DialogTitle>Customise {settings.name}</DialogTitle>
              <DialogDescription>Version {settings.theme.version}</DialogDescription>
            </DialogHeader>
            <Suspense
              fallback={
                <div className="orbis-dialog-section">
                  <output>Loading theme settings…</output>
                </div>
              }
            >
              <FrameworkCustomisation
                key={`${settings.theme.id}@${settings.theme.version}`}
                accountId={accountId}
                theme={settings.theme}
                onClose={dismissSettings}
              />
            </Suspense>
          </DialogContent>
        ) : null}
      </Dialog>
    </section>
  );
}
