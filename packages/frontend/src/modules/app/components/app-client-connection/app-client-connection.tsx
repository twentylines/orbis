import { Fragment, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogSection, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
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
  const message = pending
    ? 'Checking private connections for this app.'
    : access.status && !access.status.dashboardUrl
      ? tailscaleSetupMessage(access.status)
      : failed
        ? 'Refresh Tailscale status in Settings to check this app’s private connection again.'
        : reason === 'offline'
          ? 'Reconnect this server to Tailscale, then refresh its status in Settings.'
          : reason === 'app-stopped'
            ? 'Start this app, then check its private connection again.'
            : 'This app has no open port for other devices, or it needs you to sign in through its web address.';

  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button type="button" className={className} aria-label={`Private connection for ${name}`}>
          Private connection
        </Button>
      </DialogTrigger>
      <PressedDialogContent size="sm" className="app-client-connection">
        <DialogHeader>
          <DialogTitle>{name} private connection</DialogTitle>
          <DialogDescription>Use these addresses in the app’s client while connected to this tailnet.</DialogDescription>
        </DialogHeader>
        <ClientConnectionContents endpoints={endpoints} message={message} />
      </PressedDialogContent>
    </Dialog>
  );
}

function ClientConnectionContents({ endpoints, message }: { endpoints: readonly PrivateTransportEndpoint[]; message: string }) {
  const [feedback, setFeedback] = useState('');
  return (
    <>
      <DialogSection className="app-client-list">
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
      </DialogSection>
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
