import { randomBytes } from 'node:crypto';
import { ToolError } from '../agent-access/agent-input';

type Secret = { value: string; app?: string; reveal?: boolean };
export class Secrets {
  private readonly entries = new Map<string, Secret>();
  dirty = false;
  constructor(saved?: string) {
    if (saved) for (const [name, entry] of JSON.parse(saved)) this.entries.set(name, entry);
  }
  serialize() {
    return JSON.stringify([...this.entries]);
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
