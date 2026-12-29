import { IconPower } from '@tabler/icons-react';
import { keepPreviousData, type Query, type QueryClient, useMutation, useQueries, useQueryClient } from '@tanstack/react-query';
import { AnimatePresence } from 'framer-motion';
import { type RefObject, useRef, useState } from 'react';
import toast from 'react-hot-toast';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogSection, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { useAppContext } from '@/context/app-context';
import type { ClusterServer } from '@/desktop/cluster';
import type { HostPackageInventory } from '@/desktop/host-package-inventory';
import type { PackageUpdateStatus, ServerRestartStatus } from '@/desktop/host-update-watch';
import { useWindowVisible } from '@/desktop/window-visibility';
import {
  applyPackageUpdate,
  type PackageReview,
  type PackageUpdateRequest,
  packageRestartRequired,
  packageUpdateLimit,
  startPackageUpdate,
} from '../package-updates';
import { OperatingSystemArtwork } from './operating-system-artwork';
import { PackagePages } from './package-pages';
import { command, type PairedUpdates, refuse } from './paired-updates';
import { SystemUpdateActivity, SystemUpdateProgress } from './system-update-progress';
import { UpdateDownloadButton } from './update-download-button';
import { type Elsewhere, listed, UpdateQuestion, waitsToo } from './update-question';

const systemsName = 'orbis-server-systems-v1';
/** What a server runs on cannot be read while its packages change or Orbis restarts there, so the last answer stays. */
let knownSystems: Record<string, string> | undefined;
export function rememberedSystem(id: string, name: string | undefined) {
  try {
    knownSystems ??= JSON.parse(localStorage.getItem(systemsName) ?? '{}') as Record<string, string>;
    if (name && knownSystems[id] !== name) {
      knownSystems[id] = name;
      localStorage.setItem(systemsName, JSON.stringify(knownSystems));
    }
  } catch {
    knownSystems ??= {};
  }
  const known = knownSystems[id];
  return name || (typeof known === 'string' ? known : undefined);
}

type Work = { packages: PackageUpdateStatus; restart: ServerRestartStatus };
type Review = { server: ClusterServer; review: PackageReview };
type What = 'update' | 'setup' | 'restart';

const workKey = ({ id, pairing }: ClusterServer) => ['cluster-server', id, 'system-work', pairing];
const packagesKey = ({ id, pairing }: ClusterServer) => ['cluster-server', id, 'system-packages', pairing];
const workQuery = (server: ClusterServer) => ({
  queryKey: workKey(server),
  queryFn: async (): Promise<Work> => {
    const [packages, restart] = await Promise.all([
      command<PackageUpdateStatus>(server.id, 'packages-job'),
      command<ServerRestartStatus>(server.id, 'restart-status'),
    ]);
    return { packages, restart };
  },
  staleTime: 2000,
  retry: false,
});
/** What a finished job changed is read again. */
const packagesQuery = (server: ClusterServer, work?: Work) => {
  const job = work?.packages.job;
  return {
    queryKey: [...packagesKey(server), job && !isBusy(work) ? job.id : undefined],
    queryFn: () => command<HostPackageInventory>(server.id, 'packages'),
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  };
};
const requestOf =
  ({ id }: ClusterServer): PackageUpdateRequest =>
  (path, body) =>
    command(id, path.replace('/', '-'), body);
const isBusy = (work?: Work) => ['queued', 'running'].includes(work?.packages.job?.state ?? '');
/** A server that restarts is quiet for some minutes. */
const isRestarting = (work?: Work) => work?.restart.job?.state === 'restarting' && Date.now() / 1000 - work.restart.job.createdAt < 15 * 60;
const count = (number: number) => `${number} ${number === 1 ? 'update' : 'updates'}`;
const working = { refresh: 'Checking for updates', setup: 'Installing update tools', 'smart-tools': 'Installing drive tools' };

