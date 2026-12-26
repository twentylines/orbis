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
    for (let n = 2; this.entries.has(key); n++) key = base + '_' + n;
    this.entries.set(key, { value, app, reveal });
    this.dirty = true;
    return '{{secret:' + key + '}}';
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
}
