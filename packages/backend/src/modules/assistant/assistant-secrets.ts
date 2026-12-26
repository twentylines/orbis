import { isRecord } from '@/common/values';
export const privateName =
  /password|passwd|passphrase|secret|token|credential|private.?key|api.?key|access.?key|auth.?key|authorization|cookie|vapid|seed|salt/i;
const reference = /\{\{secret:([\w-]+)\}\}/g;
const destinations: Record<string, string[]> = {
  install_app: ['settings'],
  change_app_settings: ['settings'],
  app_request: ['headers', 'json', 'form', 'body'],
  write_app_file: ['text'],
  run_in_app: ['stdin'],
  run_on_server: ['stdin'],
};
import { randomBytes } from 'node:crypto';
import { ToolError } from '../agent-access/agent-input';

type Secret = { value: string; app?: string; reveal?: boolean };
export class Secrets {
  private readonly entries = new Map<string, Secret>();
  private readonly jars = new Map<string, Map<string, string>>();
  cookies(app: string) {
    const jar = this.jars.get(app) ?? new Map<string, string>();
    this.jars.set(app, jar);
    this.dirty = true;
    return jar;
  }
  dirty = false;
  constructor(saved?: string) {
    if (saved) {
      const { entries, jars } = JSON.parse(saved);
      for (const [name, entry] of entries) this.entries.set(name, entry);
      for (const [app, cookies] of jars) this.jars.set(app, new Map(cookies));
    }
  }
  serialize() {
    return JSON.stringify({ entries: [...this.entries], jars: [...this.jars].map(([key, jar]) => [key, [...jar]]) });
  }
  put(name: string, value: string, app?: string, reveal = false) {
    if (!value || Buffer.byteLength(value) > 16384 || this.entries.size >= 256)
      throw new ToolError('Too many private values or value too large. Start another conversation.');
    const base = name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'key';
    let key = base;
    for (let n = 2; this.entries.has(key); n++) key = `${base}_${n}`;
    this.entries.set(key, { value, app, reveal });
    this.dirty = true;
    return `{{secret:${key}}}`;
  }
  generate(name: string, app: string) {
    return this.put(name, randomBytes(24).toString('base64url'), app, true);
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
    for (const [name, entry] of this.entries) if (entry.value === value && entry.app === app) return `{{secret:${name}}}`;
    return this.put(key, value, app);
  }

  mask(text: string, hidden = false) {
    if (!this.entries.size && !this.jars.size) return text;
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
    for (const [name, entry] of this.entries) add(entry.value, `{{secret:${name}}}`);
    for (const jar of this.jars.values()) for (const value of jar.values()) add(value, '[hidden]');
    const replacements = [...variants].sort(([a], [b]) => b.length - a.length);
    return text
      .split(/(\{\{secret:[\w-]+\}\})/g)
      .map((part, index) => {
        if (index % 2) return part;
        let out = part;
        for (const [literal, replacement] of replacements) {
          if (!out.includes(literal)) continue;
          out = out
            .split(/(\{\{secret:[\w-]+\}\}|\[hidden\])/g)
            .map((piece, i) => (i % 2 ? piece : piece.replaceAll(literal, () => replacement)))
            .join('');
          if (out.length > 2 * 1024 * 1024) return '[hidden]';
        }
        return out;
      })
      .join('');
  }

  capture(text: string, app?: string): string {
    const trimmed = text.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = undefined;
      }
      if (parsed && typeof parsed === 'object') {
        const safe = this.clean(parsed, app);
        if (JSON.stringify(safe) !== JSON.stringify(parsed)) return JSON.stringify(safe);
      }
    }
    const save = (name: string, value: string) => (value.includes('{{secret:') ? this.mask(value) : this.setting(name, value, app));
    const safe = text
      .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, (value) => save('privateKey', value))
      .replace(
        /<([\w.-]*(?:apikey|password|secret|token|privatekey|accesskey|passphrase)[\w.-]*)>([^<]+)/gi,
        (_, name, value) => `<${name}>${save(name, value)}`,
      )
      .replace(/(\b(?:basic|bearer)\s+)([^\s"',]+)/gi, (_, prefix, value) => prefix + save('authorization', value))
      .replace(/(temporary password[^\n:]*:\s*)([^\s]+)/gi, (_, prefix, value) => prefix + save('password', value))
      .replace(
        /((?:^|[\s?&,;]|(?<!\{)\{(?!\{))["']?([\w.-]*(?:password|passwd|passphrase|secret|token|credential|api[._-]?key|private[._-]?key|access[._-]?key|auth[._-]?key|authorization|cookie|seed|salt)[\w.-]*)["']?\s*[:=]\s*)(?:"([^"\n]*)"|'([^'\n]*)'|([^\n\r&,;]+))/gim,
        (_match, prefix, key, double, single, bare) =>
          prefix + (double !== undefined ? `"${save(key, double)}"` : single !== undefined ? `'${save(key, single)}'` : save(key, bare)),
      )
      .replace(/(\w+:\/\/[^\s/@:]+:)([^@\s]+)@/g, (_, prefix, password) => `${prefix}${save('password', password)}@`);
    return this.mask(safe);
  }

  clean(value: unknown, app?: string, depth = 0): unknown {
    if (depth > 32) return '[hidden]';
    if (typeof value === 'string') return this.capture(value, app);
    if (Array.isArray(value)) return value.map((v) => this.clean(v, app, depth + 1));
    if (!isRecord(value)) return value;
    const named = String(value.env_variable ?? value.name ?? '');
    const entries = Object.entries(value).map(([key, item]) => {
      const field = (key === 'value' || key === 'default') && (privateName.test(named) || value.type === 'password' || value.type === 'random');
      if ((privateName.test(key) || field) && typeof item === 'string') return [key, this.setting(field ? named : key, item, app)];
      return [key, this.clean(item, app, depth + 1)];
    });
    const result = Object.fromEntries(entries);
    if (depth === 0) {
      const scrub = (child: unknown): unknown =>
        typeof child === 'string'
          ? this.mask(child)
          : Array.isArray(child)
            ? child.map(scrub)
            : isRecord(child)
              ? Object.fromEntries(Object.entries(child).map(([k, v]) => [this.mask(k), scrub(v)]))
              : child;
      return scrub(result);
    }
    return result;
  }

  references(tool: string, input: Record<string, unknown>) {
    const names = new Set<string>();
    for (const [key, value] of Object.entries(input)) {
      const matches = JSON.stringify(value)?.matchAll(reference) ?? [];
      for (const match of matches) {
        const name = String(match[1]);
        if (!this.entries.has(name)) throw new ToolError('Unknown secret. Ask for it again.');
        if (!destinations[tool]?.includes(key))
          throw new ToolError('Use a private value only in request data, app settings, file contents or command stdin.');
        names.add(name);
      }
    }
    const transfer = [...names].some((name) => !input.app || this.entries.get(name)?.app !== input.app);
    return { names: [...names], transfer };
  }
  resolve(tool: string, input: Record<string, unknown>) {
    this.references(tool, input);
    const visit = (value: unknown): unknown => {
      if (typeof value === 'string') return value.replace(reference, (_match, name) => this.entries.get(name)?.value ?? '');
      if (Array.isArray(value)) return value.map(visit);
      if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, visit(item)]));
      return value;
    };
    return visit(input) as Record<string, unknown>;
  }
}