/** The operating systems of the other servers. */
export function usePairedSystems({ orbis }: Pick<PairedUpdates, 'orbis'>) {
  const visible = useWindowVisible();
  const { user } = useAppContext();
  const works = useQueries({
    queries: orbis.map(({ server, state }) => ({
      ...workQuery(server),
      enabled: visible && user.operator === true && state.kind === 'online',
      refetchInterval: ({ state }: Query<Work>) => (isBusy(state.data) || isRestarting(state.data) ? 3000 : 30_000),
      refetchIntervalInBackground: false,
    })),
  });
  const inventories = useQueries({
    queries: orbis.map(({ server, state }, index) => {
      const work = works[index]?.data;
      return {
        ...packagesQuery(server, work),
        enabled: visible && user.operator === true && state.kind === 'online' && Boolean(work) && !isBusy(work),
        placeholderData: keepPreviousData,
      };
    }),
  });
  return orbis.map(({ server, state, fit }, index) => {
    const work = works[index];
    const packages = inventories[index];
    const inventory = packages?.data;
    const job = work?.data?.packages.job;
    const busy = isBusy(work?.data);
    const restarting = isRestarting(work?.data);
    const old = [work?.error, packages?.error].some((error) => /Unsupported cluster command/.test(error?.message ?? ''));
    const failed = job?.kind !== 'refresh' && (job?.state === 'failed' || job?.state === 'interrupted') ? job : undefined;
    const unchecked = job?.kind === 'refresh' && (job.state === 'failed' || job.state === 'interrupted');
    const known = inventory?.available === true && inventory.readiness === 'available';
    const waiting = known ? (inventory.readyPackageCount ?? 0) : 0;
    const whole = inventory?.fullUpgradeOnly === true;
    const deferred = whole && known && Boolean(inventory.deferredPackageCount);
    const packagesReady = inventory?.packages?.filter(({ ready }) => ready === true).slice(0, packageUpdateLimit) ?? [];
    const able = fit && !busy && !restarting && !old && !packages?.isPlaceholderData && (!failed || failed.retryable === true);
    const needsRestart = packageRestartRequired(inventory, work?.data?.restart);
    const setup = inventory?.available === false && inventory.setupPackages?.length ? inventory.setupPackages : undefined;
    const answered = Boolean(inventory) || Boolean(work?.error) || Boolean(packages?.error);
    const text = restarting
      ? 'Restarting'
      : state.kind !== 'online'
        ? state.kind === 'updating'
          ? 'Updating Orbis'
          : state.label
        : old
          ? 'Update Orbis on this server first'
          : busy
            ? (job?.kind && working[job.kind]) || 'Installing system updates'
            : answered
              ? setup
                ? 'System updates are off'
                : waiting
                  ? `${count(waiting)}${deferred ? ', not all ready yet' : ' ready'}`
                  : known
                    ? inventory.deferredPackageCount
                      ? 'Updates deferred'
                      : unchecked
                        ? 'Couldn’t check for updates'
                        : 'Up to date'
                    : ''
              : 'Checking…';
    const problem =
      state.kind !== 'online' || old || busy || restarting
        ? undefined
        : failed
          ? `The last update did not finish. ${failed.message ?? ''}`.trim()
          : (work?.error?.message ??
            packages?.error?.message ??
            (inventory?.available === false && !setup
              ? inventory.reason || 'System updates could not be checked.'
              : inventory?.available && !known
                ? 'Couldn’t check which updates are ready'
                : work?.data?.restart.job?.state === 'failed'
                  ? 'The restart did not start.'
                  : undefined));
    return {
      server,
      os: rememberedSystem(server.id, inventory?.operatingSystem?.trim()),
      checkedAt: unchecked ? undefined : inventory?.checkedAt,
      unchecked,
      text,
      problem,
      failed: Boolean(failed),
      checking: busy && job?.kind === 'refresh',
      busy: busy || restarting,
      job,
      ready: Boolean(able && waiting && !deferred),
      setup: able ? setup : undefined,
      restart: Boolean(able && !waiting && needsRestart && work?.data?.restart.available),
      count: waiting,
      selection: whole ? { fullUpgradeCount: waiting, packages: inventory?.packages ?? [] } : packagesReady,
      packages: inventory?.packages ?? [],
    };
  });
}
export type PairedSystem = ReturnType<typeof usePairedSystems>[number];

const pause = (time: number) => new Promise((done) => setTimeout(done, time));

/** Lets another server ask its own package sources, and reads what it found. */
export async function refreshPairedSystem(queryClient: QueryClient, server: ClusterServer, until: number) {
  const readWork = () => queryClient.fetchQuery({ ...workQuery(server), staleTime: 0 });
  let work = await readWork();
  if (!isBusy(work)) {
    // A server that manages its packages itself refuses. Its list is still read again.
    await command(server.id, 'packages-refresh').catch(() => undefined);
    work = await readWork();
  }
  while (isBusy(work) && Date.now() < until) {
    await pause(1500);
    work = await readWork();
  }
  if (!isBusy(work)) await queryClient.fetchQuery({ ...packagesQuery(server, work), staleTime: 0 });
}

