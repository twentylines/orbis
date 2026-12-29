import { useRef, useState } from 'react';
import { IconDots } from '@tabler/icons-react';
import type { DriveHealth } from '@runtipi/common/schemas/drive-health';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { DriveDetails, DriveMetrics, reading, useDriveHealth } from '../components/drive-health';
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
  // A virtual disk has nothing to say.
  const drives = [...(data?.drives ?? [])].sort((left, right) => Number(left.health === 'unavailable') - Number(right.health === 'unavailable'));
  const drive = drives.find(({ id }) => id === chosen) ?? drives.find(bad) ?? drives[0];
  const missing = query.data?.available === false ? query.data : null;
  const tools = query.data?.toolsMissing === true;
  return (
    <>
      {query.isError || (missing && !tools) ? (
        <p className="monitor-note" role={query.isError ? 'alert' : undefined}>
          {missing?.reason ?? 'The drives could not be read.'}{' '}
          <button type="button" className="monitor-plain" aria-busy={query.isFetching} onClick={() => void query.refetch()}>
            Try again
          </button>
        </p>
      ) : null}
      {user?.operator && (missing || tools) ? (
        <SmartToolsInstaller
          key={path}
          serverId={server && !server.local ? server.id : null}
          drivePath={path}
          missing={!query.isError && tools}
          visible={visible}
        />
      ) : tools ? (
        <p className="monitor-note">Drive tools are missing</p>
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
            <span>
              <MoreOfDrive drive={drive} refresh={() => void query.refetch()} />
              {user?.operator && drive.selfTest.supported ? <TestButton key={drive.id} drive={drive} health={health} /> : null}
            </span>
          </footer>
        </>
      ) : null}
    </>
  );
}

function DriveTiles({ drive, health }: { drive: DriveHealth; health: ReturnType<typeof useDriveHealth> }) {
  const { delayed, waitsForTest } = health;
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
            <Value label="Temperature" high={hot}>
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
                limit={{ value: hotDrive, label: `limit ${hotDrive} °C` }}
                still
              />
              <span className="monitor-tile-controls" inert={!on}>
                <Choices small label="Time" value={span} choices={spans} onChange={setSpan} />
              </span>
            </>
          ) : drive.temperature === null ? null : (
            <span className="monitor-level">
              <small>{`limit ${hotDrive} °C`}</small>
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
      opens: drive.tests.length > 0,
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
            {drive.tests.length ? (
              <ul className="monitor-drive-tests">
                {drive.tests.slice(0, 4).map((entry, index) => (
                  <li key={`${entry.type}-${entry.hours}-${index}`}>
                    <span>{entry.type}</span>
                    <span data-failed={entry.passed === false || undefined}>{entry.status}</span>
                    <span>{since(drive.powerOnHours, entry.hours)}</span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </>
      ),
    },
  ];
  return <Tiles tiles={tiles} open={open} onOpen={setOpen} />;
}

const minutes = (time: number | null) => (time === null ? '' : time >= 90 ? `${Math.round(time / 60)} h` : `${time} min`);

/** Starts a test of the drive and stops a running one. */
function TestButton({ drive, health }: { drive: DriveHealth; health: ReturnType<typeof useDriveHealth> }) {
  const { delayed, test, waitsForTest } = health;
  const [open, setOpen] = useState(false);
  const { selfTest } = drive;
  const waiting = test.isPending || waitsForTest(drive);
  const run = (kind: 'short' | 'extended' | 'abort') => test.mutate({ drive, kind }, { onSuccess: () => setOpen(false) });
  if (selfTest.running || (waiting && !open))
    return (
      <>
        {test.isError ? (
          <small role="alert" data-high>
            {test.error.message}
          </small>
        ) : null}
        <button type="button" className="monitor-act" data-plain disabled={waiting} onClick={() => run('abort')}>
          {waiting ? (test.variables?.kind === 'abort' ? 'Stopping' : 'Starting') : 'Stop test'}
        </button>
      </>
    );
  return (
    <>
      <button
        type="button"
        className="monitor-act"
        disabled={delayed}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => {
          test.reset();
          setOpen(true);
        }}
      >
        Test drive
      </button>
      <Dialog open={open} onOpenChange={(on) => !test.isPending && setOpen(on)}>
        <PressedDialogContent kind="question" size="sm" closeDisabled={test.isPending} className="drive-test">
          <DialogHeader>
            <DialogTitle>{`Test ${drive.model}`}</DialogTitle>
          </DialogHeader>
          <DialogDescription>
            <span className="drive-test-kinds">
              {(['short', 'extended'] as const).map((kind) => (
                <button key={kind} type="button" className="btn" disabled={test.isPending || delayed} onClick={() => run(kind)}>
                  <strong>{kind === 'short' ? 'Short' : 'Long'}</strong>
                  <span>
                    {minutes(kind === 'short' ? selfTest.shortMinutes : selfTest.extendedMinutes) || (kind === 'short' ? 'Minutes' : 'Hours')}
                  </span>
                </button>
              ))}
            </span>
            {test.isError ? <span role="alert">{test.error.message}</span> : null}
          </DialogDescription>
          <DialogFooter>
            <button data-cancel type="button" className="btn" disabled={test.isPending} onClick={() => setOpen(false)}>
              Cancel
            </button>
          </DialogFooter>
        </PressedDialogContent>
      </Dialog>
    </>
  );
}

/** What only few people read. */
function MoreOfDrive({ drive, refresh }: { drive: DriveHealth; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <button ref={button} type="button" className="monitor-act" data-plain data-icon aria-label={`More for ${drive.model}`}>
            <IconDots size={18} aria-hidden="true" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={refresh}>Read again</DropdownMenuItem>
          <DropdownMenuItem asks onSelect={() => setOpen(true)}>
            SMART values
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={open} onOpenChange={setOpen}>
        <AnchoredDialogContent anchor={button} size="md" className="monitor-drive-values">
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
            <DriveDetails active={drive} />
          </DialogDescription>
        </AnchoredDialogContent>
      </Dialog>
    </>
  );
}
