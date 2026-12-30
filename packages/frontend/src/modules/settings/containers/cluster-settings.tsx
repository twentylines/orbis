import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { IconDots, IconPlus } from '@tabler/icons-react';
import { ServerMark } from '@/components/server-mark/server-mark';
import { ServerPictureDialog } from '@/components/server-mark/server-picture-dialog';
import { Button } from '@/components/ui/Button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { Grow } from '@/components/ui/Grow/Grow';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { clusterRequest, useCluster, type ClusterServer } from '@/desktop/cluster';
import { useServerStates } from '@/desktop/server-state';
import { WakeServer } from '@/desktop/wake-server';
import { useDesktopDisplay } from '@/desktop/preferences';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useAppContext } from '@/context/app-context';
import { ClusterArrangementSettings, ClusterAssistantSettings, ClusterSharedSettings } from './cluster-group-settings';
import { ClusterSyncSettings } from './cluster-sync-settings';
import { SettingCard, SettingRow } from '../components/setting-rows/setting-rows';
import { SheetCard } from '../components/setting-rows/sheet-rows';
import { useThemed } from '@/modules/themes/theme-box';
import { NearbyVisibility } from '@/components/nearby-servers/nearby-visibility';
import { PairingRequests, PairServer } from './cluster-pairing';
import { authorityRequestGate, requestScope, type PairingRequestScope } from './cluster-pairing-state';
import { powerChoices, type PowerQuestion, powerWords, ServerPowerDialog } from './server-power-dialog';
import './cluster-settings.css';

