import type { HostDisk, HostHardware, HostLoad, HostMemoryHardware, HostMemoryModule, HostNetwork } from '@runtipi/common/schemas';
import { bytes } from './system-readings';

export type Fact = readonly [name: string, value: string];
type Asked = readonly [name: string, value: string | null | undefined | false];
const told = (facts: Asked[]) => facts.filter((fact): fact is Fact => Boolean(fact[1]));

const plain = (value: number) => bytes(value).replace(/\.0+ /, ' ');
const sized = (value: number | null | undefined) => (value ? plain(value) : null);
const clock = (mhz: number | null | undefined) => (mhz ? `${(mhz / 1000).toFixed(2)} GHz` : null);
const counted = (value: number | null | undefined) => value?.toLocaleString();

/** Transfers per second, and what the modules could do where the server runs them slower. */
export const memorySpeed = ({ speed, ratedSpeed }: HostMemoryHardware) =>
  speed ? (ratedSpeed && ratedSpeed > speed ? `${speed} of ${ratedSpeed} MT/s` : `${speed} MT/s`) : null;
export const memoryTitle = ({ installedBytes, kind }: HostMemoryHardware) => [sized(installedBytes), kind].filter(Boolean).join(' ');
export const usedSlots = ({ modules }: HostMemoryHardware) => modules.filter(({ sizeBytes }) => sizeBytes > 0).length;
export const memorySlots = (memory: HostMemoryHardware) => (memory.slots ? `${usedSlots(memory)} of ${memory.slots}` : null);

/** "P0 CHANNEL A" and "DIMM 1" of the firmware as one short name that no other slot has. */
export function slotName({ slot, bank }: HostMemoryModule, index: number, modules: HostMemoryModule[]) {
  if (slot && modules.filter((other) => other.slot === slot).length === 1) return slot;
  const channel = bank.match(/channel\s*([a-z0-9]+)/i)?.[1];
  const name = channel && slot ? `Channel ${channel.toUpperCase()}, ${slot}` : '';
  const same = (other: HostMemoryModule) => other.slot === slot && other.bank === bank;
  return name && modules.filter(same).length === 1 ? name : `Slot ${index + 1}`;
}

export const liveProcessorFacts = (load: HostLoad | undefined) =>
  told([
    ['Processes', counted(load?.processes)],
    ['Threads', counted(load?.threads)],
    ['Open files', counted(load?.openFiles)],
    ['Average load', load?.average?.[0].toFixed(2)],
  ]);

const virtual = { on: ['Virtualization', 'On'], off: ['Virtualization', 'Off'], guest: ['Virtual server', 'Yes'] } as const;
export function processorFacts(hardware: HostHardware | undefined) {
  if (!hardware) return [];
  const { baseMhz, maxMhz, sockets, virtualization, l1Bytes, l2Bytes, l3Bytes } = hardware.cpu;
  return told([
    ['Base speed', clock(baseMhz)],
    ['Highest speed', clock(maxMhz)],
    ['Sockets', counted(sockets)],
    virtualization ? virtual[virtualization] : ['', null],
    ['L1 cache', sized(l1Bytes)],
    ['L2 cache', sized(l2Bytes)],
    ['L3 cache', sized(l3Bytes)],
  ]);
}

export function memoryFacts(hardware: HostHardware | undefined, load: HostLoad | undefined, usable: number | null) {
  const { installedBytes = null, errorCorrection = null } = hardware?.memory ?? {};
  const reserved = installedBytes !== null && usable !== null && installedBytes > usable ? installedBytes - usable : null;
  return told([
    ['Usable', sized(usable)],
    ['Reserved by hardware', sized(reserved)],
    ['Committed', sized(load?.committedBytes)],
    ['Error correction', errorCorrection === null ? null : errorCorrection ? 'Yes' : 'No'],
  ]);
}

export const networkFacts = ({ addresses = [] }: Pick<HostNetwork, 'addresses'>) =>
  told([
    ['IPv4 address', addresses.filter((address) => !address.includes(':')).join(', ')],
    ['IPv6 address', addresses.find((address) => address.includes(':'))],
  ]);

export const responseTime = ({ responseMs }: HostDisk) =>
  responseMs == null ? null : responseMs < 10 ? `${Number(responseMs.toFixed(1))} ms` : `${Math.round(responseMs)} ms`;
export const diskFacts = (disk: HostDisk) =>
  told([
    ['Response', responseTime(disk)],
    ['Type', disk.kind],
    ['Size', sized(disk.sizeBytes)],
    ['Used for', [disk.system && 'System', disk.swap && 'Swap'].filter(Boolean).join(', ')],
  ]);
