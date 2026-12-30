import { describe, expect, it } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { BatteryGlyph, batteryStateLabel, batteryWords, visibleHostBattery } from './host-battery';

describe('host battery indicator', () => {
  it('says what is known about the battery without inventing missing fields', () => {
    const facts = (battery: Parameters<typeof batteryWords>[0]) => batteryWords(battery).map((words) => words.map(({ text }) => text).join(' '));
    expect(
      facts({ percent: 67, charging: true, state: 'charging', healthPercent: 90, powerWatts: 12.5, timeRemainingSeconds: 5400, cycleCount: 120 }),
    ).toEqual(['Battery 67% charging', 'Full in 1h 30m', '12.5 W', 'Health 90%', '120 cycles']);
    expect(facts({ percent: 45, charging: false })).toEqual(['Battery 45% not charging']);
    expect(facts({ percent: 20, charging: false, state: 'discharging', powerWatts: 0 })).toEqual(['Battery 20% on battery']);
  });

  it('only gives a time when its direction is known', () => {
    const time = (battery: Parameters<typeof batteryWords>[0]) =>
      batteryWords(battery)[1]
        ?.map(({ text }) => text)
        .join(' ');
    expect(time({ percent: 50, charging: false, state: 'discharging', timeRemainingSeconds: 7199 })).toBe('2h left');
    expect(time({ percent: 50, charging: true, timeRemainingSeconds: 90 })).toBe('Full in 2m');
    for (const state of ['idle', 'full', 'unknown'] as const)
      expect(time({ percent: 50, charging: false, state, timeRemainingSeconds: 5400 })).toBeUndefined();
    for (const timeRemainingSeconds of [null, undefined, -1, Number.NaN, Number.POSITIVE_INFINITY])
      expect(time({ percent: 50, charging: true, timeRemainingSeconds })).toBeUndefined();
    expect(batteryStateLabel({ percent: 100, charging: false, state: 'full' })).toBe('Fully charged');
    expect(batteryStateLabel({ percent: 50, charging: null })).toBe('Power state unavailable');
  });

  it('labels the actual percentage and distinguishes charging and low readings', () => {
    const charging = renderToStaticMarkup(<BatteryGlyph battery={{ percent: 12, charging: true }} />);
    expect(charging).toContain('Host battery 12%, charging');
    expect(charging).toContain('data-state="charging"');
    expect(charging).toContain('desktop-battery-charging');
    expect(charging).toContain('--battery-level:12%');
    const low = renderToStaticMarkup(<BatteryGlyph battery={{ percent: 0, charging: false }} />);
    expect(low).toContain('Host battery 0%, not charging');
    expect(low).toContain('data-state="critical"');
    const warning = renderToStaticMarkup(<BatteryGlyph battery={{ percent: 20, charging: false }} />);
    expect(warning).toContain('data-state="low"');
    const unknown = renderToStaticMarkup(<BatteryGlyph battery={{ percent: 100, charging: null }} />);
    expect(unknown).toContain('Host battery 100%');
    expect(unknown).not.toContain('not charging');
    expect(unknown).toContain('>100</text>');
    expect(unknown).toContain('desktop-battery-cap');
    expect(unknown).not.toContain('desktop-battery-charging');
    expect(unknown).toContain('data-tone="track"');
    expect(unknown).toContain('data-tone="fill"');
  });

  it('hides missing, stale, unavailable and failed readings', () => {
    const sample = {
      available: true as const,
      sampledAt: new Date().toISOString(),
      stale: false,
      battery: { percent: 40, charging: null },
      filesystems: [],
      network: [],
      disks: [],
      omitted: { filesystems: 0, network: 0, disks: 0 },
      unavailable: [],
    };
    const now = Date.now();
    const previous = visibleHostBattery(sample, false, null, now, now);
    expect(previous?.battery).toEqual(sample.battery);
    expect(visibleHostBattery({ ...sample, battery: null }, false, previous, now, now)).toBeNull();
    expect(visibleHostBattery({ ...sample, battery: undefined }, false, previous, now, now)).toBeNull();
    expect(visibleHostBattery({ ...sample, stale: true }, false, previous, now + 60_000, now + 60_000)).toEqual(previous);
    expect(visibleHostBattery({ available: false, reason: 'Collecting host readings.' }, false, previous, now + 60_000, now + 60_000)).toEqual(
      previous,
    );
    expect(visibleHostBattery({ ...sample, stale: true }, false, previous, now + 91_000, now + 91_000)).toBeNull();
    expect(visibleHostBattery({ available: false, reason: 'unavailable' }, false, previous, now, now)).toBeNull();
    expect(visibleHostBattery(sample, true, previous, now, now)).toBeNull();
  });

  it('uses client receipt age without comparing clocks on different machines', () => {
    const now = Date.now();
    const sample = {
      available: true as const,
      sampledAt: new Date(now + 3_600_000).toISOString(),
      stale: false,
      battery: { percent: 52, charging: false },
      filesystems: [],
      network: [],
      disks: [],
      omitted: { filesystems: 0, network: 0, disks: 0 },
      unavailable: [],
    };
    expect(visibleHostBattery(sample, false, null, now, now)?.battery).toEqual(sample.battery);
    expect(visibleHostBattery({ ...sample, sampledAt: new Date(now - 3_600_000).toISOString() }, false, null, now, now)?.battery).toEqual(
      sample.battery,
    );
    expect(visibleHostBattery(sample, false, null, now - 90_001, now)).toBeNull();
    expect(visibleHostBattery(sample, false, null, now + 1, now)).toBeNull();
  });
});
