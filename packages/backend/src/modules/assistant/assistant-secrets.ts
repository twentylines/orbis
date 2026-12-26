import { isRecord } from '@/common/values';
import { tokens as designValues } from '@runtipi/common/schemas/theme/registry';
import { randomBytes } from 'node:crypto';
import { ToolError } from '../agent-access/agent-input';

export const jellyfinClient = 'MediaBrowser Client="Orbis", Device="Orbis", DeviceId="Orbis", Version="1.0"';

export function privateName(name: string) {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z])([A-Z][a-z])/g, '$1_$2')
    .toLowerCase();
  const compact = words.replace(/[^a-z0-9]/g, '');
  if (
    /(?:expires(?:at|in)?|expiry|expiration(?:date|time)?|lifetime|ttl|required|enabled|secure|type|name|count|length|url|time|timeout|duration|minutes|seconds|days)$/.test(
      compact,
    )
  )
    return false;
  if (/^(?:sid|csrf|authcode)$/.test(compact)) return true;
  if (/(?:seedratio|seedcriteria)$/.test(compact)) return false;
  return (
    /password|passwd|passphrase|secret|token|credential|privatekey|apikey|accesskey|authkey|authorization|cookie|vapid/.test(compact) ||
    /(?:^|[^a-z0-9])(?:seed|salt|pin|pwd|pass)(?:$|[^a-z0-9])/.test(words) ||
    /[^a-z0-9]key$/.test(words) ||
    name === 'KEY'
  );
}

