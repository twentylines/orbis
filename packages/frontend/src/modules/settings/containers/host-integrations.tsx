import { readJson } from '@/lib/dashboard-json';
import { IconBrandDocker } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { Button } from '@/components/ui/Button';
import { TailscaleAccessSettings } from '@/desktop/tailscale-access';
import { useWindowVisible } from '@/desktop/window-visibility';
import { AssistantSettings } from '@/modules/assistant/assistant-settings';
import { GithubIntegration } from './github-integration';
import { IntegrationHead } from './integration-head';
import { OrbisIntegration } from './orbis-integration';
import './host-integrations.css';

type DockerIntegrations = {
  dockerVersion: string | null;
  dockerReachable: boolean;
  containers: {
    running: number;
    total: number;
    tailscale: { name: string; image: string; state: string }[];
    tailscaleCount: number;
  } | null;
};

const loadDockerIntegrations = (signal: AbortSignal) =>
  readJson<DockerIntegrations>(
    '/api/system/docker-integrations',
    AbortSignal.any([signal, AbortSignal.timeout(5000)]),
    'Docker status could not be read.',
  );

function DockerImageName({ image }: { image: string }) {
  const separator = image.includes('@') ? image.indexOf('@') : image.indexOf(':');
  if (separator < 0) return <small>{image}</small>;
  return (
    <small>
      {image.slice(0, separator + 1)}
      <wbr />
      {image.slice(separator + 1)}
    </small>
  );
}

function DockerIntegration() {
  const visible = useWindowVisible();
  const status = useQuery({
    queryKey: ['orbis-docker-integrations'],
    queryFn: ({ signal }) => loadDockerIntegrations(signal),
    staleTime: 30_000,
    retry: false,
    refetchOnWindowFocus: false,
    enabled: visible,
  });
  const snapshot = status.data;
  const inventory = snapshot?.containers;
  const engineStatus = status.isPending ? 'Checking…' : snapshot?.dockerReachable ? 'Reachable' : 'Unavailable';
  return (
    <section part="section" id="setting-docker-integrations" className="integration docker-integration" aria-labelledby="docker-integration-heading">
      <IntegrationHead id="docker-integration-heading" icon={<IconBrandDocker size={22} aria-hidden="true" />} title="Docker Engine">
        <Button type="button" aria-label="Refresh Docker" loading={status.isFetching} onClick={() => void status.refetch()}>
          Refresh
        </Button>
      </IntegrationHead>
      <dl className="tailscale-access-facts">
        <div>
          <dt>Engine status</dt>
          <dd>
            <output>{engineStatus}</output>
          </dd>
        </div>
        {snapshot?.dockerVersion ? (
          <div>
            <dt>{snapshot.dockerReachable ? 'Engine version' : 'Last known engine version'}</dt>
            <dd>{snapshot.dockerVersion}</dd>
          </div>
        ) : null}
        {inventory ? (
          <div>
            <dt>Running containers</dt>
            <dd>
              {inventory.running} of {inventory.total}
            </dd>
          </div>
        ) : null}
      </dl>
      {status.isError ? <output>Docker status could not be refreshed. Try refreshing again.</output> : null}
      <div className="docker-tailscale-inventory">
        <h3>Tailscale containers</h3>
        {inventory ? (
          inventory.tailscale.length ? (
            <>
              <ul className="integration-list">
                {inventory.tailscale.map(({ name, image, state }) => (
                  <li key={name}>
                    <div>
                      <strong>{name}</strong>
                      <DockerImageName image={image} />
                    </div>
                    <span>{state === 'exited' ? 'Stopped' : state.charAt(0).toUpperCase() + state.slice(1)}</span>
                  </li>
                ))}
              </ul>
              {inventory.tailscaleCount > inventory.tailscale.length ? (
                <p>
                  Showing {inventory.tailscale.length} of {inventory.tailscaleCount} containers.
                </p>
              ) : null}
            </>
          ) : (
            <p>No Tailscale containers detected.</p>
          )
        ) : (
          <p>{status.isPending ? 'Checking containers…' : 'The container list is unavailable.'}</p>
        )}
      </div>
    </section>
  );
}

export function HostIntegrations({ operator }: { operator: boolean }) {
  return (
    <div className="host-integrations">
      {operator ? <AssistantSettings /> : null}
      {operator ? <OrbisIntegration /> : null}
      {operator ? <GithubIntegration /> : null}
      <TailscaleAccessSettings operator={operator} />
      {operator ? <DockerIntegration /> : null}
    </div>
  );
}
