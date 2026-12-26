import YAML from 'yaml';
import { isRecord } from '../values';

/** The proxy's own settings, so that it believes only these other proxies about who is asking. */
export function traefikConfig(template: string, trustedProxyIps: string[], current?: string | null) {
  const parsed = YAML.parse(template) as {
    entryPoints?: Record<string, { forwardedHeaders?: unknown }>;
  };

  const previous = current && !trustedProxyIps.length ? YAML.parse(current) : undefined;
  for (const entrypoint of ['web', 'websecure']) {
    parsed.entryPoints ??= {};
    parsed.entryPoints[entrypoint] ??= {};
    const entryPoint = parsed.entryPoints[entrypoint];

    const currentForwardedHeaders = entryPoint.forwardedHeaders;
    const trusted = trustedProxyIps.length ? trustedProxyIps : previous?.entryPoints?.[entrypoint]?.forwardedHeaders?.trustedIPs;
    if (!Array.isArray(trusted) || !trusted.length) {
      if (isRecord(currentForwardedHeaders)) {
        delete (currentForwardedHeaders as { trustedIPs?: string[] }).trustedIPs;
        if (Object.keys(currentForwardedHeaders).length === 0) {
          delete entryPoint.forwardedHeaders;
        }
      }
      continue;
    }

    if (!isRecord(currentForwardedHeaders)) {
      entryPoint.forwardedHeaders = {};
    }

    const forwardedHeaders = entryPoint.forwardedHeaders as { trustedIPs?: string[] } & Record<string, unknown>;
    forwardedHeaders.trustedIPs = [...new Set(trusted)];
  }

  return YAML.stringify(parsed);
}
