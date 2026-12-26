import { privateName, Secrets } from '../assistant/assistant-secrets';
import { ToolError } from './agent-input';

export const HIDDEN = '[hidden]';

export const hidesSetting = (field: { env_variable: string; type: string }) =>
  field.type === 'password' || field.type === 'random' || privateName(field.env_variable);

/** Hides the values of an app's secret settings, by the type the app declares and by name. */
export function hideSecretSettings(config: Record<string, unknown>, fields: { env_variable: string; type: string }[]) {
  const declared = new Set(fields.filter(hidesSetting).map((field) => field.env_variable));
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => [
      key,
      value !== undefined && value !== null && value !== '' && (declared.has(key) || privateName(key)) ? HIDDEN : value,
    ]),
  );
}

const address = /((?:\b[a-z][a-z0-9+.-]*:)?\/\/)([^\s"'<>`\\]+)/gi;
const secretOption = /([?&;]([^=\s&#?]+)=)[^\s&#"'<>]+/gi;
const uuid = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i;
/** Addresses for webhooks and shared pages carry their secret in the path. */
const isRandom = (part: string) => uuid.test(part) || (part.match(/[a-z0-9]{16,}/gi) ?? []).some((run) => /\d/.test(run) && /[a-z]/i.test(run));

function hideInAddress(scheme: string, rest: string) {
  const at = rest.lastIndexOf('@');
  const authority = /^[^/?#]*/.exec(rest)?.[0] ?? '';
  // A password may hold an unescaped slash, so a colon without a port also starts one.
  const signsIn = authority.includes('@') || (at > 0 && /:(?!\d*$)/.test(authority));
  const place = signsIn ? rest.slice(at + 1) : rest;
  const [, path = '', query, fragment] = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(place) ?? [];
  const parts = path.split('/').map((part, index) => (index && isRandom(part) ? HIDDEN : part));
  return `${scheme}${signsIn ? `${HIDDEN}@` : ''}${parts.join('/')}${query && query.length > 1 ? `?${HIDDEN}` : (query ?? '')}${fragment ? `#${HIDDEN}` : ''}`;
}

/** Keeps where an address leads, and hides what could let somebody in there. */
export const hideCredentials = (text: string) =>
  text
    .replace(address, (_match, scheme: string, rest: string) => hideInAddress(scheme, rest))
    .replace(secretOption, (match, prefix, name) => (privateName(name) || /^key$|auth|sig|session|sid|code/i.test(name) ? prefix + HIDDEN : match));

const word = /^(?:[A-Z]?[a-z]+(?:[-_.][A-Za-z]?[a-z]+)*|v?\d{1,4}|\[hidden\]|)$/;
const beforeSecret = /^(?:s|sh|p|i|d|f|r|shares?|shared|public|invites?|join|web-?hooks?|hooks?|tokens?|keys?|links?|drop|reset|verify)$/i;
const requested = /(\b(?:GET|POST|PUT|PATCH|DELETE|HEAD) )(\/[^\s"'<>`\\]*)/g;
const hideParts = (path: string) =>
  path
    .split('/')
    .map((part, index, parts) => (word.test(part) && !(part && beforeSecret.test(parts[index - 1] ?? '')) ? part : HIDDEN))
    .join('/');

/** For text that nobody chose word by word, such as logs: of a path only plain words stay. A secret without a sign of being one still passes. */
export const hidePaths = (text: string) =>
  hideCredentials(text)
    .replace(address, (_match, scheme: string, rest: string) => {
      const [, place = '', path = '', end = ''] = /^([^/?#]*)([^?#]*)(.*)$/.exec(rest) ?? [];
      return scheme + place + hideParts(path) + end;
    })
    .replace(requested, (_match, method: string, target: string) => {
      const [, path = '', end = ''] = /^([^?#]*)(.*)$/.exec(target) ?? [];
      return method + hideParts(path) + end;
    });

/** Only where it leads. The rest of an address that a person saved can be what lets somebody in. */
export function onlyPlace(saved: unknown) {
  if (!saved) return saved;
  const url = URL.parse(String(saved));
  if (!url?.host) return HIDDEN;
  return `${url.protocol}//${url.host}${url.pathname.length > 1 || url.search || url.hash || url.username || url.password ? `/${HIDDEN}` : ''}`;
}

export const hideSecretLines = (text: string) => new Secrets().clean(text, undefined, hidePaths) as string;

/** Puts back the values that were hidden when this text was read, so an edit never overwrites a secret it could not see. */
export function restoreSecretLines(edited: string, saved: string) {
  const originals = new Map<string, Set<string>>();
  const shown = hideSecretLines(saved).split('\n');
  const lines = saved.split('\n');
  if (shown.length !== lines.length && edited.includes(HIDDEN)) throw new ToolError('Give the full value of the hidden lines.');
  for (const [index, line] of lines.entries()) {
    const hidden = shown[index] ?? line;
    if (hidden !== line) originals.set(hidden.trim(), (originals.get(hidden.trim()) ?? new Set()).add(line.trim()));
  }
  return edited
    .split('\n')
    .map((line) => {
      if (!line.includes(HIDDEN)) return line;
      const found = [...(originals.get(line.trim()) ?? [])];
      if (found.length !== 1)
        throw new ToolError(`Orbis cannot tell which saved value belongs to "${line.trim()}". Give the full value of that line.`);
      return line.slice(0, line.length - line.trimStart().length) + found[0];
    })
    .join('\n');
}

/** Drops secret-looking values from any API answer. */
export function hideSecretsDeep(value: unknown, filter = hideCredentials): unknown {
  return new Secrets().clean(value, undefined, filter);
}
