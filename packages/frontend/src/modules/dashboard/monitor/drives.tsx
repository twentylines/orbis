import { useState } from 'react';
import type { DriveHealth } from '@runtipi/common/schemas/drive-health';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { DriveDetails, DriveMetrics, DriveTestDialog, reading, useDriveHealth } from '../components/drive-health';
import { SmartToolsInstaller } from '../components/smart-tools-installer';
import { driveTestProgress } from '@/desktop/drive-self-test';
import { Shape } from './icons';
import { degrees, size } from './readings';
import { Arc, Choices, Facts, Picks, type TileContent, Tiles, Value } from './tiles';
import type { Reading } from './trails';
import { accent, alarm, Wave } from './wave';

const hotDrive = 70;
const words = { passed: 'Good', warning: 'Check soon', failed: 'Failing', unavailable: 'No reading', sleeping: 'Asleep' } as const;
const advice = {
  passed: 'No warnings',
  warning: 'Watch this drive',
  failed: 'Replace this drive',
  unavailable: 'It does not say',
  sleeping: 'Left asleep',
} as const;
const bad = ({ health }: DriveHealth) => health === 'warning' || health === 'failed';
const hour = 3_600_000;
const spans = [
  ['24h', '24 h'],
  ['7d', '7 d'],
] as const;

/** One reading an hour, and the one of now. */
export function heatOf({ history, temperature, sampledAt }: Pick<DriveHealth, 'history' | 'temperature' | 'sampledAt'>): Reading[] {
  return [...history, { at: sampledAt, temperature }]
    .map((point) => ({ at: Date.parse(point.at), value: point.temperature }))
    .sort((left, right) => left.at - right.at);
}

const since = (powered: number | null, at: number | null) => {
  if (powered === null || at === null || at > powered) return '';
  const days = Math.floor((powered - at) / 24);
  return days ? `about ${days} ${days === 1 ? 'day' : 'days'} ago` : 'today';
};

export function Drives() {
  const health = useDriveHealth();
  const { path, visible, server, user, query, data, delayed } = health;
  const [chosen, setChosen] = useState<string | null>(null);
  const drives = data?.drives ?? [];
  const drive = drives.find(({ id }) => id === chosen) ?? drives.find(bad) ?? drives[0];
  const missing = query.data?.available === false ? query.data : null;
  return (
    <>
      {query.isError || (missing && !missing.toolsMissing) ? (
        <p className="monitor-note" role={query.isError ? 'alert' : undefined}>
          {missing?.reason ?? 'The drives could not be read.'}{' '}
          <button type="button" className="monitor-plain" aria-busy={query.isFetching} onClick={() => void query.refetch()}>
            Try again
          </button>
        </p>
      ) : null}
      {user?.operator && missing ? (
        <SmartToolsInstaller
          key={path}
          serverId={server && !server.local ? server.id : null}
          drivePath={path}
          missing={!query.isError && missing.toolsMissing === true}
          visible={visible}
        />
      ) : missing?.toolsMissing ? (
        <p className="monitor-note">{missing.reason}</p>
      ) : null}
      {query.isPending ? <p className="monitor-note">Reading the drives</p> : null}
      {data && !drive ? <p className="monitor-note">This server reports no drives.</p> : null}
      {drive ? (
        <>
          <Picks label="Drive" value={drive.id} onChange={setChosen}>
            {drives.map((item) => ({
              key: item.id,
              name: item.model,
              detail: bad(item) ? words[item.health] : `${size(item.capacityBytes)} ${item.protocol}`,
              alarm: bad(item),
              icon: <Shape name="drive" />,
            }))}
          </Picks>
          <DriveTiles drive={drive} health={health} />
          <footer className="monitor-drive-foot">
            <small>{`${delayed ? 'Last read' : 'Checked'} at ${new Date(data?.sampledAt ?? drive.sampledAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`}</small>
            <AllValues drive={drive} />
          </footer>
        </>
      ) : null}
      <DriveTestDialog health={health} />
    </>
  );
}

