import type { SoundName } from '@runtipi/common/schemas/theme/registry';
import { takePrimedSound } from './sound-permission';

/** Where the sound of each event is. */
export type ThemeSounds = Partial<Record<SoundName, string>>;
type Decoded = { durationMs: number; bytes: number };
export interface SoundTransport<T extends Decoded> {
  resume(): Promise<boolean>;
  suspend(): Promise<void>;
  decode(bytes: ArrayBuffer): Promise<T>;
  play(buffer: T, gain: number, ended: () => void): () => void;
  close(): Promise<void>;
}
type Reader = (url: string, signal: AbortSignal) => Promise<ArrayBuffer>;
type Result = 'scheduled' | 'silent' | 'blocked' | 'limited' | 'stale' | 'failed';
/** What the server accepts for a sound of somebody's own. */
const MAX_ENCODED = 5 * 1024 * 1024;
const MAX_DECODED = 8 * 1024 * 1024;
const MAX_DURATION_MS = 10_000;
const MAX_CACHE = 4;
const MAX_ACTIVE = 3;
const MIN_INTERVAL_MS = 100;

export class ThemeSoundEngine<T extends Decoded> {
  private sounds: ThemeSounds = {};
  private transport: SoundTransport<T> | null = null;
  private cache = new Map<string, T>();
  private active = new Set<() => void>();
  private controller = new AbortController();
  private generation = 0;
  private unlocked = false;
  private visible = true;
  private muted = false;
  private volume = 1;
  private pending = false;
  private lastStart = Number.NEGATIVE_INFINITY;
  private disposed = false;

  constructor(
    private readonly reader: Reader,
    private readonly createTransport: () => SoundTransport<T>,
    private readonly now = () => performance.now(),
  ) {}

  use(sounds: ThemeSounds): void {
    this.reset();
    this.sounds = { ...sounds };
  }

  private reset(): void {
    this.generation++;
    this.controller.abort();
    this.controller = new AbortController();
    this.unlocked = false;
    this.sounds = {};
    this.cache.clear();
    for (const stop of this.active) stop();
    this.active.clear();
    const previous = this.transport;
    this.transport = null;
    if (previous) void previous.close().catch(() => undefined);
  }

  setPreferences(muted: boolean, volume: number): void {
    const next = Number.isFinite(volume) && volume >= 0 && volume <= 1 ? volume : 0;
    if (muted !== this.muted || next !== this.volume) {
      this.generation++;
      this.controller.abort();
      this.controller = new AbortController();
      this.stopAll();
    }
    this.muted = muted;
    this.volume = next;
  }

  private stopAll(): void {
    for (const stop of this.active) stop();
    this.active.clear();
  }

  async setVisible(visible: boolean): Promise<void> {
    this.visible = visible;
    if (!visible) {
      this.generation++;
      this.controller.abort();
      this.controller = new AbortController();
      this.stopAll();
      this.unlocked = false;
      if (this.transport) await this.transport.suspend().catch(() => undefined);
    }
  }

  // Call synchronously from a trusted user gesture. Browser policy can still refuse it.
  async unlock(): Promise<boolean> {
    if (this.disposed || !this.visible || this.muted || this.volume <= 0 || Object.keys(this.sounds).length === 0) return false;
    const generation = this.generation;
    this.unlocked = false;
    try {
      if (!this.transport) this.transport = this.createTransport();
      const transport = this.transport;
      const running = await transport.resume();
      if (generation !== this.generation || !this.visible || this.disposed || this.muted || this.volume <= 0) {
        if (!this.visible && this.transport === transport) await transport.suspend().catch(() => undefined);
        return false;
      }
      this.unlocked = running;
      return running;
    } catch {
      return false;
    }
  }

  async emit(event: SoundName): Promise<Result> {
    if (this.disposed || !this.unlocked || !this.visible || this.muted || this.volume <= 0) return 'silent';
    const url = this.sounds[event];
    if (!url) return 'silent';
    const transport = this.transport;
    if (!transport || !this.unlocked) return 'blocked';
    const time = this.now();
    if (this.pending || this.active.size >= MAX_ACTIVE || !Number.isFinite(time) || time - this.lastStart < MIN_INTERVAL_MS) return 'limited';
    this.pending = true;
    const generation = this.generation;
    const signal = this.controller.signal;
    const stale = () =>
      generation !== this.generation || signal.aborted || this.disposed || !this.visible || !this.unlocked || this.muted || this.volume <= 0;
    try {
      let buffer = this.cache.get(url);
      if (!buffer) {
        const bytes = await this.reader(url, signal);
        if (stale()) return 'stale';
        if (bytes.byteLength === 0 || bytes.byteLength > MAX_ENCODED) return 'failed';
        buffer = await transport.decode(bytes);
        if (stale()) return 'stale';
        if (
          !Number.isFinite(buffer.durationMs) ||
          buffer.durationMs <= 0 ||
          buffer.durationMs > MAX_DURATION_MS ||
          !Number.isSafeInteger(buffer.bytes) ||
          buffer.bytes <= 0 ||
          buffer.bytes > MAX_DECODED
        )
          return 'failed';
        while (this.cache.size >= MAX_CACHE || [...this.cache.values()].reduce((sum, item) => sum + item.bytes, 0) + buffer.bytes > MAX_DECODED) {
          const oldest = this.cache.keys().next().value;
          if (oldest === undefined) return 'failed';
          this.cache.delete(oldest);
        }
        this.cache.set(url, buffer);
      }
      if (stale()) return 'stale';
      const startTime = this.now();
      if (!Number.isFinite(startTime) || startTime - this.lastStart < MIN_INTERVAL_MS || this.active.size >= MAX_ACTIVE) return 'limited';
      let stop: (() => void) | undefined;
      let ended = false;
      stop = transport.play(buffer, this.volume, () => {
        ended = true;
        if (stop) this.active.delete(stop);
      });
      if (!ended) this.active.add(stop);
      this.lastStart = startTime;
      return 'scheduled';
    } catch {
      return stale() ? 'stale' : 'failed';
    } finally {
      this.pending = false;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.reset();
  }
}

export type BrowserDecodedSound = Decoded & { buffer: AudioBuffer };
/** A browser that refuses leaves this open for good instead of answering. */
const resumeWithin = 1500;

export function createBrowserSoundTransport(): SoundTransport<BrowserDecodedSound> {
  const context = takePrimedSound() ?? new AudioContext();
  return {
    async resume() {
      await Promise.race([context.resume(), new Promise((done) => setTimeout(done, resumeWithin))]);
      return context.state === 'running';
    },
    async suspend() {
      if (context.state === 'running') await context.suspend();
    },
    async decode(bytes) {
      const buffer = await context.decodeAudioData(bytes);
      return { buffer, durationMs: buffer.duration * 1000, bytes: buffer.length * buffer.numberOfChannels * 4 };
    },
    play(decoded, gain, ended) {
      if (context.state !== 'running') throw new Error('Audio context is not running');
      const source = context.createBufferSource();
      const level = context.createGain();
      source.buffer = decoded.buffer;
      level.gain.value = gain;
      source.connect(level).connect(context.destination);
      source.onended = () => {
        source.disconnect();
        level.disconnect();
        ended();
      };
      try {
        source.start();
      } catch (error) {
        source.onended = null;
        source.disconnect();
        level.disconnect();
        throw error;
      }
      return () => {
        source.onended = null;
        try {
          source.stop();
        } catch {
          // The source may already have ended.
        }
        source.disconnect();
        level.disconnect();
      };
    },
    async close() {
      if (context.state !== 'closed') await context.close();
    },
  };
}