function ClusterSection({
  id,
  title,
  tab,
  description,
  actions,
  children,
}: {
  id: string;
  title: string;
  tab: string;
  description?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const heading = `cluster-${id}-heading`;
  if (useThemed())
    return (
      <SheetCard heading={heading} title={title} tab={tab} about={description} action={actions}>
        {children}
      </SheetCard>
    );
  return (
    <section className="cluster-settings-section" aria-labelledby={heading}>
      <div className="cluster-settings-heading">
        <div>
          <h2 id={heading}>{title}</h2>
          {description ? <p>{description}</p> : null}
        </div>
        {actions ? <div className="cluster-settings-actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

const pairedWith = (name: string) => `Paired with ${name}.`;

export function ClusterSettings() {
  const visible = useWindowVisible();
  const { user, sessionIdentity } = useAppContext();
  const cluster = useCluster();
  const themed = useThemed();
  const { preferences } = useDesktopDisplay();
  const [pairingOpen, setPairingOpen] = useState(false);
  const [clusterName, setClusterName] = useState(cluster.data?.name ?? '');
  const [picturing, setPicturing] = useState<{ id: string; name: string } | null>(null);
  const [power, setPower] = useState<PowerQuestion | null>(null);
  const authorityRequests = useRef(authorityRequestGate());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState({ text: '', failed: false });
  const [removal, setRemoval] = useState<{ id: string; failed: boolean } | null>(null);
  useEffect(() => {
    setClusterName(cluster.data?.name ?? '');
  }, [cluster.data?.name]);
  const run = async (action: (scope: PairingRequestScope) => Promise<unknown>, success: string) => {
    const scope = requestScope(authorityRequests.current);
    setBusy(true);
    setMessage({ text: '', failed: false });
    try {
      await action(scope);
      if (!scope.current()) return;
      await scope.accept(cluster.refetch(), () => setMessage({ text: success, failed: false }));
    } catch (error) {
      scope.commit(() => {
        const detail = error instanceof Error ? error.message : 'The request failed. Try again.';
        setMessage({ text: detail, failed: true });
      });
    } finally {
      scope.commit(() => setBusy(false));
    }
  };
  const saveCluster = (event: FormEvent) => {
    event.preventDefault();
    const name = clusterName.trim();
    void (cluster.data?.role === 'standalone'
      ? run(() => clusterRequest('/create', 'POST', { name, serverName: preferences.serverName }), '')
      : run(() => clusterRequest('', 'PUT', { name }), ''));
  };
  useLayoutEffect(() => {
    authorityRequests.current.bind({
      sessionIdentity,
      userId: user.id,
      username: user.username,
      operator: user.operator,
      hostId: cluster.data?.localId,
      role: cluster.data?.role,
    });
    setBusy(false);
    setMessage({ text: '', failed: false });
    setRemoval(null);
    return () => {
      authorityRequests.current.invalidate();
    };
  }, [sessionIdentity, user.id, user.username, user.operator, cluster.data?.localId, cluster.data?.role]);
  useEffect(() => {
    if (visible) return;
    authorityRequests.current.invalidate();
    setBusy(false);
  }, [visible]);
  const standalone = cluster.data?.role === 'standalone';
  const canManage = cluster.data?.isMain === true;
  const member = !standalone && !canManage;
  const equal = cluster.data?.arrangement === 'equal';
  const others = cluster.data?.others ?? [];
  const rows: ClusterServer[] = [...(cluster.data?.servers.filter(({ local }) => local) ?? []), ...others];
  /** A managed server hears only from the main one. */
  const known = (server: ClusterServer) => server.local || cluster.data?.role === 'admin' || (server.role === 'admin' && cluster.data?.admin?.apps);
  const states = useServerStates(rows.filter(known));
  const stateOf = (server: ClusterServer) => states[rows.filter(known).indexOf(server)];
  const paired = (name: string) => {
    setPairingOpen(false);
    setMessage({ text: pairedWith(name), failed: false });
    void cluster.refetch();
  };
  const serverToRemove = cluster.data?.servers.find((server) => server.id === removal?.id);
  const leaving = removal?.id === 'membership';
  const askRemoval = (id: string) => setRemoval({ id, failed: false });
  const changesPictures = cluster.data?.role === 'admin';
  const canLeave = member || (canManage && !others.length);

  if (cluster.isPending) return <output className="cluster-settings-state">Loading cluster settings…</output>;
  if (cluster.isError)
    return (
      <div className="cluster-settings-state" role="alert">
        <p>Cluster settings could not be loaded.</p>
        <Button onClick={() => void cluster.refetch()}>Retry</Button>
      </div>
    );
  if (!user.operator)
    return (
      <div className="cluster-settings-state">
        <h2>{cluster.data?.name}</h2>
        <p>An operator account is required to manage this cluster.</p>
      </div>
    );
  return (
    <div className={themed ? 'setting-cards' : 'cluster-settings'}>
      <Grow open={message.text !== ''} step={message.text}>
        <p className="cluster-settings-message" role={message.failed ? 'alert' : 'status'} data-failed={message.failed}>
          {message.text}
        </p>
      </Grow>
      {standalone ? null : (
        <ClusterSection
          id="servers"
          title="Servers"
          tab="Servers"
          actions={
            <>
              {canManage ? (
                <Button type="button" intent="primary" disabled={busy} onClick={() => setPairingOpen(true)}>
                  {themed ? null : <IconPlus size={18} aria-hidden="true" />}
                  Pair a server{themed ? '…' : ''}
                </Button>
              ) : null}
              {canLeave ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button size="icon" variant="outline" className="more-button" aria-label="More for this cluster" disabled={busy}>
                      <IconDots size={18} aria-hidden="true" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem asks onSelect={() => askRemoval('membership')}>
                      Leave cluster
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </>
          }
        >
          <ul {...(themed ? { part: 'list', className: 'sheet-lines' } : { className: 'cluster-servers' })}>
            {rows.map((server) => {
              const name = server.local ? preferences.serverName : server.name;
              const state = server.local ? undefined : stateOf(server);
              const change = () => setPicturing({ id: server.id, name });
              return (
                <li part={themed ? undefined : 'card'} key={server.id} data-arrived={message.text === pairedWith(server.name) || undefined}>
                  {changesPictures ? (
                    <button
                      type="button"
                      className={themed ? 'sheet-line-mark' : 'cluster-server-picture'}
                      aria-label={`Change the picture of ${name}`}
                      onClick={change}
                    >
                      <ServerMark id={server.id} />
                    </button>
                  ) : (
                    <span className={themed ? 'sheet-line-mark' : 'cluster-server-picture'}>
                      <ServerMark id={server.id} />
                    </span>
                  )}
                  <div className={themed ? 'sheet-line-words' : 'cluster-server-copy'}>
                    <strong part={themed ? undefined : 'card.title'}>{name}</strong>
                    <span data-state={state?.label === 'Suspended' ? undefined : state?.kind}>
                      {server.local ? 'This server' : (state?.label ?? 'Paired')}
                    </span>
                    {server.local || !server.url ? null : <span>{server.url.replace(/^https?:\/\//i, '')}</span>}
                  </div>
                  {server.local ? null : <WakeServer id={server.id} name={name} suspended={state?.label === 'Suspended'} />}
                  {server.local || !(changesPictures || server.url) ? null : (
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button size="icon" variant="ghost" className="more-button" aria-label={`More for ${name}`} disabled={busy}>
                          <IconDots size={18} aria-hidden="true" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {server.url ? (
                          <DropdownMenuItem asChild>
                            <a href={server.url} target="_blank" rel="noreferrer">
                              Open {name}
                            </a>
                          </DropdownMenuItem>
                        ) : null}
                        {changesPictures ? (
                          <DropdownMenuItem asks onSelect={change}>
                            Change picture
                          </DropdownMenuItem>
                        ) : null}
                        {changesPictures && state?.kind === 'online'
                          ? powerChoices.map((action) => (
                              <DropdownMenuItem asks key={action} onSelect={() => setPower({ id: server.id, name, action })}>
                                {powerWords[action].verb}
                              </DropdownMenuItem>
                            ))
                          : null}
                        {canManage ? (
                          <DropdownMenuItem asks onSelect={() => askRemoval(server.id)}>
                            Remove
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  )}
                </li>
              );
            })}
          </ul>
        </ClusterSection>
      )}
      <ServerPowerDialog order={power} onClose={() => setPower(null)} />
      <ServerPictureDialog server={picturing} onClose={() => setPicturing(null)} />
      <Dialog open={canManage && pairingOpen} onOpenChange={setPairingOpen}>
        <PressedDialogContent size="sm" className="cluster-pair-dialog">
          <DialogHeader>
            <DialogTitle>Pair a server</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            This server can then manage its apps and update it. Anyone signed in there can see the names and addresses of the apps here.
          </DialogDescription>
          <PairServer onClose={() => setPairingOpen(false)} onPaired={paired} />
        </PressedDialogContent>
      </Dialog>
      {cluster.data && others.length && (canManage || equal) ? (
        <ClusterArrangementSettings cluster={cluster.data} localName={preferences.serverName} />
      ) : null}
      {others.length ? (
        <ClusterSection
          id="assistant"
          title="Orbis Agent"
          tab="Agent"
          description="What the agent of another server may do here. Repairs and root commands always ask you first."
        >
          <ClusterAssistantSettings others={others} />
        </ClusterSection>
      ) : null}
      {equal ? <ClusterSharedSettings separate={cluster.data?.separate} /> : <ClusterSyncSettings />}
      <SettingCard id="cluster-group-heading" title={standalone ? 'New cluster' : 'This cluster'} tab="Servers">
        {member ? null : (
          <SettingRow label="Name" htmlFor="cluster-name" detail={standalone ? 'Manage several servers from this one' : undefined} field>
            <form className="cluster-settings-name" onSubmit={saveCluster}>
              <input
                id="cluster-name"
                part="field"
                className="form-control"
                aria-label="Cluster name"
                disabled={busy}
                value={clusterName}
                onChange={(event) => setClusterName(event.target.value)}
                maxLength={60}
                required
                autoComplete="off"
                placeholder="My homelab"
              />
              <Button
                type="submit"
                disabled={busy || !clusterName.trim() || (canManage && clusterName.trim() === cluster.data?.name)}
                variant={canManage ? 'outline' : 'default'}
                intent={canManage ? undefined : 'primary'}
              >
                {canManage ? 'Rename' : 'Create'}
              </Button>
            </form>
          </SettingRow>
        )}
        <NearbyVisibility disabled={busy} />
      </SettingCard>
      {cluster.data?.role === 'standalone' ? (
        <ClusterSection
          id="join"
          title="Join another server"
          tab="Servers"
          description="Choose Pair a server on the other one. Its request shows up here."
        >
          <PairingRequests onPaired={paired} />
        </ClusterSection>
      ) : null}
      <Dialog
        open={removal !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setRemoval(null);
        }}
      >
        <PressedDialogContent
          kind="question"
          data-destructive
          busy={busy}
          size="sm"
          className="cluster-remove-dialog"
          onFocusCapture={(event) => {
            const target = event.target;
            if (target instanceof HTMLElement && target.matches(':focus-visible'))
              target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
          }}
        >
          <DialogHeader>
            <DialogTitle>{leaving ? 'Leave this cluster?' : `Remove ${serverToRemove?.name ?? 'server'}?`}</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            {leaving
              ? member
                ? `${cluster.data?.admin?.name ?? 'The main server'} can no longer manage this server. Your apps and data stay here.`
                : 'This server will stand alone again, so another one can manage it. Your apps and data stay here.'
              : 'This server can no longer manage it. Its apps and data stay there.'}
          </DialogDescription>
          {removal?.failed ? (
            <div className="cluster-remove-recovery" role="alert">
              <p>
                {serverToRemove?.name ?? 'The server'} did not answer. If you forget it, it still trusts this server until you leave the cluster
                there.
              </p>
              <Button
                intent="danger"
                disabled={busy}
                onClick={() =>
                  void run(
                    (scope) =>
                      scope.accept(clusterRequest(`/servers/${encodeURIComponent(removal.id)}?forget=true`, 'DELETE'), () => setRemoval(null)),
                    'Server forgotten.',
                  )
                }
              >
                Forget it
              </Button>
            </div>
          ) : null}
          <DialogFooter>
            <Button data-cancel variant="outline" disabled={busy} onClick={() => setRemoval(null)}>
              Cancel
            </Button>
            <Button
              intent="danger"
              disabled={busy}
              onClick={() =>
                void run(
                  async (scope) => {
                    try {
                      await clusterRequest(leaving ? '/membership' : `/servers/${encodeURIComponent(removal?.id ?? '')}`, 'DELETE');
                    } catch (error) {
                      if (removal && !leaving) scope.commit(() => setRemoval({ ...removal, failed: true }));
                      throw error;
                    }
                    scope.commit(() => setRemoval(null));
                  },
                  leaving ? 'Left the cluster.' : 'Server removed.',
                )
              }
            >
              {leaving ? 'Leave' : 'Remove'}
            </Button>
          </DialogFooter>
        </PressedDialogContent>
      </Dialog>
    </div>
  );
}