const isDesign = (key: string, value: unknown) =>
  Object.hasOwn(designValues, key) &&
  (typeof value === 'number' ||
    typeof value === 'boolean' ||
    (typeof value === 'string' && (key === 'font' ? /^(?:[a-z-]{1,20}|assets\/[\w./-]{1,80}\.woff2)$/ : /^#[\da-f]{3,8}$/i).test(value)));

/** The "tokens" of a theme are its colours and sizes. */
const themeTokens = (key: string, item: unknown) =>
  key === 'tokens' && isRecord(item) && Object.entries(item).some(([name, value]) => isDesign(name, value))
    ? Object.fromEntries(Object.entries(item).map(([name, value]) => [name, isDesign(name, value) ? value : '[hidden]']))
    : undefined;

function mapJson(text: string, visit: (value: unknown) => unknown) {
  if (!/^\s*[[{"]/.test(text)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  const safe = JSON.stringify(visit(parsed));
  return safe === JSON.stringify(parsed) ? text : safe;
}

type Save = (name: string, value: string) => string;

function assignments(text: string, save: Save) {
  const sections = /^([ \t]*\[{1,2}([^\]\r\n]+)\]{1,2}[^\r\n]*\r?\n)([\s\S]*?)(?=^[ \t]*\[|(?![\s\S]))/gm;
  const source = text.replace(sections, (match, header, name, body) => (privateName(name) && body ? `${header}${save(name, body)}\n` : match));
  const keys = /(?:^|[\s?&,;[]|(?<!\{)\{(?!\{))["']?([\w.-]+(?:[ \t]+key)?)["']?[ \t]*[:=][ \t]*/gim;
  let start = 0;
  let safe = '';
  for (const match of source.matchAll(keys)) {
    const key = match[1];
    if (match.index < start || !key || !privateName(key)) continue;
    const at = match.index + match[0].length;
    const rest = source.slice(at);
    const line = /^[^\r\n]*/.exec(rest)?.[0] ?? '';
    const quote = /^(?:"""|'''|"|')/.exec(line)?.[0];
    let end = at + line.length;
    if (quote) {
      const close = source.indexOf(quote, at + quote.length);
      end = close < 0 ? source.length : close + quote.length;
      while (end < source.length && (source[end - quote.length - 1] === '\\' || (quote === "'" && source[end] === "'"))) {
        const next = source.indexOf(quote, end + Number(quote === "'"));
        end = next < 0 ? source.length : next + quote.length;
      }
    } else if (/^[{[]/.test(line) && !line.startsWith('{{secret:') && !line.startsWith('[hidden]')) {
      const close = source.lastIndexOf(line.startsWith('[') ? ']' : '}');
      end = close < at ? source.length : close + 1;
    } else if (/^(?:[|>][\d+-]*)?\s*(?:#.*)?$/.test(line)) {
      const indent = /^\s*/.exec(source.slice(source.lastIndexOf('\n', at - 1) + 1, at))?.[0].length ?? 0;
      for (const row of source.slice(end).matchAll(/\r?\n([^\r\n]*)/g)) {
        const next = row[1] ?? '';
        if (next.trim() && next.search(/\S/) <= indent && !/^\s*-\s/.test(next)) break;
        end += row[0].length;
      }
    } else if (/^[?&;]/.test(match[0])) {
      end = at + (line.split(/[&#;\s]/, 1)[0]?.length ?? 0);
    }
    const raw = source.slice(at, end);
    if (!raw || /^\$\{[\w.-]+\}$/.test(raw)) continue;
    const quoted = quote && raw.endsWith(quote) && raw.length >= quote.length * 2;
    const value = quoted ? raw.slice(quote.length, -quote.length) : raw;
    safe += source.slice(start, at) + (quoted ? quote + save(key, value) + quote : save(key, value));
    start = end;
  }
  return safe + source.slice(start);
}

const reference = /\{\{secret:([\w-]+)\}\}/g;
const destinations: Record<string, string[]> = {
  run_orbis_action: ['proof'],
  install_app: ['settings'],
  change_app_settings: ['settings'],
  app_request: ['headers', 'json', 'form', 'body'],
  write_app_file: ['text'],
  run_in_app: ['stdin'],
  run_on_server: ['stdin'],
};
type Secret = { setup?: string; action?: string; field?: string; value: string; app?: string; reveal?: boolean; captured?: boolean };
export class Secrets {
  private readonly entries = new Map<string, Secret>();
  private readonly jars = new Map<string, Map<string, string>>();
  private saved = new Set<string>();
  retain(text: string) {
    this.saved = new Set(Array.from(text.matchAll(reference), (match) => String(match[1])));
  }
  cookies(app: string) {
    const jar = this.jars.get(app) ?? new Map<string, string>();
    this.jars.set(app, jar);
    this.dirty = true;
    return jar;
  }
  dirty = false;
  constructor(saved?: string | Secrets) {
    if (saved instanceof Secrets) {
      this.jars = saved.jars;
      for (const [name, entry] of saved.entries) this.entries.set(name, { ...entry });
    } else if (saved) {
      const { entries, jars } = JSON.parse(saved);
      for (const [name, entry] of entries) this.entries.set(name, entry);
      for (const [app, cookies] of jars) this.jars.set(app, new Map(cookies));
    }
  }
  serialize() {
    return JSON.stringify({ entries: [...this.entries], jars: [...this.jars].map(([key, jar]) => [key, [...jar]]) });
  }
  put(name: string, value: string, app?: string, reveal = false, captured = false, action?: string, setup?: string) {
    if (!value || Buffer.byteLength(value) > 16384) throw new ToolError('Private value too large.');
    const full = this.entries.size >= 256;
    if (full) {
      const oldest = [...this.entries].find(([key, entry]) => entry.captured && !this.saved.has(key));
      if (!oldest) {
        if (captured) return '[hidden]';
        throw new ToolError('All private values are still in use. Start another conversation.');
      }
      this.entries.delete(oldest[0]);
    }
    const base = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'key';
    let key = full ? `${base}_${randomBytes(8).toString('hex')}` : base;
    for (let n = 2; this.entries.has(key); n++) key = `${base}_${n}`;
    this.entries.set(key, { value, app, reveal, captured, setup, ...(action && { action, field: name }) });
    this.dirty = true;
    return `{{secret:${key}}}`;
  }
  forSetup(tool: string, input: Record<string, unknown>, scope: string) {
    const { names, missing, transfer } = this.references(tool, input, true);
    return !transfer && !missing.length && names.every((name) => this.entries.get(name)?.setup === scope);
  }
  generate(name: string, app: string, setup?: string) {
    return this.put(name, randomBytes(24).toString('base64url'), app, true, false, undefined, setup);
  }
  reveal(name: string) {
    const entry = this.entries.get(name);
    if (!entry?.reveal) return;
    entry.reveal = false;
    this.dirty = true;
    return entry.value;
  }
  setting(key: string, value: string, app?: string) {
    if (value.includes('{{secret:')) return this.mask(value);
    if (!value || value === '[hidden]' || /^\*+$/.test(value)) return value;
    for (const [name, entry] of this.entries) if (entry.value === value && (entry.action || entry.app === app)) return `{{secret:${name}}}`;
    return this.put(key, value, app, false, true);
  }

  mask(text: string, hidden = false) {
    return this.scrub(text, hidden) as string;
  }

  private scrub(value: unknown, hidden = false, captured?: Set<string>) {
    if (!this.entries.size && !this.jars.size) return value;
    const variants = new Map<string, string>();
    const add = (value: string, ref: string) => {
      if (!value) return;
      const encoded = encodeURIComponent(Buffer.from(value).toString());
      for (const v of [
        value,
        encoded,
        encoded.replaceAll('%20', '+'),
        encoded.replace(/%[\da-f]{2}/gi, (s) => s.toLowerCase()),
        JSON.stringify(value).slice(1, -1),
        Buffer.from(value).toString('base64'),
        Buffer.from(value).toString('base64url'),
      ])
        variants.set(v, hidden ? '[hidden]' : ref);
    };
    if (captured) for (const item of captured) add(item, '[hidden]');
    for (const [name, entry] of this.entries) if (!entry.captured || entry.value.length >= 6) add(entry.value, `{{secret:${name}}}`);
    for (const jar of this.jars.values()) for (const value of jar.values()) add(value, '[hidden]');
    const replacements = [...variants].sort(([a], [b]) => b.length - a.length);
    const replace = (text: string) =>
      text
        .split(/(\{\{secret:[\w-]+\}\})/g)
        .map((part, index) => {
          if (index % 2 || !part) return part;
          let out = part;
          for (const [literal, replacement] of replacements) {
            if (!out.includes(literal)) continue;
            out = out
              .split(/(\{\{secret:[\w-]+\}\}|\[hidden\])/g)
              .map((piece, i) =>
                i % 2
                  ? piece
                  : piece.replaceAll(literal, (_, at: number) => {
                      if (literal.length < 6 && /[\p{L}\p{N}_]/u.test(piece.charAt(at - 1) + piece.charAt(at + literal.length))) return literal;
                      return replacement;
                    }),
              )
              .join('');
            if (out.length > 2 * 1024 * 1024) return '[hidden]';
          }
          return out;
        })
        .join('');
    const visit = (child: unknown, depth = 0): unknown => {
      if (depth > 32) return '[hidden]';
      const next = (item: unknown) => visit(item, depth + 1);
      if (typeof child === 'string') return variants.get(child) ?? mapJson(child, next) ?? replace(child);
      if (Array.isArray(child)) return child.map(next);
      if (isRecord(child)) return Object.fromEntries(Object.entries(child).map(([k, v]) => [replace(k), next(v)]));
      return child;
    };
    return visit(value);
  }

  capture(text: string, app?: string): string {
    return this.clean(text, app) as string;
  }

  private detect(text: string, save: Save): string {
    const safe = text
      .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, (value) => save('privateKey', value))
      .replace(
        /<([\w.-]*(?:apikey|password|secret|token|privatekey|accesskey|passphrase)[\w.-]*)>([^<]+)/gi,
        (_, name, value) => `<${name}>${save(name, value)}`,
      )
      .replace(/(\b(?:basic|bearer)\s+)([^\s"',]+)/gi, (_, prefix, value) => prefix + save('authorization', value))
      .replace(/(temporary password[^\n:]*:\s*)([^\s]+)/gi, (_, prefix, value) => prefix + save('password', value))
      .replace(
        /(\/\/|^|[\s"'=])([^@\s/:"']+:(?!\/\/)[^\s"']+)@(?!sha256:)/gi,
        (_, prefix, credentials) => `${prefix}${save('credentials', credentials)}@`,
      );
    return assignments(safe, save);
  }

  clean(value: unknown, app?: string, hide?: (text: string) => string): unknown {
    const captured = new Set<string>();
    const found = (name: string, text: string) => {
      if (hide || !text || /^\*+$/.test(text) || Buffer.byteLength(text) > 16384) return '[hidden]';
      if (text.includes('{{secret:') && !/^\{\{secret:[\w-]+\}\}$/.test(text)) return '[hidden]';
      const result = this.setting(name, text, app);
      if (result !== text && text.length >= 6 && !text.includes('{{secret:')) captured.add(text);
      return result;
    };
    const collect = (child: unknown, depth = 0): unknown => {
      if (depth > 32) return '[hidden]';
      const next = (item: unknown) => collect(item, depth + 1);
      if (typeof child === 'string') return mapJson(child, next) ?? this.detect(hide ? hide(child) : child, found);
      if (Array.isArray(child)) return child.map(next);
      if (!isRecord(child)) return child;
      const named = String(child.env_variable ?? child.name ?? '');
      return Object.fromEntries(
        Object.entries(child).map(([key, item]) => {
          const field = (key === 'value' || key === 'default') && (privateName(named) || child.type === 'password' || child.type === 'random');
          if (key.toLowerCase() === 'authorization' && item === jellyfinClient) return [key, item];
          const design = themeTokens(key, item);
          if (design) return [key, design];
          if (privateName(key) || field) return [key, typeof item === 'string' ? found(field ? named : key, item) : '[hidden]'];
          return [key, next(item)];
        }),
      );
    };
    return this.scrub(collect(value), false, captured);
  }

  forPeer(tool: string, input: Record<string, unknown>) {
    const { names } = this.references(tool, input, true);
    return names.flatMap((name) => {
      const entry = this.entries.get(name);
      return entry ? [{ name, value: entry.value }] : [];
    });
  }

  importValues(values: unknown) {
    if (!Array.isArray(values) || values.length > 256) throw new ToolError('Invalid private values.');
    for (const item of values) {
      if (
        !isRecord(item) ||
        typeof item.name !== 'string' ||
        !/^[-\w]{1,80}$/.test(item.name) ||
        typeof item.value !== 'string' ||
        !item.value ||
        item.value.length > 16384
      )
        throw new ToolError('Invalid private value.');
      const old = this.entries.get(item.name);
      if (old && old.value !== item.value) throw new ToolError('Use a distinct name for this private value.');
      if (!old && this.entries.size >= 256) throw new ToolError('Start a new conversation.');
      this.entries.set(item.name, { value: item.value });
    }
  }

  references(tool: string, input: Record<string, unknown>, allowRemote = false) {
    const names = new Set<string>();
    if (tool === 'run_orbis_action' && isRecord(input.proof)) {
      for (const [field, ref] of Object.entries(input.proof)) {
        const name = typeof ref === 'string' && /^\{\{secret:([\w-]+)\}\}$/.exec(ref)?.[1];
        const entry = name && this.entries.get(name);
        if (!entry || !entry.action || entry.action !== input.action || entry.field !== field || allowRemote)
          throw new ToolError('Ask for this private field again using ask_person with forAction.');
      }
    }
    for (const [key, value] of Object.entries(input)) {
      const matches =
        JSON.stringify(value, (field, child) => {
          if (field.includes('{{secret:')) throw new ToolError('Keep private values out of field names.');
          return child;
        })?.matchAll(reference) ?? [];
      for (const match of matches) {
        const name = String(match[1]);
        if (this.entries.get(name)?.action && (tool !== 'run_orbis_action' || allowRemote))
          throw new ToolError('This private value belongs to an Orbis action.');
        if (!allowRemote && !this.entries.has(name)) throw new ToolError('Unknown secret. Ask for it again.');
        if (!destinations[tool]?.includes(key))
          throw new ToolError('Use a private value only in request data, app settings, file contents or command stdin.');
        names.add(name);
      }
    }
    const transfer = [...names].some((name) => !input.app || this.entries.get(name)?.app !== input.app);
    const local = [...names].filter((name) => this.entries.has(name));
    const missing = [...names].filter((name) => !this.entries.has(name));
    return { names: local, missing, transfer };
  }
  resolve(tool: string, input: Record<string, unknown>) {
    this.references(tool, input);
    const visit = (value: unknown): unknown => {
      if (typeof value === 'string') return value.replace(reference, (_match, name) => this.entries.get(name)?.value ?? '');
      if (Array.isArray(value)) return value.map(visit);
      if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
      return value;
    };
    const resolved = visit(input) as Record<string, unknown>;
    if (tool === 'app_request' && isRecord(input.form) && typeof input.form.json === 'string' && isRecord(resolved.form))
      resolved.form.json = mapJson(input.form.json, visit) ?? resolved.form.json;
    return resolved;
  }
}