/** Starts work on the systems of other servers and asks again where more packages are needed. */
export function usePairedSystemWork() {
  const queryClient = useQueryClient();
  const anchor = useRef<HTMLElement | null>(null);
  const [reviews, setReviews] = useState<Review[]>([]);
  const run = useMutation({
    meta: { invalidates: false },
    mutationFn: async (work: { server: ClusterServer; start: () => Promise<unknown> }[]) => {
      const answers = await Promise.allSettled(work.map(({ start }) => start()));
      await Promise.all(work.map(({ server }) => queryClient.invalidateQueries({ queryKey: workKey(server) })));
      for (const [index, { server }] of work.entries())
        if (answers[index]?.status === 'rejected') void queryClient.invalidateQueries({ queryKey: packagesKey(server) });
      refuse(answers, work);
    },
    onError: (error) => void toast.error(error.message, { duration: 8000 }),
  });
  const start = (what: What, chosen: PairedSystem[], button: HTMLElement | null) => {
    anchor.current = button;
    run.mutate(
      chosen.map(({ server, selection }) => ({
        server,
        start: async () => {
          if (what === 'setup') return command(server.id, 'packages-setup');
          if (what === 'restart') {
            const { planId } = await command<{ planId: string }>(server.id, 'restart-plan');
            return command(server.id, 'restart-apply', { planId });
          }
          const result = await startPackageUpdate(selection, requestOf(server));
          if ('extras' in result) setReviews((before) => [...before.filter((one) => one.server.id !== server.id), { server, review: result }]);
        },
      })),
    );
  };
  const include = () => {
    setReviews([]);
    run.mutate(reviews.map(({ server, review }) => ({ server, start: () => applyPackageUpdate(review, requestOf(server)) })));
  };
  return { anchor, pending: run.isPending, start, include, reviews: run.isPending ? [] : reviews, forget: () => setReviews([]) };
}
export type PairedSystemWork = ReturnType<typeof usePairedSystemWork>;

export function PairedPackageReview({ anchor, reviews, include, forget }: PairedSystemWork) {
  return (
    <Dialog open={reviews.length > 0} onOpenChange={(open) => !open && forget()}>
      <AnchoredDialogContent action alignChoices size="md" anchor={anchor} className="app-form-confirm">
        <DialogHeader>
          <DialogTitle>Include required packages?</DialogTitle>
        </DialogHeader>
        <DialogDescription>The updates on {listed(reviews.map(({ server }) => server.name))} need these as well.</DialogDescription>
        <ActionConfirmationChoices cancelLabel="Cancel" confirmLabel="Include and update" onCancel={forget} onConfirm={include} />
        <DialogSection className="app-form-fields">
          <ul part="list" className="package-extras">
            {reviews.flatMap(({ server, review }) =>
              review.extras.map(({ action, name, candidateVersion }) => (
                <li part="list.item" key={`${server.id}/${name}`}>
                  <span part="list.item.label">
                    {action === 'install' ? 'Install' : 'Upgrade'} <strong>{name}</strong>
                    {reviews.length > 1 ? ` on ${server.name}` : ''}
                  </span>
                  <code part="list.item.detail">{candidateVersion}</code>
                </li>
              )),
            )}
          </ul>
        </DialogSection>
      </AnchoredDialogContent>
    </Dialog>
  );
}

const noWayBack = 'Services may restart. You choose when to reboot. Package changes can’t be undone automatically.';

