import { IconPower, IconServer } from '@tabler/icons-react';
import { keepPreviousData, type Query, useMutation, useQueries, useQueryClient } from '@tanstack/react-query';
import { useRef, useState } from 'react';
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
import { command, names, type PairedUpdates } from './paired-updates';
import { UpdateDownloadButton } from './update-download-button';

type Work = { packages: PackageUpdateStatus; restart: ServerRestartStatus };
type Review = { server: ClusterServer; review: PackageReview };
type Asked = { what: 'update' | 'setup' | 'restart'; ids: string[] };

const workKey = ({ id, pairing }: ClusterServer) => ['cluster-server', id, 'system-work', pairing];
const packagesKey = ({ id, pairing }: ClusterServer) => ['cluster-server', id, 'system-packages', pairing];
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
export function usePairedSystems({ orbis }: PairedUpdates) {
  const visible = useWindowVisible();
  const { user } = useAppContext();
  const queryClient = useQueryClient();
  const works = useQueries({
    queries: orbis.map(({ server, state }) => ({
      queryKey: workKey(server),
      queryFn: async (): Promise<Work> => {
        const [packages, restart] = await Promise.all([
          command<PackageUpdateStatus>(server.id, 'packages-job'),
          command<ServerRestartStatus>(server.id, 'restart-status'),
        ]);
        return { packages, restart };
      },
      enabled: visible && user.operator === true && state.kind === 'online',
      refetchInterval: ({ state }: Query<Work>) => (isBusy(state.data) || isRestarting(state.data) ? 3000 : 30_000),
      refetchIntervalInBackground: false,
      staleTime: 2000,
      retry: false,
    })),
  });
  const inventories = useQueries({
    queries: orbis.map(({ server, state }, index) => {
      const work = works[index]?.data;
      const job = work?.packages.job;
      return {
        // What a finished job changed is read again.
        queryKey: [...packagesKey(server), job && !isBusy(work) ? job.id : undefined],
        queryFn: () => command<HostPackageInventory>(server.id, 'packages'),
        enabled: visible && user.operator === true && state.kind === 'online' && Boolean(work) && !isBusy(work),
        placeholderData: keepPreviousData,
        staleTime: 5 * 60_000,
        refetchOnWindowFocus: false,
        retry: false,
      };
    }),
  });
  const systems = orbis.map(({ server, state, fit }, index) => {
    const work = works[index];
    const packages = inventories[index];
    const inventory = packages?.data;
    const job = work?.data?.packages.job;
    const busy = isBusy(work?.data);
    const restarting = isRestarting(work?.data);
    const old = [work?.error, packages?.error].some((error) => /Unsupported cluster command/.test(error?.message ?? ''));
    const failed = job?.kind !== 'refresh' && (job?.state === 'failed' || job?.state === 'interrupted') ? job : undefined;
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
              ? [
                  inventory?.operatingSystem?.trim(),
                  setup
                    ? 'System updates are off'
                    : waiting
                      ? `${count(waiting)}${deferred ? ', not all ready yet' : ''}`
                      : needsRestart
                        ? 'Restart to finish installing updates'
                        : known
                          ? inventory.deferredPackageCount
                            ? 'Updates deferred'
                            : 'Up to date'
                          : undefined,
                ]
                  .filter(Boolean)
                  .join(' · ')
              : 'Checking';
    const output = busy ? job?.output?.text.trimEnd() : undefined;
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
                ? 'Check for updates to see which are ready.'
                : work?.data?.restart.job?.state === 'failed'
                  ? 'The restart did not start.'
                  : undefined));
    return {
      server,
      text,
      detail: output?.slice(Math.max(output.lastIndexOf('\n'), output.lastIndexOf('\r')) + 1).trim(),
      problem,
      busy: busy || restarting,
      ready: Boolean(able && waiting && !deferred),
      setup: able ? setup : undefined,
      restart: Boolean(able && !waiting && needsRestart && work?.data?.restart.available),
      refreshable: able,
      count: waiting,
      selection: whole ? { fullUpgradeCount: waiting, packages: inventory?.packages ?? [] } : packagesReady,
      packages: packagesReady,
    };
  });
  return {
    systems,
    available: systems.filter(({ ready }) => ready).length,
    /** Lets every server ask its own package sources. */
    check: () =>
      Promise.allSettled(
        systems
          .filter(({ refreshable }) => refreshable)
          .map(async ({ server }) => {
            await command(server.id, 'packages-refresh');
            await queryClient.invalidateQueries({ queryKey: workKey(server) });
          }),
      ),
  };
}
export type PairedSystems = ReturnType<typeof usePairedSystems>;

