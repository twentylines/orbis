import { useAppLauncher } from '@/desktop/app-launcher';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { DockerPower } from './docker-power';
import { dockerCardId, dockerInventory, dockerStatus, readDocker, revealDockerCard, selectDockerApps } from '@/desktop/docker-inventory';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { useAppContext } from '@/context/app-context';
import { Suspense, type ComponentProps, useLayoutEffect, useRef, useState } from 'react';
import { createLazy } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';

const dockerManagement = createLazy(
  () => import('./docker-management'),
  (module) => module.DockerManagement,
);
const DockerManagement = dockerManagement.Component;
const dockerAdoptionDialog = createLazy(
  () => import('./docker-adoption-dialog'),
  (module) => module.DockerAdoptionDialog,
);
const DockerAdoptionDialog = dockerAdoptionDialog.Component;
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconBrandDocker, IconRefresh, IconTrash } from '@tabler/icons-react';
import type { DockerApp, DockerAppRemoval } from '@runtipi/common/schemas';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { useWindowVisible } from '@/desktop/window-visibility';
import { containerTelemetryKey } from '@/desktop/containers';
import './docker-apps.css';
import type { LibraryFilters } from '@/desktop/app-library';

const removalQuery = (ids: string[]) => ({
  queryKey: ['docker-app-removal', ...ids],
  queryFn: async ({ signal }: { signal: AbortSignal }) => {
    if (ids.length === 1 && ids[0]) return [await readDocker<DockerAppRemoval>(`/api/docker-apps/${encodeURIComponent(ids[0])}/uninstall`, signal)];
    const plans: DockerAppRemoval[] = [];
    for (let start = 0; start < ids.length; start += 512) {
      const batch = ids.slice(start, start + 512);
      const reviews = await readDocker<DockerAppRemoval[]>('/api/docker-apps/removal-reviews', signal, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: batch }),
      });
      if (reviews.length !== batch.length || reviews.some((review, index) => review.app.id !== batch[index])) throw new Error('Review changed');
      plans.push(...reviews);
    }
    return plans;
  },
  gcTime: 15000,
  retry: false,
});

const uninstallKey = ['docker-app-uninstall'] as const;
async function removeDockerApp(plan: DockerAppRemoval) {
  const response = await dashboardFetch(`/api/docker-apps/${plan.app.id}/uninstall`, {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reviewId: plan.reviewId, name: plan.app.name }),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new Error(typeof error?.message === 'string' ? error.message : 'Uninstall did not finish. Refresh to review the remaining containers.');
  }
}

/** Through Tailscale every web page of an app has an address of its own on the name of the server. */
function addressesOf(app: DockerApp, access: ReturnType<typeof usePlatformAccess>) {
  if (!access.status && access.checking) return [];
  if (access.restricted) {
    const start = `docker:${app.id}:`;
    return [...(access.apps ?? [])].flatMap(([urn, found]) =>
      urn.startsWith(start) && found.state === 'ready' ? [{ urn, port: urn.slice(start.length), launchUrl: found.url }] : [],
    );
  }
  if (access.status?.mode === 'custom-domain') return [];
  return (app.webUrls ?? []).map((launchUrl) => {
    const port = new URL(launchUrl).port || (launchUrl.startsWith('https:') ? '443' : '80');
    return { urn: `docker:${app.id}:${port}`, port, launchUrl };
  });
}

