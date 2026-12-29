import { Injectable } from '@nestjs/common';
import type { ClusterTailnetServer } from '@runtipi/common/schemas/cluster';
import { pLimit } from '@/common/helpers/file-helpers';
import { isRecord } from '@/common/values';
import { ConfigurationService } from '@/core/config/configuration.service';
import { requestId } from '../host-transfer/receiver-request.types';
import { readHostSocket } from '../system/host-socket';
import { ClusterStateService } from './cluster-state.service';
import { clusterOrigin, overTailnet, post, privateAddress } from './cluster-transport';

const hello = '/api/cluster/pairing/peer/hello';
const fresh = 60_000;
type Network = { own?: string; peers: string[] };
type Server = ClusterTailnetServer & { free: boolean; lan?: string };

const tailnetIp = (value: unknown): value is string => typeof value === 'string' && value.includes('.') && overTailnet(`http://${value}`);
function network(value: unknown): Network {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.peers)) return { peers: [] };
  const own = isRecord(value.own) && tailnetIp(value.own.address) ? value.own.address : undefined;
  return { own, peers: value.peers.flatMap((peer: unknown) => (isRecord(peer) && tailnetIp(peer.address) ? [peer.address] : [])).slice(0, 200) };
}

/** The last answer is given at once and renewed behind the scenes when it is old, unless somebody waits for a new one. */
function kept<T>(load: () => Promise<T>) {
  let value: Promise<T> | undefined;
  let loading: Promise<T> | undefined;
  let until = 0;
  return (renew = false) => {
    if (!loading && (renew || !value || until <= Date.now())) {
      const next = load();
      loading = next;
      const done = () => {
        value = next;
        until = Date.now() + fresh;
        loading = undefined;
      };
      next.then(done, done);
    }
    return (renew ? loading : (value ?? loading)) as Promise<T>;
  };
}

/** Finds the other Orbis servers of the own Tailscale network. Tailscale proves which computer answers and encrypts the way to it. */
@Injectable()
export class ClusterTailnetService {
  /** The address of this server for the others there. It stays while Tailscale is away for a moment. */
  own?: string;
  private readonly network = kept(async () => {
    const found = await readHostSocket(process.env.ORBIS_HOST_SOCKET, '/v1/tailscale/peers', network, () => ({ peers: [] }) as Network).catch(
      (): Network => ({ peers: [] }),
    );
    if (found.own) this.own = `http://${found.own}${this.port === 80 ? '' : `:${this.port}`}`;
    return found;
  });
  private readonly servers = kept(async () => {
    const { peers } = await this.network(true);
    const limit = pLimit(32);
    const signal = AbortSignal.timeout(9000);
    const found = await Promise.all(peers.map((address) => limit(() => this.ask(address, signal))));
    return found.filter((server) => server !== undefined);
  });

  constructor(
    private readonly state: ClusterStateService,
    private readonly config: ConfigurationService,
  ) {
    state.tailnet = this;
  }

  private get port() {
    return this.config.get('userSettings').port || 80;
  }

  private async ask(address: string, signal: AbortSignal): Promise<Server | undefined> {
    const ports = [...new Set([80, this.port])];
    const answers = await Promise.all(
      ports.map(async (port) => {
        const url = new URL(`http://${address}:${port}`).origin;
        const answer = await this.hello(url, 2500, signal);
        return typeof answer?.name === 'string' && answer.name.length <= 64
          ? { id: answer.id, name: answer.name, url, free: answer.free === true, ...(typeof answer.lan === 'string' ? { lan: answer.lan } : {}) }
          : undefined;
      }),
    );
    return answers.find((server) => server !== undefined);
  }

  private async hello(url: string, patience: number, signal?: AbortSignal): Promise<(Record<string, unknown> & { id: string }) | undefined> {
    const answer = await post(url, hello, { version: 1 }, undefined, patience, signal).catch(() => undefined);
    return isRecord(answer) && answer.product === 'orbis' && answer.version === 1 && requestId(answer.id) ? { ...answer, id: answer.id } : undefined;
  }

  /** Knows the own address afterwards, if there is one. */
  async ready() {
    await this.network();
  }

  async find(id: string) {
    return (await this.servers()).find((server) => server.id === id);
  }

  /** The servers that belong to no cluster yet. */
  async free(): Promise<ClusterTailnetServer[]> {
    const [servers, state] = await Promise.all([this.servers(true), this.state.read()]);
    const known = new Set([state.id, ...state.peers.map((peer) => peer.id)]);
    return servers.flatMap(({ id, name, url, free, lan }) => (free && !known.has(id) ? [{ id, name, url, ...(lan ? { lan } : {}) }] : []));
  }

  /** Two servers in the same home keep talking there, even while Tailscale is off. */
  async near(id: string, lan: string | undefined) {
    if (!lan) return false;
    try {
      const { hostname } = clusterOrigin(lan);
      return privateAddress(hostname) && !overTailnet(lan) && (await this.hello(lan, 1500))?.id === id;
    } catch {
      return false;
    }
  }

  /** What another server learns when it asks. Linux hides from a container whether a request came through Tailscale. */
  async greet() {
    const state = await this.state.read();
    const lan = await Promise.resolve(state)
      .then((current) => this.state.address(current))
      .catch(() => undefined);
    return {
      product: 'orbis',
      version: 1,
      id: state.id,
      name: state.serverName,
      free: state.role === 'standalone',
      ...(lan && !overTailnet(lan) ? { lan } : {}),
    };
  }
}
