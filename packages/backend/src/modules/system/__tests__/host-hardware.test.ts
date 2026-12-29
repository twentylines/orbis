import { describe, expect, it } from 'vitest';
import { parseAdapter, parseDrive, parseHardware, parseLoad, parseMemoryHardware } from '../host-hardware';

describe('hardware of the server', () => {
  it('keeps the memory when one entry of the firmware is odd', () => {
    const memory = parseMemoryHardware({
      kind: 'DDR5',
      speed: 6200,
      ratedSpeed: 'fast',
      installedBytes: 51_539_607_552,
      errorCorrection: 'none',
      slots: 4,
      modules: [
        { slot: 'DIMM 1', bank: 'P0 CHANNEL A', sizeBytes: 25_769_803_776, maker: 'Mi\u0000cron', part: ' CT8G4 ' },
        'odd',
        { sizeBytes: -1 },
      ],
    });
    expect(memory).toEqual({
      kind: 'DDR5',
      form: null,
      speed: 6200,
      ratedSpeed: null,
      installedBytes: 51_539_607_552,
      errorCorrection: null,
      slots: 4,
      modules: [
        { slot: 'DIMM 1', bank: 'P0 CHANNEL A', sizeBytes: 25_769_803_776, maker: null, part: 'CT8G4' },
        { slot: '', bank: '', sizeBytes: 0, maker: null, part: null },
      ],
    });
    expect(parseMemoryHardware({ speed: 6200 })).toBeNull();
  });

  it('reads nothing from a host that is older than these readings', () => {
    expect(parseHardware(undefined)).toBeUndefined();
    expect(parseLoad(undefined)).toBeUndefined();
    expect(parseAdapter({})).toEqual({});
    expect(parseDrive({})).toEqual({});
  });

  it('takes only what it knows', () => {
    expect(parseHardware({ cpu: { cores: 8, baseMhz: 2.5, virtualization: 'maybe' } })?.cpu).toMatchObject({
      cores: 8,
      baseMhz: null,
      virtualization: null,
    });
    expect(parseLoad({ processes: 300, average: [1, 2] })).toMatchObject({ processes: 300, threads: null, average: null });
    expect(parseAdapter({ kind: 'Tunnel', adapter: 'Intel I226-V', addresses: ['192.168.1.5', 7] })).toEqual({
      adapter: 'Intel I226-V',
      addresses: ['192.168.1.5'],
    });
    expect(parseDrive({ responseMs: null, name: 'Samsung 990 PRO', sizeBytes: 0, system: true, swap: 'yes' })).toEqual({
      responseMs: null,
      name: 'Samsung 990 PRO',
      system: true,
    });
  });
});
