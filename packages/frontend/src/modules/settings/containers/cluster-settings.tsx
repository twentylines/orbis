import { useQuery } from '@tanstack/react-query';
import { useEffect, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { IconCopy, IconPlus, IconServer, IconTrash } from '@tabler/icons-react';
import { isSha256 } from '@/lib/identifiers';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox/Checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { Input } from '@/components/ui/Input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { clusterRequest, useCluster, type ClusterServer } from '@/desktop/cluster';
import { ServerStateLabel, useServerStates, type ServerState } from '@/desktop/server-state';
import { useDesktopDisplay } from '@/desktop/preferences';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useAppContext } from '@/context/app-context';
import { copyText } from '@/lib/clipboard';
import { ClusterArrangementSettings, ClusterAssistantSettings } from './cluster-group-settings';
import { ClusterSyncSettings } from './cluster-sync-settings';
import { NearbyServers } from '@/components/nearby-servers/nearby-servers';
import { NearbyVisibility } from '@/components/nearby-servers/nearby-visibility';
import { displayCertificateFingerprint, readSourceCertificate, type SourceCertificate } from '@/modules/host-transfer/source-certificate';
import {
  createClusterInvitation,
  connectClusterServer,
  clusterPairingAccess,
  type ClusterInvitation,
  type ClusterPairRequest,
  type ClusterPairConnection,
} from './cluster-pairing-api';
import { authorityRequestGate, certificateReadGate, pairingRequest, requestScope, type PairingRequestScope } from './cluster-pairing-state';
import { ClusterRemoteAccountDialog } from './cluster-remote-account-dialog';
import './cluster-settings.css';

