import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { IconPlus, IconServer, IconTrash } from '@tabler/icons-react';
import { Button } from '@/components/ui/Button';
import { Grow } from '@/components/ui/Grow/Grow';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { clusterRequest, useCluster, type ClusterServer } from '@/desktop/cluster';
import { ServerStateLabel, useServerStates, type ServerState } from '@/desktop/server-state';
import { useDesktopDisplay } from '@/desktop/preferences';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useAppContext } from '@/context/app-context';
import { ClusterArrangementSettings, ClusterAssistantSettings } from './cluster-group-settings';
import { ClusterSyncSettings } from './cluster-sync-settings';
import { NearbyVisibility } from '@/components/nearby-servers/nearby-visibility';
import { PairingRequests, PairServer } from './cluster-pairing';
import { authorityRequestGate, requestScope, type PairingRequestScope } from './cluster-pairing-state';
import './cluster-settings.css';

function ClusterSection({ id, title, description, children }: { id: string; title: string; description: ReactNode; children: ReactNode }) {
  const heading = `cluster-${id}-heading`;
  return (
    <section className="cluster-settings-section" aria-labelledby={heading}>
      <div>
        <h2 id={heading}>{title}</h2>
        <p>{description}</p>
      </div>
      {children}
    </section>
  );
}

const pairedWith = (name: string) => `Paired with ${name}.`;
const KnownState = ({ state }: { state: ServerState | undefined }) => (state ? <ServerStateLabel state={state} /> : null);

