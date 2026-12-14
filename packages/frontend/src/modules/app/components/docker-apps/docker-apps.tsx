import { usePreparedReview } from '@/components/ui/Dialog/use-prepared-review';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { DockerAdoptionDialog } from './docker-adoption-dialog';
import { useAppContext } from '@/context/app-context';
import { type ComponentProps, useRef, useState } from 'react';
import { useMutation, useMutationState, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconBrandDocker, IconRefresh, IconTrash } from '@tabler/icons-react';
import type { DockerApp, DockerAppRemoval, DockerApps } from '@runtipi/common/schemas';
import toast from 'react-hot-toast';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { useWindowVisible } from '@/desktop/window-visibility';
import { containerTelemetryKey } from '@/desktop/containers';
import './docker-apps.css';
import { selectLibraryApps, type LibraryFilters } from '@/desktop/app-library';

const inventoryKey = ['docker-apps'] as const;
const uninstallKey = ['docker-app-uninstall'] as const;
async function read<T>(url: string, signal: AbortSignal, init?: RequestInit): Promise<T> {
  const response = await dashboardFetch(url, { ...init, credentials: 'include', signal, cache: 'no-store' });
  if (!response.ok) throw new Error('Docker apps could not be loaded. Refresh to try again.');
  return response.json();
}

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

export function DockerAppsSection({ filters = { search: '', category: '', sort: 'az' } }: { filters?: LibraryFilters }) {
  const visible = useWindowVisible();
  const { user } = useAppContext();
  const [adoption, setAdoption] = useState<DockerApp | null>(null);
  const queryClient = useQueryClient();
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [reviewTargets, setReviewTargets] = useState<DockerApp[]>([]);
  const [anchoredReview, setAnchoredReview] = useState(false);
  const section = useRef<HTMLElement>(null);
  const reviewOpener = useRef<HTMLButtonElement>(null);
  const completedAppIds = useRef(new Set<string>());
  const inventory = useQuery({
    queryKey: inventoryKey,
    queryFn: ({ signal }) => read<DockerApps>('/api/docker-apps', signal),
    enabled: visible,
    refetchInterval: 15000,
    refetchIntervalInBackground: false,
    staleTime: 10000,
  });
  const review = useQuery({
    queryKey: ['docker-app-removal', ...reviewTargets.map(({ id }) => id)],
    queryFn: async ({ signal }) => {
      const ids = reviewTargets.map(({ id }) => id);
      if (ids.length === 1 && ids[0]) return [await read<DockerAppRemoval>(`/api/docker-apps/${encodeURIComponent(ids[0])}/uninstall`, signal)];
      const plans: DockerAppRemoval[] = [];
      for (let start = 0; start < ids.length; start += 512) {
        const batch = ids.slice(start, start + 512);
        const reviews = await read<DockerAppRemoval[]>('/api/docker-apps/removal-reviews', signal, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ids: batch }),
        });
        if (reviews.length !== batch.length || reviews.some((review, index) => review.app.id !== batch[index])) throw new Error('Review changed');
        plans.push(...reviews);
      }
      return plans;
    },
    enabled: visible && reviewTargets.length > 0,
    networkMode: 'always',
    staleTime: 0,
    retry: false,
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
      void queryClient.invalidateQueries({ queryKey: inventoryKey });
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
  const showReview = usePreparedReview(reviewTargets.length > 0, !review.isFetching && !review.isPending, reviewOpener, closeReview);
  const reviewContentProps = {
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
  const matching = selectLibraryApps(
    (inventory.data?.apps ?? []).map((entry) => ({ key: entry.id, name: entry.name, entry })),
    filters,
    {},
  );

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
        <div className="docker-app-review-body">
          {review.isError ? (
            <p className="workspace-message is-error" role="alert">
              An app could not be inspected. Refresh the review before uninstalling.
            </p>
          ) : null}
          {review.data?.map(({ app, storage }) => (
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
              {storage.length ? (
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
              )}
              {app.unavailableReason ? (
                <p role="alert" className="workspace-message">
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
          <p>Apps detected outside your Orbis app library.</p>
        </div>
        <div className="docker-apps-heading-actions">
          {inventory.data?.apps.length ? (
            <Button className="docker-uninstall" onClick={(event) => openReview(selectedApps, event.currentTarget)} disabled={!selectedApps.length}>
              <IconTrash size={18} aria-hidden="true" /> Uninstall selected{selectedApps.length ? ` (${selectedApps.length})` : ''}
            </Button>
          ) : null}
          <Button onClick={() => inventory.refetch()} disabled={inventory.isFetching}>
            <IconRefresh size={18} aria-hidden="true" /> Refresh
          </Button>
        </div>
      </header>
      {inventory.isPending ? <output>Checking Docker apps…</output> : null}
      {inventory.isError ? (
        <p className="workspace-message is-error" role="alert">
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
                  <li key={app.id} className="docker-app-card">
                    <span className="docker-app-icon">
                      <IconBrandDocker size={28} stroke={1.5} aria-hidden="true" />
                    </span>
                    <div className="docker-app-copy">
                      <h3>{app.name}</h3>
                      <p>
                        {app.running} running · {app.containers.length} {app.containers.length === 1 ? 'container' : 'containers'}
                      </p>
                      {app.source === 'runtipi' ? <p className="docker-app-origin">Runtipi configuration not imported</p> : null}
                    </div>
                    <div className="docker-app-card-actions">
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
                        Select
                      </label>
                      {user.operator && app.source === 'docker' ? (
                        <Button onClick={() => setAdoption(app)} aria-label={`Adopt ${app.name}`}>
                          Adopt
                        </Button>
                      ) : null}
                      <Button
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
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      ) : null}
      {adoption ? <DockerAdoptionDialog key={adoption.id} app={adoption} onClose={() => setAdoption(null)} /> : null}
      <Dialog
        open={showReview}
        onOpenChange={(open) => {
          if (!open) closeReview();
        }}
      >
        {anchoredReview ? (
          <AnchoredDialogContent {...reviewContentProps} anchor={reviewOpener} hideClose>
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