type ClusterPairingCertificateProps = {
  mode: 'system' | 'peer';
  https: boolean;
  busy: boolean;
  certificate: SourceCertificate | null;
  fileName: string;
  confirmed: boolean;
  onMode: (mode: 'system' | 'peer') => void;
  onFile: (file?: File) => void;
  onConfirm: (confirmed: boolean) => void;
};
export function ClusterPairingCertificate({
  mode,
  https,
  busy,
  certificate,
  fileName,
  confirmed,
  onMode,
  onFile,
  onConfirm,
}: ClusterPairingCertificateProps) {
  return (
    <>
      <Select value={mode} onValueChange={(value) => onMode(value === 'peer' ? 'peer' : 'system')} disabled={busy || !https}>
        <SelectTrigger label="HTTPS certificate">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="system">Use normal HTTPS trust</SelectItem>
          <SelectItem value="peer">Compare an uploaded public certificate</SelectItem>
        </SelectContent>
      </Select>
      {mode === 'peer' ? (
        <div className="cluster-pair-certificate">
          <label htmlFor="cluster-peer-certificate">Other server’s public certificate</label>
          <p>
            Choose one public CA root or self-signed certificate. Compare the fingerprint on that server before confirming. Its HTTPS hostname must
            match.
          </p>
          <input
            id="cluster-peer-certificate"
            type="file"
            accept=".pem,.crt,application/x-pem-file"
            disabled={busy || !https}
            onChange={(event) => onFile(event.target.files?.[0])}
          />
          {certificate ? (
            <div className="cluster-pair-fingerprint">
              <span>{fileName}</span>
              <code>{displayCertificateFingerprint(certificate.sha256)}</code>
              <Checkbox
                checked={confirmed}
                onCheckedChange={onConfirm}
                disabled={busy || !https}
                label="I compared this fingerprint with the other server and approve it for HTTPS pairing."
              />
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

type InvitationProps = { busy: boolean; error: string; onClose: () => void; onGenerate: () => void };
export function clusterInvitationContents({ busy, error, onClose, onGenerate }: InvitationProps) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>Create a pairing code?</DialogTitle>
      </DialogHeader>
      <DialogDescription>
        The code expires in five minutes. The admin server must confirm this server’s account before pairing. Creating a code gives it no access.
      </DialogDescription>
      {error ? <InlineFeedback className="cluster-invite-error">{error}</InlineFeedback> : null}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={busy} onClick={onClose}>
          Cancel
        </Button>
        <Button type="button" intent="primary" disabled={busy} aria-busy={busy} onClick={onGenerate}>
          Generate code
        </Button>
      </DialogFooter>
    </>
  );
}
function ClusterInvitationDialog({ open, opener, ...props }: InvitationProps & { open: boolean; opener: RefObject<HTMLButtonElement | null> }) {
  const { busy, onClose } = props;
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
    >
      <DialogContent
        size="sm"
        className="cluster-invite-dialog"
        closeDisabled={busy}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          if (opener.current?.isConnected) {
            event.preventDefault();
            opener.current.focus({ preventScroll: true });
          }
        }}
      >
        {clusterInvitationContents(props)}
      </DialogContent>
    </Dialog>
  );
}

const untrusted = {
  connection: null as { scope: PairingRequestScope; value: ClusterPairConnection } | null,
  password: '',
  totpCode: '',
  certificateMode: 'system' as 'system' | 'peer',
  certificate: null as SourceCertificate | null,
  certificateName: '',
  confirmedCertificate: false,
};
const emptyPairing = { ...untrusted, url: '', code: '', name: '', error: '' };
type Pairing = typeof emptyPairing;

const isHttps = (url: string) => {
  try {
    return new URL(url.trim()).protocol === 'https:';
  } catch {
    return false;
  }
};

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

const KnownState = ({ state }: { state: ServerState | undefined }) => (state ? <ServerStateLabel state={state} /> : null);

export function ClusterSettings() {
  const visible = useWindowVisible();
  const { user, sessionIdentity } = useAppContext();
  const cluster = useCluster();
  const { preferences } = useDesktopDisplay();
  const [pairingOpen, setPairingOpen] = useState(false);
  const pairingAccess = useQuery({
    queryKey: ['cluster-pairing-access', user.id, user.username, cluster.data?.localId],
    queryFn: clusterPairingAccess,
    enabled: visible && user.operator && pairingOpen && cluster.data?.isMain === true,
    staleTime: 0,
    retry: false,
  });
  const [clusterName, setClusterName] = useState(cluster.data?.name ?? '');
  const [pairing, setPairing] = useState(emptyPairing);
  const pairTrigger = useRef<HTMLButtonElement>(null);
  const editPairing = (values: Partial<Pairing>) => setPairing((previous) => ({ ...previous, ...values }));
  const certificateReads = useRef(certificateReadGate());
  const authorityRequests = useRef(authorityRequestGate());
  const [inviteError, setInviteError] = useState('');
  const [inviteOpen, setInviteOpen] = useState(false);
  const inviteTrigger = useRef<HTMLButtonElement>(null);
  const [invitation, setInvitation] = useState<ClusterInvitation | null>(null);
  const [copyMessage, setCopyMessage] = useState('');
  const invitationField = useRef<HTMLTextAreaElement>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState({ text: '', failed: false });
  const [removal, setRemoval] = useState<{ id: string; failed: boolean } | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    setClusterName(cluster.data?.name ?? '');
  }, [cluster.data?.name]);
  useEffect(() => {
    if (!invitation || !visible) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [invitation, visible]);
  const run = async (action: (scope: PairingRequestScope) => Promise<unknown>, success: string, onError?: (message: string) => void) => {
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
        if (onError) onError(detail);
        else setMessage({ text: detail, failed: true });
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
  const pair = (event: FormEvent) => {
    event.preventDefault();
    if (!pairingAccess.data?.available)
      return editPairing({ error: pairingAccess.data?.message ?? 'Secure pairing could not be checked. Refresh the connection.' });
    let request: ClusterPairRequest;
    try {
      request = pairingRequest(pairing);
    } catch (error) {
      return editPairing({ error: error instanceof Error ? error.message : 'Check the pairing details and try again.' });
    }
    editPairing({ password: '', totpCode: '', error: '' });
    void run(
      (scope) => scope.accept(connectClusterServer(request), (value) => editPairing({ connection: { scope, value } })),
      '',
      (error) => editPairing({ error }),
    );
  };
  const closeInvite = () => {
    if (busy) return;
    setInviteOpen(false);
    setInviteError('');
  };
  const createInvite = () => {
    setInviteError('');
    void run(
      (scope) =>
        scope.accept(createClusterInvitation(), (next) => {
          setNow(Date.now());
          setInvitation(next);
          setCopyMessage('');
          setInviteOpen(false);
        }),
      'Pairing code created. Enter it on the admin server.',
      setInviteError,
    );
  };
  const clearPairingTrust = (values: Partial<Pairing>) => {
    certificateReads.current.invalidate();
    editPairing({ ...untrusted, error: '', ...values });
  };
  const loadPeerCertificate = async (file?: File) => {
    const read = certificateReads.current.begin();
    editPairing({ certificate: null, certificateName: '', confirmedCertificate: false, error: '' });
    if (!file) return;
    try {
      const certificate = await readSourceCertificate(file);
      if (certificateReads.current.current(read)) editPairing({ certificate, certificateName: file.name });
    } catch (error) {
      if (certificateReads.current.current(read))
        editPairing({
          certificateMode: 'system',
          error: error instanceof Error ? error.message.replace(/source server/gi, 'other server') : 'The certificate could not be read.',
        });
    }
  };
  const addressIsHttps = isHttps(pairing.url);
  useLayoutEffect(() => {
    certificateReads.current.invalidate();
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
    setPairing((previous) => ({ ...previous, ...untrusted, code: '', error: '' }));
    setInviteError('');
    setRemoval(null);
    setInviteOpen(false);
    setInvitation(null);
    return () => {
      certificateReads.current.invalidate();
      authorityRequests.current.invalidate();
    };
  }, [sessionIdentity, user.id, user.username, user.operator, cluster.data?.localId, cluster.data?.role]);
  useEffect(() => {
    if (visible) return;
    authorityRequests.current.invalidate();
    setPairing((previous) => ({ ...previous, connection: null, password: '', totpCode: '' }));
    setBusy(false);
  }, [visible]);
  const expiresIn = invitation ? Math.max(0, Math.ceil((new Date(invitation.expiresAt).getTime() - now) / 1000)) : 0;
  const displayedInvitation = invitation && expiresIn > 0 ? invitation.code : 'Expired';
  const copyInvitation = async () => {
    if (!invitation || expiresIn <= 0) return;
    const copied = await copyText(invitation.code);
    if (invitationField.current?.value !== invitation.code) return;
    setCopyMessage(copied ? 'Pairing code copied.' : 'Copy was blocked. The code is selected; copy it using your browser or keyboard.');
    if (!copied) {
      invitationField.current?.focus({ preventScroll: true });
      invitationField.current?.select();
    }
  };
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
    clearPairingTrust({ url: '', code: '', name: '' });
    setPairingOpen(false);
    requestAnimationFrame(() => pairTrigger.current?.focus({ preventScroll: true }));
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
      {message.text ? (
        <p className="cluster-settings-message" role={message.failed ? 'alert' : 'status'} data-failed={message.failed}>
          {message.text}
        </p>
      ) : null}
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
                <li part="card" key={server.id}>
                  <IconServer part="card.icon" size={22} aria-hidden="true" />
                  <div>
                    <strong part="card.title">{server.local ? preferences.serverName : server.name}</strong>
                    {server.local ? <span>This server</span> : <KnownState state={stateOf(server)} />}
                    {server.local || !server.url ? null : <span>{server.url.replace(/^https:\/\//i, '')}</span>}
                    {server.url.toLowerCase().startsWith('http://') ? (
                      <span className="cluster-server-http">HTTP · Unencrypted private LAN</span>
                    ) : null}
                    {isSha256(server.certificateSha256) ? (
                      <span className="cluster-server-certificate">
                        Approved certificate · <code>{displayCertificateFingerprint(server.certificateSha256)}</code>
                      </span>
                    ) : null}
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
      {cluster.data && others.length && (canManage || equal) ? (
        <ClusterSection id="arrangement" title="Who is in charge" description="Apps and accounts stay on their own server.">
          <ClusterArrangementSettings cluster={cluster.data} localName={preferences.serverName} />
        </ClusterSection>
      ) : null}
      {others.length ? (
        <ClusterSection id="assistant" title="Assistant" description="What the assistant on another server may do on this one.">
          <ClusterAssistantSettings others={others} />
        </ClusterSection>
      ) : null}
      {canManage && pairingOpen ? (
        <ClusterSection
          id="pair"
          title="Pair a server"
          description="Pairing lets this server see the other one, manage its apps and update it. Anyone signed in on the other server can see the names and addresses of this server’s apps."
        >
          <form className="cluster-settings-form cluster-pair-form" onSubmit={pair}>
            <p>On the other server, open Settings, Cluster and create a pairing code. Then enter its address and the code here.</p>
            {pairingAccess.data?.available ? null : (
              <div className="cluster-pair-access">
                <output>
                  {pairingAccess.isFetching
                    ? 'Checking secure connection…'
                    : (pairingAccess.data?.message ?? 'Secure pairing could not be checked. Update this server or refresh the connection.')}
                </output>
                <Button type="button" variant="outline" disabled={pairingAccess.isFetching || busy} onClick={() => void pairingAccess.refetch()}>
                  Refresh connection
                </Button>
              </div>
            )}
            <Input
              disabled={busy}
              id="cluster-server-address"
              className="cluster-settings-control"
              label="Server address"
              type="url"
              value={pairing.url}
              onChange={(event) => clearPairingTrust({ url: event.target.value })}
              placeholder="https://orbis.home.arpa"
              required
              autoComplete="off"
            />
            <fieldset className="cluster-settings-nearby" disabled={busy}>
              <legend className="visually-hidden">Optional nearby server search</legend>
              <NearbyServers onSelect={(url) => clearPairingTrust({ url })} />
            </fieldset>
            <Input
              disabled={busy}
              id="cluster-pair-code"
              className="cluster-settings-control"
              label="Pairing code"
              value={pairing.code}
              onChange={(event) => editPairing({ connection: null, code: event.target.value })}
              autoCapitalize="characters"
              autoComplete="off"
              spellCheck={false}
              maxLength={24}
              required
              placeholder="Code from the other server"
            />
            <Input
              disabled={busy}
              id="cluster-server-label"
              className="cluster-settings-control"
              label={
                <>
                  Server name <span>(optional)</span>
                </>
              }
              value={pairing.name}
              onChange={(event) => editPairing({ connection: null, name: event.target.value })}
              autoComplete="off"
              maxLength={60}
              placeholder="e.g. Atlas"
            />
            <ClusterPairingCertificate
              mode={pairing.certificateMode}
              https={addressIsHttps}
              busy={busy}
              certificate={pairing.certificate}
              fileName={pairing.certificateName}
              confirmed={pairing.confirmedCertificate}
              onMode={(certificateMode) => clearPairingTrust({ certificateMode })}
              onFile={(file) => void loadPeerCertificate(file)}
              onConfirm={(confirmedCertificate) => editPairing({ confirmedCertificate })}
            />
            <Input
              disabled={busy || !pairingAccess.data?.available}
              id="cluster-pair-password"
              className="cluster-settings-control"
              label="This server’s account password"
              type="password"
              value={pairing.password}
              onChange={(event) => editPairing({ password: event.target.value })}
              autoComplete="current-password"
              required
            />
            <Input
              disabled={busy || !pairingAccess.data?.available}
              id="cluster-pair-totp"
              className="cluster-settings-control"
              label={
                <>
                  Authentication code <span>(if enabled)</span>
                </>
              }
              type="text"
              value={pairing.totpCode}
              onChange={(event) => editPairing({ totpCode: event.target.value.replace(/\D/g, '').slice(0, 6) })}
              autoComplete="one-time-code"
              inputMode="numeric"
              maxLength={6}
            />
            {pairing.error ? <InlineFeedback className="cluster-pair-error">{pairing.error}</InlineFeedback> : null}
            <div part="form.actions" className="cluster-pair-actions">
              <Button type="button" variant="outline" disabled={busy} onClick={closePairing}>
                Cancel
              </Button>
              <Button
                type="submit"
                intent="primary"
                disabled={busy || !pairingAccess.data?.available || !pairing.url.trim() || !pairing.code.trim() || !pairing.password}
              >
                <IconPlus size={18} aria-hidden="true" />
                Connect
              </Button>
            </div>
          </form>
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
          id="invite"
          title="Join another cluster"
          description="Create a code here and enter it on the server that will manage this one."
        >
          <div className="cluster-settings-form">
            <Button
              ref={inviteTrigger}
              type="button"
              disabled={busy}
              onClick={() => {
                setInviteError('');
                setInviteOpen(true);
              }}
            >
              Generate pairing code
            </Button>
            {invitation ? (
              <div className="cluster-invitation">
                <label htmlFor="cluster-invitation-code">Pairing code</label>
                <div className="cluster-invitation-field">
                  <textarea
                    id="cluster-invitation-code"
                    ref={invitationField}
                    readOnly
                    rows={1}
                    value={displayedInvitation}
                    onFocus={(event) => event.currentTarget.select()}
                    aria-describedby="cluster-invitation-expiry"
                    autoComplete="off"
                    spellCheck={false}
                  />
                  <span className="cluster-invitation-sizing" aria-hidden="true">
                    {displayedInvitation}
                  </span>
                </div>
                <span id="cluster-invitation-expiry">
                  {expiresIn > 0
                    ? `Expires in ${Math.floor(expiresIn / 60)}:${String(expiresIn % 60).padStart(2, '0')}`
                    : 'Create a new code to continue.'}
                </span>
                <Button variant="outline" disabled={expiresIn <= 0} onClick={() => void copyInvitation()}>
                  <IconCopy size={17} aria-hidden="true" />
                  Copy code
                </Button>
                {copyMessage && expiresIn > 0 ? (
                  <output className="cluster-copy-message" aria-live="polite">
                    {copyMessage}
                  </output>
                ) : null}
              </div>
            ) : null}
          </div>
        </ClusterSection>
      ) : null}
      <ClusterSection id="nearby" title="Nearby servers" description="Let other Orbis servers on this network find this one.">
        <NearbyVisibility disabled={busy} />
      </ClusterSection>
      <ClusterInvitationDialog
        open={inviteOpen}
        busy={busy}
        error={inviteError}
        opener={inviteTrigger}
        onClose={closeInvite}
        onGenerate={createInvite}
      />
      {equal ? null : <ClusterSyncSettings />}
      {pairing.connection ? (
        <ClusterRemoteAccountDialog
          key={pairing.connection.value.pendingId}
          connection={pairing.connection.value}
          onClose={() => editPairing({ connection: null })}
          onPaired={() =>
            pairing.connection?.scope.commit(() => {
              clearPairingTrust({ url: '', code: '', name: '' });
              setPairingOpen(false);
              setMessage({ text: 'Server paired. Switch to it with the button next to log out.', failed: false });
              void cluster.refetch();
            })
          }
        />
      ) : null}
      <Dialog
        open={removal !== null}
        onOpenChange={(open) => {
          if (!open && !busy) setRemoval(null);
        }}
      >
        <DialogContent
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
                : 'This server will become standalone so it can create a joining code. Your apps and data stay here.'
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
            <Button variant="outline" disabled={busy} onClick={() => setRemoval(null)}>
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
              {leaving ? 'Leave cluster' : 'Remove server'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