export function ClusterSettings() {
  const visible = useWindowVisible();
  const { user, sessionIdentity } = useAppContext();
  const cluster = useCluster();
  const { preferences } = useDesktopDisplay();
  const [pairingOpen, setPairingOpen] = useState(false);
  const [clusterName, setClusterName] = useState(cluster.data?.name ?? '');
  const pairTrigger = useRef<HTMLButtonElement>(null);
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
      ? run(() => clusterRequest('/create', 'POST', { name, serverName: preferences.serverName }), 'Cluster created. This server is the admin.')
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
  const closePairing = () => {
    setPairingOpen(false);
    requestAnimationFrame(() => pairTrigger.current?.focus({ preventScroll: true }));
  };
  const paired = (name: string) => {
    setPairingOpen(false);
    setMessage({ text: pairedWith(name), failed: false });
    void cluster.refetch();
  };
  const serverToRemove = cluster.data?.servers.find((server) => server.id === removal?.id);
  const leaving = removal?.id === 'membership';
  const askRemoval = (id: string) => setRemoval({ id, failed: false });
  const leaveButton = (
    <Button type="button" variant="outline" disabled={busy} intent="danger" onClick={() => askRemoval('membership')}>
      Leave cluster
    </Button>
  );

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
    <div className="cluster-settings">
      <Grow open={message.text !== ''} step={message.text}>
        <p className="cluster-settings-message" role={message.failed ? 'alert' : 'status'} data-failed={message.failed}>
          {message.text}
        </p>
      </Grow>
      {standalone ? null : (
        <ClusterSection
          id="servers"
          title="Servers"
          description={
            equal
              ? 'Each server manages the others.'
              : member
                ? `${cluster.data?.admin?.name ?? 'The main server'} manages this server.`
                : 'This server manages the others.'
          }
        >
          <div className="cluster-settings-paired">
            <ul className="cluster-settings-servers">
              {rows.map((server) => (
                <li part="card" key={server.id} data-arrived={message.text === pairedWith(server.name) || undefined}>
                  <IconServer part="card.icon" size={22} aria-hidden="true" />
                  <div>
                    <strong part="card.title">{server.local ? preferences.serverName : server.name}</strong>
                    {server.local ? <span>This server</span> : <KnownState state={stateOf(server)} />}
                    {server.local || !server.url ? null : <span>{server.url.replace(/^https?:\/\//i, '')}</span>}
                  </div>
                  {canManage && !server.local ? (
                    <Button
                      variant="outline"
                      intent="danger"
                      disabled={busy}
                      onClick={() => askRemoval(server.id)}
                      aria-label={`Remove ${server.name}`}
                    >
                      <IconTrash className="orbis-remove-icon" size={18} aria-hidden="true" />
                      Remove
                    </Button>
                  ) : null}
                </li>
              ))}
            </ul>
            {canManage && !pairingOpen ? (
              <Button type="button" intent="primary" ref={pairTrigger} disabled={busy} onClick={() => setPairingOpen(true)}>
                <IconPlus size={18} aria-hidden="true" />
                Pair a server
              </Button>
            ) : null}
            {member ? leaveButton : null}
          </div>
        </ClusterSection>
      )}
      <Grow open={canManage && pairingOpen}>
        <ClusterSection
          id="pair"
          title="Pair a server"
          description="Pairing lets this server see the other one, manage its apps and update it. Anyone signed in on the other server can see the names and addresses of this server’s apps."
        >
          <PairServer onClose={closePairing} onPaired={paired} />
        </ClusterSection>
      </Grow>
      {cluster.data && others.length && (canManage || equal) ? (
        <ClusterSection id="arrangement" title="Who is in charge" description="Apps and accounts stay on their own server.">
          <ClusterArrangementSettings cluster={cluster.data} localName={preferences.serverName} />
        </ClusterSection>
      ) : null}
      {others.length ? (
        <ClusterSection
          id="assistant"
          title="Assistant"
          description="Everything lets the other assistant read everything the assistant here can read. Repairs and root commands still need your approval each time."
        >
          <ClusterAssistantSettings others={others} />
        </ClusterSection>
      ) : null}
      {member ? null : (
        <ClusterSection
          id="group"
          title={canManage ? 'Cluster name' : 'Create a cluster'}
          description={canManage ? 'Shown when all servers are selected.' : 'Manage several servers from this one. Apps stay on their own server.'}
        >
          <form className="cluster-settings-form" onSubmit={saveCluster}>
            <label htmlFor="cluster-name">Name</label>
            <div className="cluster-settings-input-action">
              <input
                id="cluster-name"
                part="field"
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
                intent={canManage ? 'default' : 'primary'}
              >
                {canManage ? 'Rename' : 'Create cluster'}
              </Button>
            </div>
            {canManage && cluster.data?.servers.length === 1 ? leaveButton : null}
          </form>
        </ClusterSection>
      )}
      {cluster.data?.role === 'standalone' ? (
        <ClusterSection
          id="join"
          title="Join another server"
          description="Choose Pair a server on the one that will manage this server. Its request shows up here."
        >
          <PairingRequests onPaired={paired} />
        </ClusterSection>
      ) : null}
      <ClusterSection id="nearby" title="Nearby servers" description="Let other Orbis servers on this network find this one.">
        <NearbyVisibility disabled={busy} />
      </ClusterSection>
      {equal ? null : <ClusterSyncSettings />}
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
                ? 'The admin server will lose access to this server. Your apps and data stay here.'
                : 'This server will stand alone again, so another one can manage it. Your apps and data stay here.'
              : 'Cluster access to this server will be revoked. Its apps and data will stay on that server.'}
          </DialogDescription>
          {removal?.failed ? (
            <div className="cluster-remove-recovery" role="alert">
              <p>The server did not confirm removal. Try again when it is reachable, or forget it here.</p>
              <p>
                Forgetting only removes this admin server’s record. If the other server still trusts this admin, leave the cluster in that server’s
                settings to revoke access.
              </p>
              <Button
                intent="danger"
                disabled={busy}
                onClick={() =>
                  void run(
                    (scope) =>
                      scope.accept(clusterRequest(`/servers/${encodeURIComponent(removal.id)}?forget=true`, 'DELETE'), () => setRemoval(null)),
                    'Server forgotten here. Revoke access on the other server separately.',
                  )
                }
              >
                Forget unreachable server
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
              {leaving ? null : <IconTrash className="orbis-remove-icon" size={18} aria-hidden="true" />}
              {leaving ? 'Leave' : 'Remove'}
            </Button>
          </DialogFooter>
        </PressedDialogContent>
      </Dialog>
    </div>
  );
}