export function DockerAppsSection({ filters = { search: '', category: '', sort: 'az' }, target }: { filters?: LibraryFilters; target?: string }) {
  const visible = useWindowVisible();
  const { user } = useAppContext();
  const access = usePlatformAccess();
  const openApp = useAppLauncher();
  const [managementKey, setManagementKey] = useState<string>();
  const [adoption, setAdoption] = useState<DockerApp | null>(null);
  const queryClient = useQueryClient();
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [reviewTargets, setReviewTargets] = useState<DockerApp[]>([]);
  const [anchoredReview, setAnchoredReview] = useState(false);
  const section = useRef<HTMLElement>(null);
  const reviewOpener = useRef<HTMLButtonElement>(null);
  const completedAppIds = useRef(new Set<string>());
  const [refreshing, setRefreshing] = useState(false);
  const inventory = useQuery({
    ...dockerInventory,
    enabled: visible,
    refetchInterval: 15000,
    refetchIntervalInBackground: false,
  });
  async function refreshInventory() {
    setRefreshing(true);
    try {
      await inventory.refetch();
    } finally {
      setRefreshing(false);
    }
  }
  const managing = managementKey && inventory.data?.apps.find((app) => app.powerKey === managementKey);
  useIdlePreload(dockerManagement.preload, user.operator === true && (inventory.data?.apps.length ?? 0) > 0);
  useIdlePreload(dockerAdoptionDialog.preload, user.operator === true && Boolean(inventory.data?.apps.some((app) => app.source === 'docker')));
  // Warm only the intended row. A click always checks the plan again before enabling removal.
  const warmReview = (id: string) => {
    if (visible && user.operator && !reviewTargets.length) void queryClient.prefetchQuery({ ...removalQuery([id]), staleTime: 10000 });
  };
  const review = useQuery({
    ...removalQuery(reviewTargets.map(({ id }) => id)),
    enabled: visible && reviewTargets.length > 0,
    networkMode: 'always',
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const uninstall = useMutation({
    meta: { invalidates: false },
    mutationKey: uninstallKey,
    mutationFn: async (plans: DockerAppRemoval[]) => {
      const removed = new Set<string>();
      const failures: { name: string; message: string }[] = [];
      for (const plan of plans) {
        try {
          await removeDockerApp(plan);
          removed.add(plan.app.id);
        } catch (error) {
          failures.push({ name: plan.app.name, message: error instanceof Error ? error.message : 'Uninstall did not finish.' });
        }
      }
      return { removed, failures };
    },
    onSuccess: ({ removed, failures }, plans) => {
      completedAppIds.current = removed;
      const focusedApp = document.activeElement?.closest<HTMLElement>('[data-docker-app-id]')?.dataset.dockerAppId;
      if (focusedApp && removed.has(focusedApp)) {
        section.current?.focus({ preventScroll: true });
      }
      const [firstFailure] = failures;
      if (firstFailure) {
        if (plans.length === 1) toast.error(firstFailure.message);
        else {
          const names = failures
            .slice(0, 2)
            .map(({ name }) => name)
            .join(', ');
          const remaining = failures.length > 2 ? ` and ${failures.length - 2} more` : '';
          toast.error(`${removed.size} uninstalled. Review ${names}${remaining} again.`);
        }
      } else {
        toast.success(`${plans.length === 1 ? 'App' : `${plans.length} apps`} uninstalled. Persistent data was retained.`);
      }
    },
    onError: (error) => toast.error(error.message),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: dockerInventory.queryKey });
      void queryClient.invalidateQueries({ queryKey: containerTelemetryKey });
      void queryClient.invalidateQueries({ queryKey: ['tasks'] });
    },
  });
  const pendingBatches = useMutationState({
    filters: { mutationKey: uninstallKey, status: 'pending' },
    select: (mutation) => (mutation.state.variables as DockerAppRemoval[] | undefined)?.map(({ app }) => app.id) ?? [],
  });
  const pendingUninstalls = new Set(pendingBatches.flat());
  const checkedApps = new Set(selectedIds);
  const selectedApps = (inventory.data?.apps ?? []).filter((app) => checkedApps.has(app.id) && app.removable && !pendingUninstalls.has(app.id));
  const openReview = (apps: DockerApp[], opener: HTMLButtonElement, anchored = false) => {
    reviewOpener.current = opener;
    completedAppIds.current = new Set();
    setAnchoredReview(anchored);
    setReviewTargets(apps);
  };
  const closeReview = () => setReviewTargets([]);
  const showReview = reviewTargets.length > 0;
  // Animate from the click using inventory details. Only a fresh review can authorize removal.
  const details = review.data ?? reviewTargets.map((app) => ({ app, storage: undefined }));
  const reviewContentProps = {
    kind: 'question',
    type: 'danger',
    size: 'md',
    className: 'docker-app-removal',
    onCloseAutoFocus: (event) => {
      const appId = reviewOpener.current?.dataset.dockerAppId;
      if (!reviewOpener.current?.isConnected || reviewOpener.current.disabled || (appId && completedAppIds.current.has(appId))) {
        event.preventDefault();
        section.current?.focus({ preventScroll: true });
      }
    },
  } satisfies ComponentProps<typeof DialogContent>;
  const multiple = reviewTargets.length > 1;
  const ReviewHeading = multiple ? 'h4' : 'h3';
  const count = inventory.data?.apps.reduce((sum, app) => sum + app.containers.length, 0) ?? 0;
  const matching = selectDockerApps(inventory.data?.apps ?? [], filters);
  const targetId = target && matching.find(({ key }) => target === `#${dockerCardId(key)}`)?.key;
  useLayoutEffect(() => {
    if (targetId && target) revealDockerCard(target);
  }, [targetId, target]);

  const reviewContent = (
    <>
      <DialogHeader>
        <DialogTitle>
          {multiple ? (
            `Uninstall ${reviewTargets.length} Docker apps?`
          ) : (
            <>
              Uninstall <span className="docker-app-identifier">{reviewTargets[0]?.name}</span>?
            </>
          )}
        </DialogTitle>
      </DialogHeader>
      {/* biome-ignore lint/a11y/noNoninteractiveTabindex: The details scroll independently and need native keyboard access. */}
      <section className="docker-app-removal-scroll" aria-label="Uninstall details" tabIndex={0}>
        <DialogDescription className="docker-app-removal-summary">
          Removes containers and any data stored only inside them while keeping mounted folders and Docker volumes.
        </DialogDescription>
        <div className="docker-app-review-body" aria-busy={review.isFetching}>
          {review.isError ? (
            <p part="notice" data-level="error" className="workspace-message is-error" role="alert">
              An app could not be inspected. Refresh the review before uninstalling.
            </p>
          ) : null}
          {details.map(({ app, storage }) => (
            <section key={app.id} className="docker-app-reviewed" aria-label={multiple ? app.name : undefined}>
              {multiple ? <h3 className="docker-app-identifier">{app.name}</h3> : null}
              <ReviewHeading>Containers to remove</ReviewHeading>
              <ul className="docker-app-review-list">
                {app.containers.map((container) => (
                  <li key={container.id}>
                    <span className="docker-app-identifier">{container.name}</span>
                    <span>{container.state}</span>
                  </li>
                ))}
              </ul>
              <ReviewHeading>Storage retained</ReviewHeading>
              <div className="docker-review-storage">
                {storage ? (
                  storage.length ? (
                    <ul className="docker-app-storage-list">
                      {storage.map((mount) => (
                        <li key={`${mount.type}:${mount.name}:${mount.destination}`}>
                          <span>{mount.type === 'bind' ? 'Folder' : 'Volume'}</span>
                          <code className="docker-app-identifier">{mount.name}</code>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p>No persistent storage mounts were detected.</p>
                  )
                ) : (
                  <output>{review.isError ? 'Storage details unavailable.' : 'Checking storage…'}</output>
                )}
              </div>
              {app.unavailableReason ? (
                <p part="notice" data-level="error" role="alert" className="workspace-message">
                  {app.unavailableReason}
                </p>
              ) : null}
            </section>
          ))}
        </div>
      </section>
      <DialogFooter>
        <Button type="button" variant="outline" data-confirmation-cancel onClick={closeReview}>
          Cancel
        </Button>
        {review.isError ? (
          <Button onClick={() => review.refetch()} disabled={review.isFetching}>
            Refresh review
          </Button>
        ) : null}
        <Button
          intent="danger"
          disabled={
            !review.data?.length ||
            review.isError ||
            review.isFetching ||
            review.data.some(({ app }) => !app.removable || pendingUninstalls.has(app.id))
          }
          onClick={() => {
            if (!review.data) return;
            uninstall.mutate(review.data);
            const submitted = new Set(review.data.map(({ app }) => app.id));
            setSelectedIds((ids) => ids.filter((id) => !submitted.has(id)));
            closeReview();
          }}
        >
          {multiple ? `Uninstall ${reviewTargets.length} apps` : 'Uninstall app'}
        </Button>
      </DialogFooter>
    </>
  );

  return (
    <section ref={section} className="docker-apps-section" aria-labelledby="docker-apps-title" tabIndex={-1} data-dialog-focus-fallback>
      <header className="docker-apps-heading">
        <div>
          <h2 id="docker-apps-title">Docker apps</h2>
        </div>
        <div className="docker-apps-heading-actions">
          {inventory.data?.apps.length ? (
            <Button
              aria-pressed={selecting}
              onClick={() => {
                setSelecting(!selecting);
                setSelectedIds([]);
              }}
            >
              {selecting ? 'Cancel' : 'Select'}
            </Button>
          ) : null}
          {selecting && inventory.data?.apps.length ? (
            <Button className="docker-uninstall" onClick={(event) => openReview(selectedApps, event.currentTarget)} disabled={!selectedApps.length}>
              <IconTrash size={18} aria-hidden="true" />
              <span className="orbis-control-label">Uninstall selected{selectedApps.length ? ` (${selectedApps.length})` : ''}</span>
            </Button>
          ) : null}
          <Button onClick={refreshInventory} disabled={refreshing} aria-busy={refreshing}>
            <IconRefresh className={refreshing ? 'docker-busy' : undefined} size={18} aria-hidden="true" /> Refresh
          </Button>
        </div>
      </header>
      {inventory.isPending ? (
        <output className="docker-inventory-pending">
          <span className="visually-hidden">Checking Docker apps…</span>
        </output>
      ) : null}
      {inventory.isError && !inventory.isFetching ? (
        <p part="notice" data-level="error" className="workspace-message is-error" role="alert">
          Docker apps could not be loaded. Refresh to try again.
        </p>
      ) : null}
      {inventory.data ? (
        <>
          <p className="docker-apps-count">
            {matching.length} of {inventory.data.apps.length} apps · {count} {count === 1 ? 'container' : 'containers'}
          </p>
          {inventory.data.apps.length === 0 ? (
            <p className="docker-apps-empty">No additional Docker apps found.</p>
          ) : (
            <>
              {matching.length === 0 ? <p className="docker-apps-empty">No Docker apps match these filters.</p> : null}
              <ul className="docker-apps-grid">
                {matching.map(({ entry: app }) => (
                  <li key={app.id} id={dockerCardId(app.id)} className="docker-app-card" tabIndex={targetId === app.id ? -1 : undefined}>
                    <span className="docker-app-icon">
                      <IconBrandDocker size={28} stroke={1.5} aria-hidden="true" />
                    </span>
                    <div className="docker-app-copy">
                      <h3>{app.name}</h3>
                      <p>
                        <span className="docker-card-status" data-running={app.running > 0}>
                          {dockerStatus(app)}
                        </span>
                        {app.containers.length > 1 ? ` · ${app.containers.length} containers` : null}
                      </p>
                      {app.source === 'runtipi' ? <p className="docker-app-origin">Runtipi configuration not imported</p> : null}
                    </div>
                    {user.operator && app.powerKey ? <DockerPower key={app.powerKey} app={app} disabled={pendingUninstalls.has(app.id)} /> : null}
                    <div className="docker-app-card-actions">
                      {selecting ? (
                        <label className="docker-app-select">
                          <input
                            type="checkbox"
                            aria-label={`Select ${app.name}`}
                            checked={checkedApps.has(app.id)}
                            disabled={!app.removable || pendingUninstalls.has(app.id)}
                            onChange={(event) => {
                              const checked = event.currentTarget.checked;
                              setSelectedIds((ids) => (checked ? [...ids, app.id] : ids.filter((id) => id !== app.id)));
                            }}
                          />
                          <span className="orbis-control-label">Select</span>
                        </label>
                      ) : (
                        <div className="docker-app-actions">
                          {addressesOf(app, access).map(({ urn, port, launchUrl }, _, all) => (
                            <Button
                              key={launchUrl}
                              disabled={pendingUninstalls.has(app.id)}
                              aria-label={`Open ${app.name} at ${launchUrl}`}
                              onClick={() => openApp({ urn, name: app.name, launchUrl })}
                            >
                              <span className="orbis-control-label">{all.length === 1 ? 'Open' : `Open ${port}`}</span>
                            </Button>
                          ))}
                          {user.operator && app.powerKey ? (
                            <Button
                              aria-label={`Manage ${app.name}`}
                              aria-haspopup="dialog"
                              disabled={pendingUninstalls.has(app.id)}
                              onPointerEnter={dockerManagement.preload}
                              onFocus={dockerManagement.preload}
                              onClick={() => setManagementKey(app.powerKey)}
                            >
                              <span className="orbis-control-label">Manage</span>
                            </Button>
                          ) : null}
                          {user.operator && app.source === 'docker' ? (
                            <Button
                              onPointerEnter={dockerAdoptionDialog.preload}
                              onFocus={dockerAdoptionDialog.preload}
                              onClick={() => setAdoption(app)}
                              aria-haspopup="dialog"
                              aria-label={`Adopt ${app.name}`}
                            >
                              <span className="orbis-control-label">Adopt</span>
                            </Button>
                          ) : null}
                          <Button
                            onPointerEnter={() => warmReview(app.id)}
                            onFocus={() => warmReview(app.id)}
                            onPointerDown={() => warmReview(app.id)}
                            onClick={(event) => openReview([app], event.currentTarget, true)}
                            disabled={pendingUninstalls.has(app.id)}
                            aria-label={`Uninstall ${app.name}`}
                            aria-haspopup="dialog"
                            aria-expanded={showReview && anchoredReview && reviewTargets[0]?.id === app.id}
                            className="docker-uninstall"
                            data-docker-app-id={app.id}
                          >
                            <IconTrash size={18} aria-hidden="true" /> Uninstall
                          </Button>
                        </div>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      ) : null}
      {managing && user.operator ? (
        <Suspense fallback={null}>
          <DockerManagement app={managing} onClose={() => setManagementKey(undefined)} />
        </Suspense>
      ) : null}
      {adoption ? (
        <Suspense fallback={null}>
          <DockerAdoptionDialog key={adoption.id} app={adoption} onClose={() => setAdoption(null)} />
        </Suspense>
      ) : null}
      <Dialog
        open={showReview}
        onOpenChange={(open) => {
          if (!open) closeReview();
        }}
      >
        {anchoredReview ? (
          <AnchoredDialogContent {...reviewContentProps} inPlace={false} anchor={reviewOpener} hideClose>
            {reviewContent}
          </AnchoredDialogContent>
        ) : (
          <DialogContent {...reviewContentProps} restoreFocusTo={reviewOpener}>
            {reviewContent}
          </DialogContent>
        )}
      </Dialog>
    </section>
  );
}
