import { Fragment, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/Dialog';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { tailscaleSetupMessage, type PrivateAppAccess, type PrivateTransport, type PrivateTransportEndpoint } from '@/desktop/platform-access';
import { PrivateAppLaunchNotice } from '@/desktop/tailscale-access';
import { copyText } from '@/lib/clipboard';
import './app-client-connection.css';

type ClientConnection = {
  tcpEndpoints?: readonly PrivateTransportEndpoint[];
  udpEndpoints?: readonly PrivateTransportEndpoint[];
  reason?: PrivateAppAccess['reason'];
  pending: boolean;
  failed: boolean;
};

export function AppClientConnection({
  urn,
  name,
  className,
  connection,
}: {
  urn: string;
  name: string;
  className?: string;
  connection?: ClientConnection;
}) {
  const access = usePlatformAccess();
  if (!access.restricted) return null;
  const { tcpEndpoints, udpEndpoints, reason, pending, failed } = connection ?? {
    tcpEndpoints: access.tcpEndpoints?.get(urn),
    udpEndpoints: access.udpEndpoints?.get(urn),
    reason: access.apps?.get(urn)?.reason,
    pending: access.appsPending,
    failed: access.appsFailed,
  };
  const endpoints = [...(tcpEndpoints ?? []), ...(udpEndpoints ?? [])];
  const message =
    pending || reason === 'checking'
      ? 'Checking private connections for this app.'
      : access.status && !access.status.dashboardUrl
        ? tailscaleSetupMessage(access.status)
        : failed
          ? 'Refresh Tailscale status in Settings to check this app’s private connection again.'
          : reason === 'offline'
            ? 'Reconnect this server to Tailscale, then refresh its status in Settings.'
            : reason === 'auth-required'
              ? 'Open the app’s private web interface to sign in, or ask the host operator to review app access.'
              : reason === 'app-stopped'
                ? 'Start this app, then check its private connection again.'
                : 'Ask the Orbis host operator to verify this app’s ports and host approval in Tailscale Admin.';

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button type="button" className={className} aria-label={`Private connection for ${name}`}>
          Private connection
        </Button>
      </DialogTrigger>
      <DialogContent size="sm" className="app-client-connection">
        <DialogHeader>
          <DialogTitle>{name} private connection</DialogTitle>
          <DialogDescription>Use these addresses in the app’s client while connected to this tailnet.</DialogDescription>
        </DialogHeader>
        <ClientConnectionContents endpoints={endpoints} message={message} />
      </DialogContent>
    </Dialog>
  );
}

function ClientConnectionContents({ endpoints, message }: { endpoints: readonly PrivateTransportEndpoint[]; message: string }) {
  const [feedback, setFeedback] = useState('');
  return (
    <>
      <div className="orbis-dialog-section app-client-list">
        {endpoints.length ? (
          <dl className="app-client-endpoints">
            {endpoints.map(({ protocol, host, port }) => {
              const address = `${host}:${port}`;
              return <ClientEndpoint key={`${protocol}:${address}`} protocol={protocol} address={address} onCopy={setFeedback} />;
            })}
          </dl>
        ) : (
          <PrivateAppLaunchNotice message={message} />
        )}
      </div>
      {endpoints.length ? <output className="app-client-feedback">{feedback}</output> : null}
    </>
  );
}

function ClientEndpoint({ protocol, address, onCopy }: { protocol: PrivateTransport; address: string; onCopy: (feedback: string) => void }) {
  const label = protocol.toUpperCase();
  const labels = address.split('.');
  return (
    <div className="app-client-endpoint">
      <dt>{label}</dt>
      <dd>
        <code>
          {labels.map((part, index) => (
            // The same label can occur more than once in a DNS name.
            // biome-ignore lint/suspicious/noArrayIndexKey: This address is immutable for the row's key.
            <Fragment key={index}>
              {part}
              {index === labels.length - 1 ? null : (
                <>
                  .<wbr />
                </>
              )}
            </Fragment>
          ))}
        </code>
        <Button
          type="button"
          variant="outline"
          aria-label={`Copy ${label} address ${address}`}
          onClick={async () => {
            onCopy((await copyText(address)) ? 'Address copied.' : 'Copy failed. Select the address.');
          }}
        >
          Copy address
        </Button>
      </dd>
    </div>
  );
}