/** The operating system of another server, in the place where this page shows its own. */
export function PairedSystemCard({
  system,
  work,
  elsewhere,
}: {
  system: PairedSystem;
  work: PairedSystemWork;
  /** `run` starts it on every server that waits, also on this one. */
  elsewhere?: { names: string[]; run: (button: HTMLElement | null) => void };
}) {
  const update = useRef<HTMLButtonElement>(null);
  const restart = useRef<HTMLButtonElement>(null);
  const [asked, setAsked] = useState<What>();
  const { server, os, checkedAt, text, problem, busy, job, ready, setup, packages, count: number } = system;
  const close = () => setAsked(undefined);
  const go = (what: What, button: RefObject<HTMLButtonElement | null>) => {
    close();
    work.start(what, [system], button.current);
  };
  const past = job?.kind === 'refresh' ? job.lastUpdate : job;
  const operation = job && job.kind !== 'refresh' && job.state !== 'complete' ? job : undefined;
  const shared: Elsewhere | undefined = elsewhere?.names.length
    ? {
        names: elsewhere.names,
        run: () => {
          close();
          elsewhere.run(update.current);
        },
      }
    : undefined;
  return (
    <section part="card" className="desktop-updates-card desktop-updates-host" aria-label="Operating system">
      <PackagePages
        fullUpgrade
        available={packages.length > 0 && !busy}
        history={past?.state === 'complete' && past.kind !== 'smart-tools' ? <SystemUpdateProgress job={past} /> : null}
        renderPackages={(lastUpdate, log) => (
          <>
            <div className="package-guidance">{lastUpdate}</div>
            {log}
            <ul part="list" className="desktop-host-package-list" aria-label={`System updates of ${server.name}`}>
              {packages.map((item) => (
                <li part="list.item" className="desktop-host-package" key={item.name}>
                  <div className="desktop-host-package-title">
                    <strong part="list.item.label">{item.name}</strong>
                    {item.security ? (
                      <span part="status" data-level="warning">
                        Security
                      </span>
                    ) : null}
                    {item.ready === false ? <span part="status">Deferred</span> : null}
                  </div>
                  <p part="list.item.detail" className="desktop-host-package-versions">
                    <code>{item.installedVersion}</code>
                    <span aria-hidden="true">→</span>
                    <code>{item.candidateVersion}</code>
                  </p>
                </li>
              ))}
            </ul>
          </>
        )}
        renderOverview={(details, expanded) => (
          <>
            <div className="desktop-updates-product">
              <OperatingSystemArtwork name={os ?? ''} />
              <div className="desktop-updates-card-head desktop-updates-product-head">
                <h2 part="card.title" className="package-switch" aria-label={expanded ? 'Package details' : 'Operating system'}>
                  <span aria-hidden={expanded}>Operating system</span>
                  <span aria-hidden={!expanded}>Package details</span>
                </h2>
                {os ? <p>{os}</p> : null}
              </div>
              <div className="desktop-updates-product-content" hidden={Boolean(operation && busy)}>
                <div className="desktop-update-summary">
                  <div aria-live="polite">
                    <p>
                      <strong>{text}</strong>
                    </p>
                  </div>
                </div>
                {checkedAt ? (
                  <p className="desktop-os-check-status">
                    Last checked{' '}
                    <time dateTime={checkedAt}>{new Date(checkedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</time>
                  </p>
                ) : null}
              </div>
              <div className="os-actions">
                {details}
                {ready || setup ? (
                  <UpdateDownloadButton
                    ref={update}
                    busy={work.pending}
                    aria-label={setup ? `Turn on system updates on ${server.name}` : `Update the system on ${server.name}`}
                    aria-disabled={work.pending || undefined}
                    aria-haspopup="dialog"
                    aria-expanded={asked === 'update' || asked === 'setup'}
                    onClick={() => {
                      if (!work.pending) setAsked(setup ? 'setup' : 'update');
                    }}
                  />
                ) : null}
              </div>
            </div>
            {system.restart ? (
              <div className="desktop-update-actions desktop-host-update-actions">
                <span>Restart to finish installing updates</span>
                <button
                  ref={restart}
                  part="button"
                  type="button"
                  className="desktop-update-action"
                  aria-label={`Restart ${server.name}`}
                  aria-haspopup="dialog"
                  aria-expanded={asked === 'restart'}
                  disabled={work.pending}
                  onClick={() => setAsked('restart')}
                >
                  <IconPower part="button.icon" size={17} aria-hidden="true" />
                  <span part="button.label" className="orbis-control-label">
                    Restart
                  </span>
                </button>
              </div>
            ) : null}
            {problem ? (
              <p part="notice" data-level="error" className="desktop-update-note" role="alert">
                {problem}
              </p>
            ) : null}
            <AnimatePresence mode="wait">{operation ? <SystemUpdateActivity key={operation.id} job={operation} /> : null}</AnimatePresence>
          </>
        )}
      />
      <UpdateQuestion
        open={asked === 'update' && ready}
        anchor={update}
        title={shared ? `Install ${count(number)}?` : `Install ${count(number)} on ${server.name}?`}
        text={shared ? `${waitsToo(shared.names, 'system updates')} ${noWayBack}` : noWayBack}
        name={server.name}
        elsewhere={shared}
        confirmLabel="Install updates"
        onClose={close}
        onConfirm={() => go('update', update)}
      />
      <UpdateQuestion
        open={asked === 'setup' && Boolean(setup)}
        anchor={update}
        title={`Turn on system updates on ${server.name}?`}
        text={`Installs ${setup?.join(', ')} and what they need.`}
        name={server.name}
        confirmLabel="Install"
        onClose={close}
        onConfirm={() => go('setup', update)}
      />
      <UpdateQuestion
        open={asked === 'restart' && system.restart}
        anchor={restart}
        title={`Restart ${server.name}?`}
        text="Its apps go offline meanwhile."
        name={server.name}
        confirmLabel="Restart"
        onClose={close}
        onConfirm={() => go('restart', restart)}
      />
    </section>
  );
}