function DriveTiles({ drive, health }: { drive: DriveHealth; health: ReturnType<typeof useDriveHealth> }) {
  const { user, delayed, requestTest, waitsForTest, test } = health;
  const [open, setOpen] = useState<string | null>(null);
  const [span, setSpan] = useState<'24h' | '7d'>('24h');
  const heat = heatOf(drive);
  const to = heat.at(-1)?.at ?? 0;
  const from = to - (span === '24h' ? 24 : 168) * hour;
  const line = heat.filter(({ at, value }) => value !== null && at >= from).length > 2;
  const hot = drive.temperature !== null && drive.temperature >= hotDrive - 5;
  const life = drive.percentageUsed === null ? null : Math.max(0, 100 - drive.percentageUsed);
  const media = drive.reallocatedSectors === null && drive.mediaErrors !== null;
  const errors = media ? drive.mediaErrors : drive.reallocatedSectors;
  const [last] = drive.tests;
  const { selfTest } = drive;
  const progress = driveTestProgress(selfTest, delayed);
  const starting = waitsForTest(drive);
  const running = selfTest.running || starting;
  const tiles: TileContent[] = [
    {
      key: 'heat',
      label: 'Temperature',
      share: 2,
      opens: drive.temperature !== null || line,
      children: ({ open: on }) => (
        <>
          <span className="monitor-values">
            <Value label="Temperature" high={hot} detail={line || drive.temperature === null ? undefined : 'Earlier readings show here later'}>
              {degrees(drive.temperature)}
            </Value>
          </span>
          {line ? (
            <>
              <Wave
                key={span}
                lines={[{ key: 'heat', label: 'Temperature', color: hot ? alarm : accent, fill: true, points: heat }]}
                from={from}
                to={to}
                min={20}
                max={85}
                gapMs={2.5 * hour}
                limit={{ value: hotDrive, label: `high ${hotDrive} °C` }}
                still
              />
              <span className="monitor-tile-controls" inert={!on}>
                <Choices small label="Time" value={span} choices={spans} onChange={setSpan} />
              </span>
            </>
          ) : drive.temperature === null ? null : (
            <span className="monitor-level">
              <small>{`high ${hotDrive} °C`}</small>
              <span className="monitor-meter" data-high={hot || undefined} aria-hidden="true">
                <i style={{ inlineSize: `${Math.min(100, (drive.temperature / hotDrive) * 100)}%` }} />
              </span>
            </span>
          )}
        </>
      ),
    },
    {
      key: 'health',
      label: 'Health',
      children: () => (
        <>
          <span className="monitor-values">
            <Value label="Health" high={bad(drive)} detail={life !== null && !bad(drive) ? 'life left' : advice[drive.health]}>
              {life !== null && !bad(drive) ? `${life}%` : words[drive.health]}
            </Value>
          </span>
          {life !== null && !bad(drive) ? <Arc percent={life} /> : null}
          <div className="monitor-sheet">
            {drive.reasons.length ? <p>{drive.reasons.join(' ')}</p> : null}
            <Facts
              values={[
                ['Powered on', reading(drive.powerOnHours, ' h').replace('Not reported', '–')],
                ['Spare', drive.availableSpare === null ? '–' : `${drive.availableSpare}%`],
                ['Wear', drive.percentageUsed === null ? '–' : `${drive.percentageUsed}%`],
              ]}
            />
          </div>
        </>
      ),
    },
    {
      key: 'errors',
      label: media ? 'Media errors' : 'Moved sectors',
      opens: errors !== null,
      children: () => (
        <>
          <span className="monitor-values">
            <Value
              label={media ? 'Media errors' : 'Moved sectors'}
              high={Boolean(errors)}
              detail={
                errors === null
                  ? 'It does not say'
                  : media
                    ? errors
                      ? 'Data could not be read'
                      : 'None found'
                    : drive.pendingSectors
                      ? `${drive.pendingSectors} more waiting`
                      : 'None waiting'
              }
            >
              {errors === null ? '–' : errors.toLocaleString()}
            </Value>
          </span>
          <div className="monitor-sheet">
            <Facts
              values={[
                ['Waiting', drive.pendingSectors?.toLocaleString() ?? '–'],
                ['Unreadable', drive.uncorrectableSectors?.toLocaleString() ?? '–'],
                ['Media errors', drive.mediaErrors?.toLocaleString() ?? '–'],
              ]}
            />
          </div>
        </>
      ),
    },
    {
      key: 'test',
      label: 'Self-test',
      children: () => (
        <>
          <span className="monitor-values">
            <Value
              label="Self-test"
              high={!running && last?.passed === false}
              detail={
                running
                  ? starting
                    ? undefined
                    : 'Testing'
                  : last
                    ? [last.type, since(drive.powerOnHours, last.hours)].filter(Boolean).join(', ')
                    : selfTest.supported
                      ? 'Not tested yet'
                      : 'Not supported'
              }
            >
              {running
                ? progress === undefined
                  ? 'Testing'
                  : `${progress}%`
                : last
                  ? last.passed === false
                    ? 'Errors'
                    : last.passed
                      ? 'Passed'
                      : last.status
                  : '–'}
            </Value>
          </span>
          <div className="monitor-sheet">
            {selfTest.supported && user?.operator ? (
              <div className="monitor-actions">
                {running ? (
                  <button type="button" className="monitor-act" disabled={starting} onClick={() => requestTest(drive, 'abort')}>
                    {starting && test.variables?.kind === 'abort' ? 'Stopping' : 'Stop test'}
                  </button>
                ) : (
                  <>
                    <button type="button" className="monitor-act" disabled={delayed} onClick={() => requestTest(drive, 'short')}>
                      {`Short test${selfTest.shortMinutes ? `, ${selfTest.shortMinutes} min` : ''}`}
                    </button>
                    <button type="button" className="monitor-act" data-plain disabled={delayed} onClick={() => requestTest(drive, 'extended')}>
                      {`Long test${selfTest.extendedMinutes ? `, ${selfTest.extendedMinutes >= 90 ? `${Math.round(selfTest.extendedMinutes / 60)} h` : `${selfTest.extendedMinutes} min`}` : ''}`}
                    </button>
                  </>
                )}
              </div>
            ) : (
              <p>{selfTest.supported ? 'Only an operator can test a drive.' : 'This drive cannot test itself.'}</p>
            )}
          </div>
        </>
      ),
    },
  ];
  return <Tiles tiles={tiles} open={open} onOpen={setOpen} />;
}

/** What only few people read, all in one place. */
function AllValues({ drive }: { drive: DriveHealth }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="monitor-act" data-plain onClick={() => setOpen(true)}>
        All values
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <PressedDialogContent size="md" className="monitor-drive-values">
          <DialogHeader>
            <DialogTitle>{drive.model}</DialogTitle>
          </DialogHeader>
          <DialogDescription className="drive-health">
            <DriveMetrics
              values={[
                ['Device', drive.device],
                ['Connection', drive.protocol],
                ['Firmware', drive.firmware ?? 'Not reported'],
                ['Size', size(drive.capacityBytes)],
              ]}
            />
            {drive.tests.length ? (
              <section aria-label="Self-tests">
                <h4>Self-tests</h4>
                <ul className="monitor-drive-tests">
                  {drive.tests.map((entry, index) => (
                    <li key={`${entry.type}-${entry.hours}-${index}`}>
                      <span>{entry.type}</span>
                      <span data-failed={entry.passed === false || undefined}>{entry.status}</span>
                      <span>{reading(entry.hours, ' h')}</span>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <DriveDetails active={drive} />
          </DialogDescription>
        </PressedDialogContent>
      </Dialog>
    </>
  );
}
