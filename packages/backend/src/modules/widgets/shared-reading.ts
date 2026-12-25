import type { WidgetReading } from '@runtipi/common/schemas/widgets';

export type Contents = Pick<WidgetReading, 'values' | 'lists'> & Partial<Pick<WidgetReading, 'reason'>>;

/** This server does not have what the source reports. That is an answer, not a failure. */
export class NotAvailable extends Error {}
/** A failure in words that a person can read and act on. */
export class PlainFailure extends Error {}
/** A failure before anybody was asked, so the time between two requests has not begun. */
export class NotAsked extends PlainFailure {}

const empty = { values: {}, lists: {} };
const shortestRetry = 5;
/** Older values than this many turns say nothing about now. */
const rememberedTurns = 12;
const rememberedAtLeast = 15 * 60;

/**
 * One reading of one source for everybody who looks at it. It has no timer: nothing is read unless somebody asks,
 * and however many ask at once, the source is asked once per turn.
 */
export class SharedReading {
  private last?: { at: number; contents: Contents };
  private problem?: { at: number; reason: string; missing: boolean; soon: boolean };
  private pending?: Promise<void>;

  constructor(
    private readonly every: number,
    private readonly load: () => Promise<Contents>,
    private readonly explain: (error: unknown) => string,
    /** Somebody approved this interval. Then a failure does not shorten it either. */
    private readonly strict = false,
  ) {}

  async read(): Promise<WidgetReading> {
    const now = Date.now();
    // A viewer that asks a moment early must not have to wait for a whole second turn.
    const turn = this.every * (this.strict ? 1000 : 900);
    const wait = this.problem
      ? this.problem.at + (this.problem.soon ? Math.max(shortestRetry * 1000, Math.min(turn, 60_000)) : turn)
      : (this.last?.at ?? 0) + turn;
    if (now >= wait || now < (this.problem?.at ?? this.last?.at ?? 0)) this.pending ??= this.refresh();
    if (this.pending) await this.pending;
    return this.answer();
  }

  private async refresh() {
    try {
      const contents = await this.load();
      this.last = { at: Date.now(), contents };
      this.problem = undefined;
    } catch (error) {
      const missing = error instanceof NotAvailable;
      if (missing) this.last = undefined;
      const soon = error instanceof NotAsked || !(missing || this.strict);
      this.problem = { at: Date.now(), reason: missing ? error.message : this.explain(error), missing, soon };
    } finally {
      this.pending = undefined;
    }
  }

  private answer(): WidgetReading {
    const { last, problem, every } = this;
    if (!problem) return { state: 'ready', at: last?.at ?? null, every, ...(last?.contents ?? empty) };
    const { reason, missing } = problem;
    if (missing) return { state: 'unavailable', at: problem.at, every, reason, ...empty };
    const remembered = Math.max(every * rememberedTurns, rememberedAtLeast) * 1000;
    if (last && problem.at - last.at <= remembered) return { state: 'stale', at: last.at, every, ...last.contents, reason };
    return { state: 'failed', at: problem.at, every, reason, ...empty };
  }
}
