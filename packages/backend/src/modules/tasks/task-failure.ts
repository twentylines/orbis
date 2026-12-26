import { HIDDEN, hideWrittenSecrets } from '@runtipi/common/schemas/written-secrets';
import { taskErrorLimit, taskLogLimit } from '@runtipi/common/schemas/task-history';

export type TaskFailure = { error?: string; log?: string };

type Settings = Record<string, unknown>;
const PUBLIC_SETTINGS = new Set([
  ...['port', 'exposed', 'exposedLocal', 'openPort', 'domain', 'isVisibleOnGuestDashboard', 'enableAuth', 'localSubdomain', 'maxBackups'],
  ...['skipEnv', 'skipPull', 'skipRun', 'forcePull'],
  ...['LOCAL_DOMAIN', 'TZ', 'INTERNAL_IP', 'APP_PORT', 'APP_URN', 'APP_ID', 'APP_NAME', 'APP_STORE_ID', 'ROOT_FOLDER_HOST', 'APP_DATA_DIR'],
  ...['APP_IMAGE_TAG', 'APP_EXPOSED', 'APP_HOST', 'APP_PROTOCOL', 'APP_DOMAIN', 'APP_LOCAL_DOMAIN', 'APP_EXPOSED_DOMAIN', 'VAPID_PUBLIC_KEY'],
]);
const SECRET_NAME = /pass|secret|token|key|credential|auth|salt|dsn|(?<![a-z])(?:pin|otp)(?![a-z])/i;

/** Half a character cannot be encoded or stored. */
const wellFormed = (text: string) => Buffer.from(text).toString();
const meaningless = (value: string) => value.length < 3 || /^(?:true|false|null|none|undefined)$/i.test(value);
const ordinary = (value: string) => value.length < 4 || /^\d{1,5}$/.test(value);

/** Everything the user or Orbis set for this app is hidden, because any field can hold a secret. */
function secretValues(settings: Settings[]) {
  const values = new Set<string>();
  for (const [name, raw] of settings.flatMap(Object.entries<unknown>)) {
    if (PUBLIC_SETTINGS.has(name) || !['string', 'number'].includes(typeof raw)) continue;
    const value = String(raw).trim();
    if (meaningless(value) || (ordinary(value) && !SECRET_NAME.test(name))) continue;
    for (const part of [value, ...value.split(/\r?\n/).filter((line) => line.length >= 8)]) {
      for (const written of [part, encodeURIComponent(wellFormed(part)), JSON.stringify(part).slice(1, -1)]) values.add(written);
    }
  }
  return [...values].sort((left, right) => right.length - left.length);
}

export function hideSecrets(text: string, ...settings: Settings[]) {
  let shown = text;
  for (const value of secretValues(settings)) shown = shown.replaceAll(value, HIDDEN);
  return hideWrittenSecrets(shown);
}

const plain = (text: string) =>
  wellFormed(text)
    // biome-ignore lint/suspicious/noControlCharactersInRegex: Terminal colours and control bytes have no meaning in a record.
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\r(?=\n)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    .trim();

/** The cause is often the last thing an error says. The limit stays, because an older Orbis refuses a history with longer texts. */
export function failureReason(message: string | undefined, ...settings: Settings[]) {
  const reason = hideSecrets(plain(message ?? ''), ...settings).replace(/^(?:\w*Error: )+/, '');
  if (reason.length <= taskErrorLimit) return reason || undefined;
  const start = taskErrorLimit / 3;
  return `${wellFormed(reason.slice(0, start))}…${wellFormed(reason.slice(start + 1 - taskErrorLimit))}`;
}

/** The newest whole lines that fit. */
export function failureLog(text: string, ...settings: Settings[]) {
  const shown = hideSecrets(plain(text), ...settings);
  if (shown.length <= taskLogLimit) return shown || undefined;
  const end = shown.slice(-taskLogLimit);
  return wellFormed(end.slice(end.indexOf('\n') + 1));
}

/** Reasons and logs describe the server, so only operators get them. Everyone else gets the plain outcome. */
export function detailsFor<T extends TaskFailure>(user: { operator?: boolean } | undefined, value: T): T {
  if (user?.operator === true) return value;
  const { error: _error, log: _log, ...outcome } = value;
  return outcome as T;
}
