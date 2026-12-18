import { expect, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { MotionPreferences } from '@/desktop/motion-preferences';
import { WindowVisibilityContext } from '@/desktop/window-visibility';
import { RecoveryProgress, RecoveryProgressBar } from './recovery-progress';

test('inline progress reports measured transfer bytes without a background and waits for confirmed completion', () => {
  const markup = renderToStaticMarkup(<RecoveryProgress label="Receiving backup" completed={512} total={1024} />);
  expect(markup).toContain('aria-label="Receiving backup"');
  expect(markup).toContain('value="50"');
  expect(markup).toContain('512 B of 1 KiB');
  expect(markup).toContain('data-journey="false"');
  expect(markup).not.toContain('depth-travel');
  expect(renderToStaticMarkup(<RecoveryProgress label="Receiving backup" completed={1024} total={1024} />)).toContain('value="99"');
  const confirmed = renderToStaticMarkup(<RecoveryProgress label="Backup received" completed={1024} total={1024} settled />);
  expect(confirmed).toContain('value="100"');
  expect(confirmed).toContain('data-active="false"');
});
test('unknown restore totals do not invent a percentage or imply completion', () => {
  const markup = renderToStaticMarkup(<RecoveryProgress label="Restoring this server" />);
  expect(markup).toContain('Working…');
  expect(markup).toContain('data-known="false"');
  expect(markup).not.toContain('value=');
  expect(markup).not.toContain('50%<');
  expect(markup).not.toContain('100%');
});
test('indeterminate glint is omitted from measured progress and receives a pause state when hidden', () => {
  const indeterminate = renderToStaticMarkup(<RecoveryProgressBar label="Checking restore" />);
  expect(indeterminate).toContain('data-known="false"');
  expect(indeterminate).toContain('data-motion="true"');
  expect(indeterminate).toContain('<span class="recovery-progress-scan" aria-hidden="true"></span>');
  const scanning = renderToStaticMarkup(<RecoveryProgressBar label="Waiting for server" variant="scan" />);
  expect(scanning).toContain('data-variant="scan"');
  expect(scanning).not.toContain('value=');

  const measured = renderToStaticMarkup(<RecoveryProgressBar label="Checking restore" percentage={42} />);
  expect(measured).toContain('data-known="true"');
  expect(measured).not.toContain('recovery-progress-scan');
  expect(measured).toContain('class="recovery-progress-fill" style="--recovery-fill:0.42"');
  expect(measured).toContain('value="42"');

  const hidden = renderToStaticMarkup(
    <WindowVisibilityContext.Provider value={false}>
      <RecoveryProgressBar label="Checking restore" />
    </WindowVisibilityContext.Provider>,
  );
  expect(hidden).toContain('data-visible="false"');
});
test('indeterminate glint stays within the track and pauses while hidden', async () => {
  const styles = await Bun.file(new URL('./recovery-progress.css', import.meta.url)).text();
  expect(styles).toMatch(/\.recovery-progress-bar\s*\{[^}]*overflow:\s*hidden/s);
  expect(styles).toMatch(/\.recovery-progress-scan\s*\{[^}]*inset:\s*0 auto 0 29%;[^}]*width:\s*42%;[^}]*animation:\s*recovery-glint-track/s);
  const stops = [...styles.matchAll(/translateX\((-?[\d.]+)%\) scale\(([\d.]+)/g)].map(([, at, scale]) => [Number(at), Number(scale)]);
  expect(stops).toEqual([
    [-119.0476, 0],
    [-69.0476, 1],
    [69.0476, 1],
    [119.0476, 0],
  ]);
  for (const [at, scale] of stops) expect(Math.abs(Number(at)) * 0.42 + Number(scale) * 21).toBeLessThan(50);
  expect(styles).toMatch(/\[data-visible="false"\] > \.recovery-progress-scan\s*\{[^}]*animation-play-state:\s*paused/s);
  expect(styles).toContain('linear infinite;');
  expect(styles).not.toContain('alternate');
  expect(styles.slice(styles.indexOf('.recovery-progress-bar[data-variant='))).not.toContain('mask-image: linear-gradient');
  expect(styles.slice(styles.indexOf('@keyframes recovery-glint-track'), styles.indexOf('.recovery-progress-bar[data-visible'))).not.toContain(
    'opacity',
  );
  expect(Number(stops.at(-1)?.[0]) * 0.42).toBeCloseTo(50, 4);
  expect(styles).toContain('@media (prefers-reduced-motion: reduce)');
});
test('record preparation and reduced-motion preference retain honest accessible progress', () => {
  const markup = renderToStaticMarkup(
    <MotionPreferences reduced>
      <RecoveryProgress label="Checking database" completed={3} total={12} unit="records" />
    </MotionPreferences>,
  );
  expect(markup).toContain('3 of 12 records');
  expect(markup).toContain('value="25"');
  expect(markup).toContain('data-reduced="true"');
});

