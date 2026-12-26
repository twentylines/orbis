import { settingsSchema } from '@/app.dto';
import { parseTrustedProxyIps } from '@/core/config/configuration.service';
import { secureAccessOrigin } from '@runtipi/common/schemas/addresses';
import { isRecord } from '@/common/values';
import { desktopContext, serverAddresses } from './addresses';
import type { AgentApi } from './agent-api';
import { notUnderstood, ToolError, type ToolInput } from './agent-input';
import { hidePaths, HIDDEN } from './agent-secrets';
import { fieldsOf, validate } from './tool-fields';
import { readBack } from './read-back';

type Values = Record<string, unknown>;
const schema = settingsSchema
  .omit('appDataPath', 'appsRepoUrl', 'demoMode', 'postgresPort', 'experimental_insecureCookie')
  .partial()
  .onUndeclaredKey('reject');
const numbers: ToolInput = {};
for (const key of ['eventsTimeout', 'maxBackups', 'port', 'sslPort'] as const) {
  const { $schema: _schema, ...bounds } = settingsSchema.get(key).out.toJsonSchema({ fallback: ({ base }) => base });
  numbers[key] = { ...bounds, type: 'integer', minimum: key === 'maxBackups' ? 0 : 1 } as ToolInput[string];
}
export const serverFields: ToolInput = {
  ...fieldsOf(schema),
  ...numbers,
  trustedProxyIps: { type: 'string', maxLength: 2048 },
  forwardAuthUrl: { type: 'string', maxLength: 2048, description: 'Forward authentication URL. Use http://runtipi:3000/api/auth/traefik for Orbis.' },
};
const hint = 'Use fields from get_server_settings. Send only changed values.';
export function serverChanges(input: Values, before: Values) {
  const changes = validate(schema, input, hint) as Values;
  const wrong = [];
  if (!Object.keys(changes).length || Object.values(input).includes(HIDDEN)) wrong.push('Name at least one setting with a real value.');
  if (changes.localDomain !== undefined && !secureAccessOrigin(changes.localDomain)) wrong.push('Use a local DNS name such as orbis.lan.');
  if (changes.domain && !secureAccessOrigin(changes.domain)) wrong.push('Use a domain without a protocol, port or path.');
  if (changes.domain === '') changes.domain = 'example.com';
  if (typeof changes.trustedProxyIps === 'string') {
    const { trustedProxyIps, invalidProxyIps } = parseTrustedProxyIps(changes.trustedProxyIps);
    if (invalidProxyIps.length) wrong.push('Use comma-separated IP addresses or CIDR ranges in trustedProxyIps.');
    changes.trustedProxyIps = trustedProxyIps.join(', ');
  }
  if (typeof changes.timeZone === 'string') {
    try {
      new Intl.DateTimeFormat('en', { timeZone: changes.timeZone });
    } catch {
      wrong.push('Use a time zone such as Europe/Paris.');
    }
  }
  if (typeof changes.forwardAuthUrl === 'string') {
    const url = URL.parse(changes.forwardAuthUrl);
    if (!url || !['http:', 'https:'].includes(url.protocol) || hidePaths(changes.forwardAuthUrl) !== changes.forwardAuthUrl)
      wrong.push('Use an HTTP or HTTPS address without credentials or private paths.');
  }
  const next = { ...before, ...changes };
  if ((changes.port !== undefined || changes.sslPort !== undefined) && next.port === next.sslPort)
    wrong.push('Choose different HTTP and HTTPS ports.');
  if (wrong.length) throw new ToolError(notUnderstood(wrong, hint));
  return changes;
}

export async function saveSettings(input: Values, api: AgentApi) {
  const read = async () => (await desktopContext(api)).userSettings;
  const before = await read();
  const changes = serverChanges(input, before);
  const undo = Object.fromEntries(
    Object.keys(changes)
      .filter((key) => before[key] !== changes[key])
      .map((key) => [key, before[key]]),
  );
  if (!Object.keys(undo).length) return readBack(changes, before, read);
  const receipt = await api.patch('/user-settings', {}, changes);
  const reversible = Object.values(undo).every((value) => value !== undefined && (typeof value !== 'string' || hidePaths(value) === value));
  const result = isRecord(receipt) ? receipt : {};
  if (isRecord(receipt) && receipt.networkChange) {
    const progress = await api.get('/user-settings/network/:id', { id: receipt.networkChange }).catch(() => null);
    if (!isRecord(progress) || progress.state === 'running')
      return { ...result, progress, pending: true, next: 'Follow network_change with the networkChange id before reporting success.' };
    if (progress.state !== 'complete')
      return {
        ...result,
        progress,
        verified: false,
        message: 'Orbis rolled back the network change. Read the current settings before trying again.',
      };
  }
  const checked = await readBack(changes, before, read);
  return {
    ...result,
    ...checked,
    ...(reversible && checked.verified && { undo: { tool: 'set_server_settings', arguments: undo } }),
    addresses: checked.verified ? serverAddresses({ ...before, ...changes }) : undefined,
  };
}
