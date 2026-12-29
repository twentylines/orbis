import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { IconChevronRight, IconCopy, IconDownload, IconLock } from '@tabler/icons-react';
import { Button } from '@/components/ui/Button';
import { useAppContext } from '@/context/app-context';
import { copyText } from '@/lib/clipboard';
import { readLocalCertificate, secureAccessOrigin, secureAccessEntryPath, hasHttpsConnection } from '@/desktop/secure-access';
import { SecureConnectionIndicator } from '@/components/secure-connection-indicator';
import { usePlatformAccess } from '@/desktop/platform-access-context';
import { TailscaleSetupButton } from '@/desktop/tailscale-setup';
import { useTailscaleSetup } from '@/desktop/use-tailscale-setup';
import { useWindowVisible } from '@/desktop/window-visibility';
import { IntegrationHead } from '../../containers/integration-head';
import '../../containers/host-integrations.css';
import './secure-access.css';

export function SecureAccessSetup({
  protocol = typeof window === 'undefined' ? '' : window.location.protocol,
  secureContext = typeof window !== 'undefined' && window.isSecureContext,
}: {
  protocol?: string;
  secureContext?: boolean;
} = {}) {
  const { userSettings, user } = useAppContext();
  const visible = useWindowVisible();
  const [downloading, setDownloading] = useState(false);
  const [error, setError] = useState('');
  const download = useRef<AbortController | null>(null);
  const objectUrl = useRef<string | null>(null);
  const destination = secureAccessOrigin(userSettings.localDomain, userSettings.sslPort ?? 443);
  const secure = hasHttpsConnection(protocol, secureContext);
  useEffect(
    () => () => {
      download.current?.abort();
      if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    },
    [],
  );
  useEffect(() => {
    if (!visible) {
      download.current?.abort();
      download.current = null;
      setDownloading(false);
    }
  }, [visible]);
  const downloadCertificate = async () => {
    if (!visible || download.current) return;
    const controller = new AbortController();
    download.current = controller;
    setDownloading(true);
    setError('');
    try {
      const blob = await readLocalCertificate(AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]));
      if (controller.signal.aborted) return;
      if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
      objectUrl.current = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = objectUrl.current;
      link.download = 'orbis-local-certificate.pem';
      document.body.appendChild(link);
      link.click();
      link.remove();
    } catch {
      if (!controller.signal.aborted)
        setError('The public certificate is unavailable. Check the server’s local hostname and certificate setup, then try again.');
    } finally {
      if (download.current === controller) {
        download.current = null;
        if (!controller.signal.aborted) setDownloading(false);
      }
    }
  };
  if (secure) return <SecureConnectionIndicator protocol={protocol} secureContext={secureContext} />;
  return (
    <div className="secure-access">
      <PrivateHttps operator={user.operator} />
      <details className="integration secure-access-setup">
        <summary>
          <IconChevronRight size={16} aria-hidden="true" />
          Without Tailscale
        </summary>
        <ol className="secure-access-steps">
          <li>
            <h3>Address</h3>
            {destination ? (
              <>
                <p>Your router or local DNS has to send this name to the server.</p>
                <div className="secure-access-address">
                  <strong>{destination}</strong>
                  <Button
                    size="icon"
                    aria-label="Copy HTTPS address"
                    onClick={async () => {
                      if (!(await copyText(destination))) setError('Could not copy. Select the HTTPS address to copy it.');
                    }}
                  >
                    <IconCopy size={18} aria-hidden="true" />
                  </Button>
                </div>
              </>
            ) : (
              <p>{user.operator ? 'Set a local hostname first.' : 'An operator has to set the server’s local hostname first.'}</p>
            )}
            {user.operator ? (
              <Button asChild variant="outline">
                <Link to="/settings?tab=general&setting=local-domain">{destination ? 'Edit hostname' : 'Set hostname'}</Link>
              </Button>
            ) : null}
          </li>
          <li>
            <h3>Trust on this device</h3>
            <p>Import the server’s certificate in the certificate settings of every device you use.</p>
            <Button
              disabled={!destination || downloading || !visible}
              aria-busy={downloading || undefined}
              onClick={() => void downloadCertificate()}
            >
              <IconDownload size={18} aria-hidden="true" />
              {downloading ? 'Downloading…' : 'Download certificate'}
            </Button>
          </li>
          <li>
            <h3>Open</h3>
            <p>Sign in again at the new address.</p>
            {destination ? (
              <Button asChild>
                <a href={destination + secureAccessEntryPath} target="_blank" rel="noopener noreferrer">
                  Open HTTPS
                </a>
              </Button>
            ) : null}
          </li>
        </ol>
        {error ? (
          <p className="secure-access-error" role="alert">
            {error}
          </p>
        ) : null}
      </details>
    </div>
  );
}

const waits = {
  'sign-in': 'Sign in to your Tailscale account. A free one is enough.',
  'enable-https': 'HTTPS is still off in your Tailscale account.',
  approve: 'Your Tailscale account has to approve this server.',
};

/** One button: Tailscale gives the server an address with a certificate that every browser trusts. */
function PrivateHttps({ operator }: { operator: boolean }) {
  const { status, checking } = usePlatformAccess();
  const step = useTailscaleSetup();
  const ready = step.kind === 'ready' ? new URL(step.url) : null;
  const about =
    step.kind in waits
      ? waits[step.kind as keyof typeof waits]
      : step.kind === 'retry'
        ? 'Setup did not finish.'
        : 'A trusted address through Tailscale, at home and away. Your devices need the Tailscale app.';
  return (
    <section part="section" className="integration" aria-labelledby="https-setup-heading">
      <IntegrationHead id="https-setup-heading" icon={<IconLock size={22} aria-hidden="true" />} title="HTTPS" about={ready ? undefined : about}>
        {ready ? (
          <Button asChild intent="primary">
            <a href={ready.origin + secureAccessEntryPath}>Open</a>
          </Button>
        ) : !status && checking ? null : operator ? (
          <TailscaleSetupButton step={step} label="Turn on HTTPS" />
        ) : (
          <span className="secure-access-off">Off</span>
        )}
      </IntegrationHead>
      {ready ? <strong className="secure-access-ready">{ready.origin}</strong> : null}
    </section>
  );
}
