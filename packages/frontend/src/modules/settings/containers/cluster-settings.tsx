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
import { clusterRequest, useCluster } from '@/desktop/cluster';
import { useDesktopDisplay } from '@/desktop/preferences';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useAppContext } from '@/context/app-context';
import { copyText } from '@/lib/clipboard';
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

export function ClusterSettings() {
  const visible = useWindowVisible();
  const { user, sessionIdentity } = useAppContext();
  const cluster = useCluster();
  const { preferences } = useDesktopDisplay();
  const pairingAccess = useQuery({
    queryKey: ['cluster-pairing-access', user.id, user.username, cluster.data?.localId],
    queryFn: clusterPairingAccess,
    enabled: visible && user.operator && cluster.data?.role === 'admin',
    staleTime: 0,
    retry: false,
  });
  const [clusterName, setClusterName] = useState(cluster.data?.name ?? '');
  const [pairing, setPairing] = useState(emptyPairing);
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
  const canManage = cluster.data?.role === 'admin';
  const member = cluster.data?.role === 'member';
  const serverToRemove = cluster.data?.servers.find((server) => server.id === removal?.id);
  const leaving = removal?.id === 'membership';
  const askRemoval = (id: string) => setRemoval({ id, failed: false });
  const leaveButton = (
    <Button type="button" disabled={busy} intent="danger" onClick={() => askRemoval('membership')}>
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
      <ClusterSection
        id="group"
        title="Cluster group"
        description={
          member
            ? `${cluster.data?.admin?.name ?? 'The admin server'} manages this cluster.`
            : 'Manage paired servers from one admin server. Apps keep running on the server where they are installed.'
        }
      >
        {member ? (
          <div className="cluster-settings-membership">
            <strong>{cluster.data?.name}</strong>
            <span>Member server</span>
            {leaveButton}
          </div>
        ) : (
          <form className="cluster-settings-form" onSubmit={saveCluster}>
            <label htmlFor="cluster-name">Cluster name</label>
            <div className="cluster-settings-input-action">
              <input
                id="cluster-name"
                disabled={busy}
                value={clusterName}
                onChange={(event) => setClusterName(event.target.value)}
                maxLength={60}
                required
                autoComplete="off"
                placeholder="My homelab"
              />
              <Button type="submit" disabled={busy || !clusterName.trim()} intent="primary">
                {canManage ? 'Rename cluster' : 'Create cluster'}
              </Button>
            </div>
            {canManage && cluster.data?.servers.length === 1 ? leaveButton : null}
          </form>
        )}
      </ClusterSection>
      {canManage ? (
        <ClusterSection
          id="pair"
          title="Pair a server"
          description="Create a code on the other server while it is standalone. Connect using its private HTTPS address, then authorize with that server’s account. Settings sync needs separate approval."
        >
          <form className="cluster-settings-form cluster-pair-form" onSubmit={pair}>
            <p>Confirm your account here to connect. The other server’s password is requested after the connection succeeds.</p>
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
            <div className="cluster-pair-actions">
              <Button type="button" variant="outline" disabled={busy} onClick={() => clearPairingTrust({ url: '', code: '', name: '' })}>
                Clear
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
      {canManage ? (
        <p className="cluster-settings-state">This is an admin server. Generate joining codes on the other server before it belongs to a cluster.</p>
      ) : null}
      {cluster.data?.role === 'standalone' ? (
        <ClusterSection
          id="invite"
          title="Join another cluster"
          description="Create a one-use code for the admin server. Pairing needs this server’s account approval before it grants access to apps, status and updates."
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
      <ClusterSection
        id="servers"
        title="Servers"
        description={
          member
            ? 'The admin server controls cluster membership.'
            : 'Removing a server revokes cluster access. Its apps and data stay on that server.'
        }
      >
        <ul className="cluster-settings-servers">
          {cluster.data?.servers.map((server) => (
            <li key={server.id}>
              <IconServer size={22} aria-hidden="true" />
              <div>
                <strong>{server.local ? preferences.serverName : server.name}</strong>
                <span>
                  {server.role === 'admin' ? 'Admin server' : 'Member server'}
                  {server.local ? ' · This server' : ''}
                </span>
                <span>{server.url}</span>
                {server.url.toLowerCase().startsWith('http://') ? <span className="cluster-server-http">HTTP · Unencrypted private LAN</span> : null}
                {isSha256(server.certificateSha256) ? (
                  <span className="cluster-server-certificate">
                    Approved HTTPS certificate · <code>{displayCertificateFingerprint(server.certificateSha256)}</code>
                  </span>
                ) : null}
              </div>
              {canManage && !server.local ? (
                <Button intent="danger" disabled={busy} onClick={() => askRemoval(server.id)}>
                  <IconTrash className="orbis-remove-icon" size={18} aria-hidden="true" />
                  Remove
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      </ClusterSection>
      <ClusterSection
        id="nearby"
        title="Nearby servers"
        description="Control whether nearby Orbis servers can find this server’s private HTTPS address."
      >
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
      <ClusterSyncSettings />
      {pairing.connection ? (
        <ClusterRemoteAccountDialog
          key={pairing.connection.value.pendingId}
          connection={pairing.connection.value}
          onClose={() => editPairing({ connection: null })}
          onPaired={() =>
            pairing.connection?.scope.commit(() => {
              clearPairingTrust({ url: '', code: '', name: '' });
              setMessage({ text: 'Server paired. It is now available in the server selector.', failed: false });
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
