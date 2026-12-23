import { isRecord } from '@/common/values';
import { Inject, Injectable } from '@nestjs/common';
import type Dockerode from 'dockerode';
import { DOCKERODE } from '../docker/docker.module';

type InstalledSoftware = { osName: string | null; osVersion: string | null; dockerVersion: string | null };
const containerStates = ['created', 'restarting', 'running', 'removing', 'paused', 'exited', 'dead'] as const;
type TailscaleContainer = { name: string; image: string; state: (typeof containerStates)[number] | 'unknown' };
type ContainerInventory = { running: number; total: number; tailscale: TailscaleContainer[]; tailscaleCount: number };
const tailscaleImage = /^(?:(?:docker\.io|index\.docker\.io|ghcr\.io)\/)?tailscale\/tailscale(?::[\w][\w.-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
const unavailable: InstalledSoftware = { osName: null, osVersion: null, dockerVersion: null };

function reportedText(value: unknown) {
  if (typeof value !== 'string' || value.length > 160 || Array.from(value).some((character) => character.charCodeAt(0) < 32)) return null;
  return value.trim() || null;
}

@Injectable()
export class InstalledSoftwareService {
  private cache?: { value: InstalledSoftware; expires: number };
  private pending?: Promise<InstalledSoftware>;
  private inventoryRequest?: Promise<ContainerInventory | null>;

  constructor(@Inject(DOCKERODE) private readonly docker: Dockerode) {}

  async read(): Promise<InstalledSoftware> {
    if (this.cache && this.cache.expires > Date.now()) return this.cache.value;
    this.pending ??= this.readEngine()
      .then((value) => {
        const ttl = value.osName || value.osVersion || value.dockerVersion ? 30_000 : 5_000;
        this.cache = { value, expires: Date.now() + ttl };
        return value;
      })
      .finally(() => {
        this.pending = undefined;
      });
    return this.pending;
  }

  async readIntegrations() {
    this.inventoryRequest ??= this.readInventory().finally(() => {
      this.inventoryRequest = undefined;
    });
    const [software, containers] = await Promise.all([this.read(), this.inventoryRequest]);
    return {
      dockerVersion: software.dockerVersion,
      dockerReachable: containers !== null,
      containers,
    };
  }

  private async readInventory(): Promise<ContainerInventory | null> {
    try {
      const containers = await this.docker.listContainers({ all: true, abortSignal: AbortSignal.timeout(3000) });
      const tailscale: TailscaleContainer[] = [];
      let running = 0;
      for (const container of containers) {
        if (container.State === 'running') running++;
        if (typeof container.Image !== 'string' || !tailscaleImage.test(container.Image) || !Array.isArray(container.Names)) continue;
        const name = container.Names.find((value) => typeof value === 'string' && /^\/[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value));
        if (!name) continue;
        const state = containerStates.find((value) => value === container.State) ?? 'unknown';
        tailscale.push({ name: name.slice(1), image: container.Image, state });
      }
      tailscale.sort((left, right) => left.name.localeCompare(right.name));
      return { running, total: containers.length, tailscale: tailscale.slice(0, 32), tailscaleCount: tailscale.length };
    } catch {
      return null;
    }
  }

  private async readEngine(): Promise<InstalledSoftware> {
    try {
      // Dockerode forwards these options, but its info type only declares zero arguments.
      const readInfo = this.docker.info.bind(this.docker) as (options: { abortSignal: AbortSignal }) => Promise<unknown>;
      const value = await readInfo({ abortSignal: AbortSignal.timeout(3000) });
      if (!isRecord(value)) return unavailable;
      const info = value as Record<string, unknown>;
      return {
        osName: reportedText(info.OperatingSystem),
        osVersion: reportedText(info.OSVersion),
        dockerVersion: reportedText(info.ServerVersion),
      };
    } catch {
      return unavailable;
    }
  }
}
