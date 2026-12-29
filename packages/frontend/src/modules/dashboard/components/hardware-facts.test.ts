import { expect, test } from 'vitest';
import type { HostMemoryHardware } from '@runtipi/common/schemas';
import { memoryFacts, memorySlots, memorySpeed, memoryTitle, networkFacts, processorFacts, responseTime, slotName } from './hardware-facts';

const GiB = 1024 ** 3;
const module = (slot: string, bank: string, sizeBytes = 8 * GiB) => ({ slot, bank, sizeBytes, maker: null, part: null });
const memory = (more: Partial<HostMemoryHardware> = {}): HostMemoryHardware => ({
  kind: 'DDR4',
  form: 'SODIMM',
  speed: 2666,
  ratedSpeed: 3200,
  installedBytes: 16 * GiB,
  errorCorrection: false,
  slots: 4,
  modules: [module('DIMM 0', 'P0 CHANNEL A'), module('DIMM 0', 'P0 CHANNEL B'), module('DIMM 1', 'P0 CHANNEL B', 0)],
  ...more,
});

test('says what the memory is, how fast it runs and how many slots are used', () => {
  expect(memoryTitle(memory())).toBe('16 GB DDR4');
  expect(memorySpeed(memory())).toBe('2666 of 3200 MT/s');
  expect(memorySpeed(memory({ ratedSpeed: 2666 }))).toBe('2666 MT/s');
  expect(memorySpeed(memory({ speed: null }))).toBeNull();
  expect(memorySlots(memory())).toBe('2 of 4');
  expect(memorySlots(memory({ slots: null }))).toBeNull();
});

test('gives every slot its own short name', () => {
  const { modules } = memory();
  expect(modules.map(slotName)).toEqual(['Channel A, DIMM 0', 'Channel B, DIMM 0', 'DIMM 1']);
  expect([module('DIMM', ''), module('DIMM', '')].map(slotName)).toEqual(['Slot 1', 'Slot 2']);
});

test('leaves out what a server does not tell', () => {
  expect(processorFacts(undefined)).toEqual([]);
  expect(memoryFacts(undefined, undefined, null)).toEqual([]);
  expect(networkFacts({})).toEqual([]);
  const cpu = {
    sockets: 1,
    cores: 8,
    threads: 16,
    baseMhz: 3000,
    maxMhz: null,
    l1Bytes: null,
    l2Bytes: null,
    l3Bytes: null,
    virtualization: 'on' as const,
  };
  expect(processorFacts({ cpu, memory: null })).toEqual([
    ['Base speed', '3.00 GHz'],
    ['Sockets', '1'],
    ['Virtualization', 'On'],
  ]);
  expect(memoryFacts({ cpu, memory: memory() }, undefined, 15 * GiB)).toEqual([
    ['Usable', '15 GB'],
    ['Reserved by hardware', '1 GB'],
    ['Error correction', 'No'],
  ]);
});

test('shows how fast a drive answers', () => {
  const disk = { responseMs: 0.4567 } as Parameters<typeof responseTime>[0];
  expect(responseTime(disk)).toBe('0.5 ms');
  expect(responseTime({ ...disk, responseMs: 41.6 })).toBe('42 ms');
  expect(responseTime({ ...disk, responseMs: undefined })).toBeNull();
});
