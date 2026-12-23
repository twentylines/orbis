import validator from 'validator';

export const supportsPublicCertificate = (domain?: string) =>
  Boolean(domain && validator.isFQDN(domain) && !/^(?:example\.(?:com|org|net))$|\.(?:lan|local|invalid|test|localhost|home\.arpa)$/i.test(domain));

interface TraefikLabelsArgs {
  internalPort: number | string;
  appId: string;
  exposedLocal?: boolean;
  exposed?: boolean;
  domain?: string;
  storeId: string;
  enableAuth?: boolean;
  localSubdomain?: string;
}

export class TraefikLabelsBuilder {
  private labels: Record<string, string | boolean> = {};

  constructor(private params: TraefikLabelsArgs) {
    const dockerNetworkName = process.env.RUNTIPI_DOCKER_NETWORK || 'runtipi_tipi_main_network';
    this.labels = {
      generated: true,
      'traefik.enable': false,
      'traefik.docker.network': dockerNetworkName,
      [`traefik.http.middlewares.${params.appId}-${params.storeId}-web-redirect.redirectscheme.scheme`]: 'https',
      [`traefik.http.services.${params.appId}-${params.storeId}.loadbalancer.server.port`]: `${params.internalPort}`,
    };
  }

  private route(name: string, rule: string, tls: Record<string, string | boolean>) {
    const service = `${this.params.appId}-${this.params.storeId}`;
    const router = `traefik.http.routers.${name}`;
    Object.assign(this.labels, {
      'traefik.enable': true,
      [`${router}-insecure.rule`]: rule,
      [`${router}-insecure.entrypoints`]: 'web',
      [`${router}-insecure.service`]: service,
      [`${router}-insecure.middlewares`]: `${service}-web-redirect`,
      [`${router}.rule`]: rule,
      [`${router}.entrypoints`]: 'websecure',
      [`${router}.service`]: service,
      ...Object.fromEntries(Object.entries(tls).map(([key, value]) => [`${router}.${key}`, value])),
      ...(this.params.enableAuth && { [`${router}.middlewares`]: 'runtipi' }),
    });
  }

  addExposedLabels() {
    const { exposed, appId, storeId, domain } = this.params;
    if (exposed) {
      const certificate: Record<string, string | boolean> = supportsPublicCertificate(domain) ? { 'tls.certresolver': 'myresolver' } : { tls: true };
      this.route(`${appId}-${storeId}`, 'Host(`${APP_DOMAIN}`)', certificate);
    }
    return this;
  }

  addExposedLocalLabels() {
    const { exposedLocal, appId, storeId, localSubdomain } = this.params;
    if (exposedLocal) this.route(`${appId}-${storeId}-local`, `Host(\`${localSubdomain || `${appId}-${storeId}`}.\${LOCAL_DOMAIN}\`)`, { tls: true });
    return this;
  }

  build() {
    return this.labels;
  }
}
