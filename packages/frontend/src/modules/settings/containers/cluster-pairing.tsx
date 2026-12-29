import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ClusterPairingRequest, ClusterPairingRequests, ClusterTailnetServer } from '@runtipi/common/schemas/cluster';
import { NearbyServers } from '@/components/nearby-servers/nearby-servers';
import { RecoveryProgress } from '@/components/recovery-progress/recovery-progress';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Grow } from '@/components/ui/Grow/Grow';
import { Input } from '@/components/ui/Input';
import { useAppContext } from '@/context/app-context';
import { clusterRequest } from '@/desktop/cluster';
import { useWindowVisible } from '@/desktop/window-visibility';
import { sourceOrigin } from '@/modules/host-transfer/receiver-request-api';
import { TransferDigits } from '@/modules/host-transfer/transfer-digits';
import { BackupAccountFields } from '@/modules/system-backups/backup-account-fields';

const path = '/pairing/requests';
const running = ({ status }: ClusterPairingRequest) => status === 'awaiting-approval' || status === 'approved';
const hostOf = ({ url }: ClusterPairingRequest) => new URL(url).host;
const reasonOf = (error: unknown) => (error instanceof Error ? error.message : 'The request failed. Try again.');

function usePairings() {
  const { user } = useAppContext();
  const visible = useWindowVisible();
  const query = useQuery({
    queryKey: ['cluster-pairing', user.id],
    queryFn: () => clusterRequest<ClusterPairingRequests>(path),
    enabled: visible && user.operator,
    refetchInterval: 2000,
    refetchIntervalInBackground: false,
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const send = async (suffix: string, body: object) => {
    setBusy(true);
    setError('');
    try {
      const request = await clusterRequest<ClusterPairingRequest>(path + suffix, 'POST', body);
      await query.refetch();
      return request;
    } catch (reason) {
      setError(reasonOf(reason));
    } finally {
      setBusy(false);
    }
  };
  return { data: query.data, unavailable: query.error?.message, busy, error, setError, send };
}

export function PairServer({ onClose, onPaired }: { onClose: () => void; onPaired: (name: string) => void }) {
  const { data, unavailable, busy, error, setError, send } = usePairings();
  const [address, setAddress] = useState('');
  const [name, setName] = useState('');
  const [followed, setFollowed] = useState<ClusterPairingRequest | null>(null);
  const job = data?.outgoing.find(({ id }) => id === followed?.id) ?? followed ?? data?.outgoing.find(running) ?? null;
  const done = useRef(onPaired);
  done.current = onPaired;
  const { user } = useAppContext();
  const tailnet = useQuery({
    queryKey: ['cluster-tailnet', user.id],
    queryFn: () => clusterRequest<{ servers: ClusterTailnetServer[] }>(`${path}/tailnet`),
    enabled: useWindowVisible() && user.operator && !job,
    refetchOnWindowFocus: false,
    gcTime: 0,
    retry: false,
  });
  const paired = job?.status === 'complete' ? job.name : null;
  useEffect(() => {
    if (paired) done.current(paired);
  }, [paired]);
  useEffect(() => {
    if (job) setFollowed(job);
  }, [job]);

  const connect = async (to: string) => {
    let url: string;
    try {
      url = sourceOrigin(to);
    } catch (reason) {
      return setError(reasonOf(reason));
    }
    const request = await send('', { url, confirmRequest: true, ...(name.trim() ? { name: name.trim() } : {}) });
    if (request) setFollowed(request);
  };

  if (!job)
    return (
      <Grow step="choose">
        <form
          className="cluster-pair"
          onSubmit={(event) => {
            event.preventDefault();
            void connect(address);
          }}
        >
          <NearbyServers
            action="Pair"
            disabled={busy}
            tailnet={tailnet.data?.servers}
            onRefresh={() => void tailnet.refetch()}
            onSelect={(url) => {
              setAddress(url);
              void connect(url);
            }}
          />
          <Input
            id="cluster-server-address"
            label="Address of the other server"
            placeholder="192.168.1.30"
            inputMode="url"
            autoCapitalize="none"
            autoComplete="off"
            spellCheck={false}
            maxLength={2048}
            disabled={busy}
            value={address}
            onChange={(event) => {
              setAddress(event.target.value);
              setError('');
            }}
          />
          <Input
            id="cluster-server-label"
            label="Name (optional)"
            placeholder="Atlas"
            autoComplete="off"
            maxLength={60}
            disabled={busy}
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
          {error || unavailable ? <InlineFeedback>{error || unavailable}</InlineFeedback> : null}
          <div part="form.actions" className="cluster-pair-actions">
            <Button type="button" disabled={busy} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" intent="primary" loading={busy} disabled={!address.trim()}>
              Connect
            </Button>
          </div>
        </form>
      </Grow>
    );
  if (!running(job))
    return (
      <Grow step="end">
        <div className="cluster-pair">
          {job.status === 'complete' ? null : <InlineFeedback>{job.message}</InlineFeedback>}
          <div part="form.actions" className="cluster-pair-actions">
            <Button type="button" onClick={onClose}>
              Close
            </Button>
            <Button type="button" intent="primary" onClick={() => setFollowed(null)}>
              Try again
            </Button>
          </div>
        </div>
      </Grow>
    );
  const compared = job.status === 'approved';
  const cancel = () =>
    void send(`/outgoing/${job.id}/cancel`, {}).then((stopped) => {
      if (stopped) onClose();
    });
  if (job.ask) {
    const unlock = (event: FormEvent<HTMLFormElement>) => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      const totpCode = String(values.get('totpCode') ?? '').trim();
      void send(`/outgoing/${job.id}/unlock`, { password: String(values.get('password') ?? ''), ...(totpCode ? { totpCode } : {}) }).then(
        (answer) => answer && setFollowed(answer),
      );
    };
    return (
      <Grow step={compared ? 'joining' : 'unlock'}>
        <form className="cluster-pair" onSubmit={unlock}>
          {compared ? (
            <RecoveryProgress label={job.message} />
          ) : (
            <>
              <Input
                id="cluster-unlock-password"
                name="password"
                label={`Your password on ${job.name}`}
                type="password"
                autoComplete="off"
                maxLength={1024}
                required
                autoFocus
                disabled={busy}
                onChange={() => setError('')}
              />
              {job.ask === 'code' ? (
                <Input
                  id="cluster-unlock-code"
                  name="totpCode"
                  label={`Authentication code of ${job.name}`}
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  pattern="[0-9]{6}"
                  maxLength={6}
                  required
                  autoFocus
                  disabled={busy}
                  onChange={() => setError('')}
                />
              ) : null}
            </>
          )}
          {error ? <InlineFeedback>{error}</InlineFeedback> : null}
          <div part="form.actions" className="cluster-pair-actions">
            <Button type="button" disabled={busy} onClick={cancel}>
              Cancel
            </Button>
            {compared ? null : (
              <Button type="submit" intent="primary" loading={busy}>
                Pair
              </Button>
            )}
          </div>
        </form>
      </Grow>
    );
  }
  return (
    <Grow step="compare">
      <div className="cluster-pair">
        <p>
          Open Orbis on {hostOf(job)}, then Settings and Cluster. It must show this number.
          {compared ? ' Approve it there.' : ''}
        </p>
        <TransferDigits value={job.digits} />
        {compared ? <RecoveryProgress label={job.message} /> : null}
        {error ? <InlineFeedback>{error}</InlineFeedback> : null}
        <div part="form.actions" className="cluster-pair-actions">
          <Button type="button" disabled={busy} onClick={cancel}>
            Cancel
          </Button>
          {compared ? null : (
            <Button type="button" intent="primary" loading={busy} onClick={() => void send(`/outgoing/${job.id}/approve`, { digits: job.digits })}>
              Numbers match
            </Button>
          )}
        </div>
      </div>
    </Grow>
  );
}

export function PairingRequests({ onPaired }: { onPaired: (name: string) => void }) {
  const { data, unavailable, busy, error, setError, send } = usePairings();
  const [followed, setFollowed] = useState('');
  const { user } = useAppContext();
  const own = data?.incoming.find(({ id }) => id === followed);
  const job = own && running(own) ? own : (data?.incoming.find(running) ?? own);
  const done = useRef(onPaired);
  done.current = onPaired;
  const paired = job?.status === 'complete' ? job.name : null;
  useEffect(() => {
    if (paired) done.current(paired);
  }, [paired]);
  const id = job?.id;
  useEffect(() => {
    if (!id) return;
    setFollowed(id);
    setError('');
  }, [id, setError]);
  if (unavailable || !job || !running(job))
    return (
      <Grow step="idle">
        {unavailable ? (
          <InlineFeedback>{unavailable}</InlineFeedback>
        ) : job ? (
          job.status === 'complete' ? null : (
            <InlineFeedback>{job.message}</InlineFeedback>
          )
        ) : (
          <p className="cluster-pair-none">No request yet.</p>
        )}
      </Grow>
    );
  const approve = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const password = String(values.get('password') ?? '');
    const totpCode = String(values.get('totpCode') ?? '');
    form.reset();
    if (!password || (user.totpEnabled && !/^\d{6}$/.test(totpCode)))
      return setError(user.totpEnabled ? 'Type your password and authentication code.' : 'Type your password.');
    void send(`/incoming/${job.id}/approve`, { digits: job.digits, password, ...(totpCode ? { totpCode } : {}) });
  };
  const approved = job.status === 'approved';
  return (
    <Grow step="asked">
      <form key={job.id} className="cluster-pair" onSubmit={approve} noValidate>
        <p>
          <strong>{job.name}</strong> ({hostOf(job)}) wants to manage this server. {approved ? null : 'Approve only if it shows this number.'}
        </p>
        <TransferDigits value={job.digits} />
        {approved ? (
          <RecoveryProgress label={`Waiting for ${job.name}`} />
        ) : (
          <BackupAccountFields id="cluster-pair" label="Your password on this server" disabled={busy} />
        )}
        {error ? <InlineFeedback>{error}</InlineFeedback> : null}
        <div part="form.actions" className="cluster-pair-actions">
          <Button type="button" disabled={busy} onClick={() => void send(`/incoming/${job.id}/cancel`, {})}>
            {approved ? 'Cancel' : 'Decline'}
          </Button>
          {approved ? null : (
            <Button type="submit" intent="primary" loading={busy}>
              Approve
            </Button>
          )}
        </div>
      </form>
    </Grow>
  );
}