export function PairedSystemUpdates({ systems, available }: PairedSystems) {
  const { user } = useAppContext();
  const queryClient = useQueryClient();
  const anchor = useRef<HTMLButtonElement>(null);
  const [asked, setAsked] = useState<Asked>();
  const [reviews, setReviews] = useState<Review[]>([]);
  const run = useMutation({
    meta: { invalidates: false },
    mutationFn: async (work: { server: ClusterServer; start: () => Promise<unknown> }[]) => {
      const answers = await Promise.allSettled(work.map(({ start }) => start()));
      const servers = work.map(({ server }) => server);
      await Promise.all(servers.map((server) => queryClient.invalidateQueries({ queryKey: workKey(server) })));
      const refused = answers.flatMap((answer, index) =>
        answer.status === 'rejected' ? [{ server: servers[index], why: answer.reason instanceof Error ? answer.reason.message : 'No answer.' }] : [],
      );
      for (const { server } of refused) if (server) void queryClient.invalidateQueries({ queryKey: packagesKey(server) });
      if (refused.length) throw new Error(refused.map(({ server, why }) => `${server?.name}: ${why}`).join('\n'));
    },
    onError: (error) => void toast.error(error.message, { duration: 8000 }),
  });
  if (!systems.length || !user.operator) return null;
  const { what = 'update', ids = [] } = asked ?? {};
  const chosen = systems.filter(({ server, ...system }) => ids.includes(server.id) && Boolean(system[what === 'update' ? 'ready' : what]));
  const only = chosen.length === 1 ? chosen[0] : undefined;
  const ask = (button: HTMLButtonElement, what: Asked['what'], ids: string[]) => {
    anchor.current = button;
    setAsked({ what, ids });
  };
  const start = () => {
    setAsked(undefined);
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
  const extras = reviews.flatMap(({ server, review }) => review.extras.map((item) => ({ ...item, server })));
  const title =
    what === 'restart'
      ? `Restart ${only?.server.name}?`
      : what === 'setup'
        ? `Turn on system updates on ${only?.server.name}?`
        : only
          ? `Install ${count(only.count)} on ${only.server.name}?`
          : `Install updates on ${names(chosen.map(({ server }) => server))}?`;
  return (
    <section part="card" className="desktop-updates-card desktop-updates-servers" aria-labelledby="paired-systems-title">
      <div className="desktop-updates-card-head">
        <h2 part="card.title" id="paired-systems-title">
          System updates on your other servers
        </h2>
        {available > 1 ? (
          <button
            part="button"
            type="button"
            className="desktop-update-action"
            aria-haspopup="dialog"
            disabled={run.isPending}
            onClick={(event) =>
              ask(
                event.currentTarget,
                'update',
                systems.filter(({ ready }) => ready).map(({ server }) => server.id),
              )
            }
          >
            Update all
          </button>
        ) : null}
      </div>
      <ul part="list" className="desktop-updates-app-list">
        {systems.map(({ server, text, detail, problem, busy, ready, setup, restart }) => {
          const starting = run.isPending && run.variables.some((one) => one.server.id === server.id);
          return (
            <li part="list.item" className="desktop-update-app" key={server.id} {...(busy ? { 'data-status': 'busy' } : undefined)}>
              <span className="desktop-update-app-info">
                <span className="desktop-update-server" part="list.item.icon">
                  <IconServer size={22} stroke={1.6} aria-hidden="true" />
                </span>
                <span>
                  <strong part="list.item.label">{server.name}</strong>
                  <small part="list.item.detail">{text}</small>
                  {detail ? <small className="desktop-update-line">{detail}</small> : null}
                  {problem ? <small className="desktop-update-problem">{problem}</small> : null}
                </span>
              </span>
              {restart && !starting ? (
                <button
                  part="button"
                  type="button"
                  className="desktop-update-action"
                  aria-label={`Restart ${server.name}`}
                  aria-haspopup="dialog"
                  onClick={(event) => ask(event.currentTarget, 'restart', [server.id])}
                >
                  <IconPower part="button.icon" size={17} aria-hidden="true" />
                  <span part="button.label" className="orbis-control-label">
                    Restart
                  </span>
                </button>
              ) : ready || setup || busy || starting ? (
                <UpdateDownloadButton
                  busy={busy || starting}
                  aria-label={
                    busy || starting ? `${server.name}: ${text}` : `${setup ? 'Turn on system updates' : 'Update the system'} on ${server.name}`
                  }
                  aria-disabled={busy || starting || undefined}
                  aria-haspopup="dialog"
                  aria-expanded={ids.includes(server.id)}
                  onClick={(event) => {
                    if (!busy && !run.isPending) ask(event.currentTarget, setup ? 'setup' : 'update', [server.id]);
                  }}
                />
              ) : null}
            </li>
          );
        })}
      </ul>
      <Dialog open={asked !== undefined && chosen.length > 0} onOpenChange={(open) => !open && setAsked(undefined)}>
        <AnchoredDialogContent
          action
          alignChoices={what === 'update'}
          size={what === 'update' ? 'md' : 'sm'}
          anchor={anchor}
          className={what === 'update' ? 'app-form-confirm' : undefined}
          data-action-tint={what === 'restart' ? 'warning' : undefined}
        >
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            {what === 'restart'
              ? 'Its apps go offline meanwhile.'
              : what === 'setup'
                ? `Installs ${only?.setup?.join(', ')} and what they need.`
                : 'Services may restart. You choose when to reboot. Package changes can’t be undone automatically.'}
          </DialogDescription>
          <ActionConfirmationChoices
            cancelLabel="Cancel"
            confirmLabel={what === 'restart' ? 'Restart' : what === 'setup' ? 'Install' : 'Install updates'}
            onCancel={() => setAsked(undefined)}
            onConfirm={start}
          />
          {what === 'update' ? (
            <DialogSection className="app-form-fields">
              <ul part="list" className="package-extras">
                {only
                  ? only.packages.map(({ name, candidateVersion }) => (
                      <li part="list.item" key={name}>
                        <strong part="list.item.label">{name}</strong>
                        <code part="list.item.detail">{candidateVersion}</code>
                      </li>
                    ))
                  : chosen.map(({ server, count: number }) => (
                      <li part="list.item" key={server.id}>
                        <strong part="list.item.label">{server.name}</strong>
                        <span part="list.item.detail">{count(number)}</span>
                      </li>
                    ))}
              </ul>
            </DialogSection>
          ) : null}
        </AnchoredDialogContent>
      </Dialog>
      <Dialog open={reviews.length > 0 && !run.isPending} onOpenChange={(open) => !open && setReviews([])}>
        <AnchoredDialogContent action alignChoices size="md" anchor={anchor} className="app-form-confirm">
          <DialogHeader>
            <DialogTitle>Include required packages?</DialogTitle>
          </DialogHeader>
          <DialogDescription>The updates on {names(reviews.map(({ server }) => server))} need these as well.</DialogDescription>
          <ActionConfirmationChoices
            cancelLabel="Cancel"
            confirmLabel="Include and update"
            onCancel={() => setReviews([])}
            onConfirm={() => {
              setReviews([]);
              run.mutate(reviews.map(({ server, review }) => ({ server, start: () => applyPackageUpdate(review, requestOf(server)) })));
            }}
          />
          <DialogSection className="app-form-fields">
            <ul part="list" className="package-extras">
              {extras.map(({ server, action, name, candidateVersion }) => (
                <li part="list.item" key={`${server.id}/${name}`}>
                  <span part="list.item.label">
                    {action === 'install' ? 'Install' : 'Upgrade'} <strong>{name}</strong>
                    {reviews.length > 1 ? ` on ${server.name}` : ''}
                  </span>
                  <code part="list.item.detail">{candidateVersion}</code>
                </li>
              ))}
            </ul>
          </DialogSection>
        </AnchoredDialogContent>
      </Dialog>
    </section>
  );
}
