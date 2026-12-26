import { nearbyFallback, nearbyInterfaces, scanNearby, type NearbyCandidate, type NearbyInterface } from './nearby-api';

export type NearbySearchSnapshot = {
  interfaces: NearbyInterface[] | null;
  selected: string;
  candidates: NearbyCandidate[];
  message: string;
  busy: boolean;
};
export const initialNearbySearch: NearbySearchSnapshot = { interfaces: null, selected: '', candidates: [], message: '', busy: false };
type SearchApi = { interfaces: typeof nearbyInterfaces; scan: typeof scanNearby };

export class NearbySearch {
  snapshot = initialNearbySearch;
  private visible = false;
  private generation = 0;
  private operation?: AbortController;
  constructor(
    private readonly changed: (snapshot: NearbySearchSnapshot) => void,
    private readonly api: SearchApi = { interfaces: nearbyInterfaces, scan: scanNearby },
  ) {}
  private publish(patch: Partial<NearbySearchSnapshot>) {
    this.snapshot = { ...this.snapshot, ...patch };
    this.changed(this.snapshot);
  }
  private begin() {
    this.operation?.abort();
    const controller = new AbortController();
    this.operation = controller;
    return { generation: ++this.generation, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]) };
  }
  private current(request: { generation: number }) {
    return this.visible && request.generation === this.generation;
  }
  show() {
    if (this.visible) return Promise.resolve();
    this.visible = true;
    return this.inventory();
  }
  hide() {
    this.visible = false;
    this.generation++;
    this.operation?.abort();
    this.snapshot = { ...initialNearbySearch };
  }
  refresh() {
    if (!this.visible || this.snapshot.busy) return Promise.resolve();
    return this.inventory();
  }
  private async run<Result extends { available: boolean }>(
    patch: Partial<NearbySearchSnapshot>,
    read: (signal: AbortSignal) => Promise<Result>,
    accept: (result: Result) => unknown,
  ) {
    const request = this.begin();
    this.publish({ ...patch, busy: true });
    try {
      const result = await read(request.signal);
      if (!this.current(request)) return;
      if (request.signal.aborted || !result.available) throw new Error();
      await accept(result);
    } catch {
      if (this.current(request)) this.publish({ message: nearbyFallback });
    } finally {
      if (this.current(request)) this.publish({ busy: false });
    }
  }
  private inventory() {
    return this.run({ ...initialNearbySearch }, this.api.interfaces, (result) => {
      if (!('interfaces' in result)) throw new Error();
      this.publish({ interfaces: result.interfaces });
      const single = result.interfaces.length === 1 ? result.interfaces[0] : undefined;
      if (single) return this.scan(single.id);
      this.publish({
        message: result.interfaces.length ? 'Choose a network to search.' : 'No home network found. Type the address.',
      });
    });
  }
  select(id: string) {
    if (!this.visible || !this.snapshot.interfaces?.some((item) => item.id === id) || this.snapshot.selected === id) return Promise.resolve();
    return this.scan(id);
  }
  private scan(id: string) {
    return this.run(
      { selected: id, candidates: [], message: '' },
      (signal) => this.api.scan(id, signal),
      (result) => {
        if (!('candidates' in result)) throw new Error();
        this.publish({
          candidates: result.candidates,
          message: result.candidates.length ? '' : 'No other server found. Type its address.',
        });
      },
    );
  }
  choose(id: string, plain = false, now = Date.now()) {
    if (!this.visible || this.snapshot.busy) return;
    const candidate = this.snapshot.candidates.find((item) => item.id === id);
    if (!candidate) return;
    if (Date.parse(candidate.expiresAt) <= now) {
      this.publish({ candidates: [], message: 'This list is old. Search again or type the address.' });
      return;
    }
    if (candidate.kind !== 'address') return candidate.origin;
    return plain ? new URL(`http://${candidate.address}:${candidate.port}`).origin : undefined;
  }
}