test('compact progress can omit decorative depth without losing measured or unknown status', () => {
  const measured = renderToStaticMarkup(<RecoveryProgress label="Creating backup" completed={25} total={100} journey={false} />);
  expect(measured).toContain('value="25"');
  expect(measured).toContain('25 B of 100 B');
  expect(measured).not.toContain('depth-travel');
  const unknown = renderToStaticMarkup(<RecoveryProgress label="Checking backup" journey={false} />);
  expect(unknown).toContain('Working…');
  expect(unknown).not.toContain('value=');
  const decorated = renderToStaticMarkup(<RecoveryProgress label="Creating backup" completed={25} total={100} journey />);
  expect(decorated).toContain('data-journey="true"');
  expect(decorated).toContain('class="depth-travel recovery-flight" aria-hidden="true"');
  expect(decorated.match(/class="depth-travel-plane"/g)).toHaveLength(3);
  expect(decorated.match(/--depth-stars:/g)).toHaveLength(3);
  expect(decorated).not.toContain('<i ');
  expect(decorated).toContain('data:image/svg+xml');
  expect(decorated).not.toContain('<video');
});

test('update downloads show measured sizes, unknown totals and cached files without an invented percentage', async () => {
  const { UpdateDownloadProgress } = await import('./update-download-progress');
  const { readDownloadProgress } = await import('@/desktop/download-progress');
  const value = {
    schema: 'orbis.download-progress.v1',
    phase: 'downloading',
    currentBytes: 512,
    totalBytes: 1024,
    totalKnown: true,
    alreadyCached: false,
    layersComplete: 0,
    layersTotal: 2,
    updatedAt: 1700000000,
  };
  const render = (input: unknown) => renderToStaticMarkup(<UpdateDownloadProgress value={input} />);
  expect(render(value)).toContain('512 B of 1 KiB');
  expect(render(value)).not.toContain('50%');
  expect(render(value)).toContain('value="50"');
  const verified = renderToStaticMarkup(<UpdateDownloadProgress value={value} verified />);
  expect(verified).toContain('Download complete');
  expect(verified).toContain('1 KiB verified');
  expect(verified).toContain('value="100"');
  expect(verified).not.toContain('512 B');
  const disconnected = renderToStaticMarkup(<UpdateDownloadProgress value={value} lastReported />);
  expect(disconnected).toContain('Reconnecting');
  expect(disconnected).toContain('512 B of 1 KiB');
  expect(disconnected).toContain('value="50"');
  expect(render(value)).not.toContain('orbis-startup-mark');
  const unknown = render({ ...value, totalKnown: false, totalBytes: null });
  expect(unknown).toContain('512 B downloaded');
  expect(render({ ...value, phase: 'complete', totalKnown: false, totalBytes: null })).toContain('512 B downloaded');
  expect(unknown).not.toContain('value=');
  const cached = { ...value, phase: 'complete', currentBytes: 0, totalBytes: 0, alreadyCached: true };
  expect(render(cached)).toBe('');
  expect(renderToStaticMarkup(<UpdateDownloadProgress value={cached} verified />)).toBe('');
  expect(render({ ...value, phase: 'extracting', currentBytes: 1024 })).toContain('Unpacking files');
  expect(render({ ...value, phase: 'extracting', currentBytes: 1024, layersComplete: 1 })).toContain('1 of 2 unpacked');
  expect(render({ ...value, phase: 'extracting', currentBytes: 1024, layersComplete: 1 })).toContain('value="50"');
  expect(render({ ...value, phase: 'extracting', currentBytes: 1024, layersTotal: 0 })).not.toContain('value=');
  for (const changed of [{ currentBytes: -1 }, { totalBytes: 10 }, { totalKnown: false }, { layersComplete: 3 }, { updatedAt: Number.NaN }]) {
    expect(readDownloadProgress({ ...value, ...changed })).toBeUndefined();
    expect(render({ ...value, ...changed })).toBe('');
  }
});

test('Sentinel has a stable place throughout installation even when the image was already downloaded', async () => {
  const { UpdateStages } = await import('./update-stages');
  for (const [phase, current] of [
    ['preparing', 'Checks'],
    ['downloading', 'Checks'],
    ['updating-sentinel', 'Sentinel'],
    ['updating-host', 'Host'],
    ['updating', 'Orbis'],
    ['offline', 'Restart'],
    ['restarting', 'Restart'],
    ['starting', 'Restart'],
    ['checking', 'Verify'],
  ] as const) {
    const html = renderToStaticMarkup(<UpdateStages phase={phase} />);
    expect(html.match(/<li /g)).toHaveLength(6);
    expect(html.replace(/<[^>]+>/g, '')).toBe('ChecksSentinelHostOrbisRestartVerify');
    expect(html).toContain(`aria-current="step" data-done="false">${current}</li>`);
  }
  expect(renderToStaticMarkup(<UpdateStages phase="recovering" />)).toBe('');
});
