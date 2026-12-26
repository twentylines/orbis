import { settingsSchema } from '@/app.dto';
import { setTimeout as wait } from 'node:timers/promises';
import { NETWORK_SETTINGS, parseTrustedProxyIps } from '@/core/config/configuration.service';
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
export function serverChanges({ expected, ...input }: Values, before: Values, skipped: string[] = []) {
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
  if (expected !== undefined) {
    if (!isRecord(expected) || Object.keys(changes).some((key) => !Object.hasOwn(expected, key)))
      throw new ToolError('Send the original undo arguments, including the expected values.');
    for (const key of Object.keys(changes))
      if (before[key] !== expected[key]) {
        skipped.push(key);
        delete changes[key];
      }
    if (!Object.keys(changes).length) throw new ToolError('Those settings changed since the original edit. Orbis kept their newer values.');
  }
  const next = { ...before, ...changes };
  if ((changes.port !== undefined || changes.sslPort !== undefined) && next.port === next.sslPort)
    wrong.push('Choose different HTTP and HTTPS ports.');
  if (wrong.length) throw new ToolError(notUnderstood(wrong, hint));
  return changes;
}

export async function saveSettings(input: Values, api: AgentApi, signal?: AbortSignal) {
  const read = async () => (await desktopContext(api)).userSettings;
  const before = await read();
  const skipped: string[] = [];
  const changes = serverChanges(input, before, skipped);
  const undo = Object.fromEntries(
    Object.keys(changes)
      .filter((key) => before[key] !== changes[key])
      .map((key) => [key, before[key]]),
  );
  if (!Object.keys(undo).length) return readBack(changes, before, read);
  const body =
    input.expected === undefined ? changes : { ...changes, expected: Object.fromEntries(Object.keys(changes).map((key) => [key, before[key]])) };
  const receipt = await api.patch('/user-settings', {}, body);
  const expected = Object.fromEntries(Object.keys(undo).map((key) => [key, changes[key]]));
  const reversible = [...Object.values(undo), ...Object.values(expected)].every(
    (value) => value !== undefined && (typeof value !== 'string' || hidePaths(value) === value),
  );
  const result = isRecord(receipt) ? receipt : {};
  const kept = skipped.length ? { skipped, note: 'Orbis kept newer values for the skipped settings.' } : {};
  let outcome: Values = kept;
  if (result.networkChange) {
    const id = result.networkChange;
    const until = Date.now() + 20 * 60_000;
    let progress: unknown;
    let failures = 0;
    while (!signal?.aborted && Date.now() < until) {
      progress = await api.get('/user-settings/network/:id', { id }).catch(() => null);
      if (isRecord(progress)) {
        if (progress.state !== 'running') break;
        failures = 0;
      } else if (++failures >= 3) break;
      await wait(1000, undefined, { signal }).catch(() => undefined);
    }
    const current = await read().catch(() => null);
    const check = async (network: boolean) => {
      const wanted = Object.fromEntries(Object.entries(changes).filter(([key]) => (NETWORK_SETTINGS as readonly string[]).includes(key) === network));
      return Object.keys(wanted).length ? readBack(wanted, before, async () => current) : undefined;
    };
    const network = await check(true);
    const general = await check(false);
    outcome = { ...kept, progress, network, general };
    if (!isRecord(progress) || progress.state !== 'complete')
      return {
        ...result,
        ...outcome,
        verified: false,
        pending: !isRecord(progress) || progress.state === 'running',
        message:
          isRecord(progress) && progress.state === 'undone'
            ? 'Orbis rolled back the network change. Other settings may have been saved.'
            : 'The network change could not be confirmed. Check network_change with this id before retrying.',
      };
    const checked = await readBack(changes, before, async () => current);
    return finish(checked);
  }
  return finish(await readBack(changes, before, read));

  function finish(checked: Awaited<ReturnType<typeof readBack>>) {
    return {
      ...result,
      ...outcome,
      ...checked,
      ...(reversible && checked.verified && { undo: { tool: 'set_server_settings', arguments: { ...undo, expected } } }),
      addresses: checked.verified ? serverAddresses({ ...before, ...changes }) : undefined,
    };
  }
}
