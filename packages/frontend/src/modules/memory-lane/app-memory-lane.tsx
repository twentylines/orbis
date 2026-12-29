import { type ReactNode, useState } from 'react';
import { IconChevronRight } from '@tabler/icons-react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useMemoryLaneOpener } from './enter-memory-lane';
import { dayLabel, size, time, whyLabel } from './lane-words';
import { MemoryLaneTile } from './memory-lane-icon';
import { MEMORY_LANE } from './memory-lane-name';
import { useOrbisLaneSource } from './orbis-lane-source';

const SHOWN = 5;

/** The moments of one app, on its Backups tab. */
export function AppMemoryLane({ urn, more }: { urn: string; more?: ReactNode }) {
  const { user } = useAppContext();
  const visible = useWindowVisible();
  const source = useOrbisLaneSource(visible && user?.operator === true);
  const { open, lane } = useMemoryLaneOpener(source);
  const [starting, setStarting] = useState(false);
  const [problem, setProblem] = useState('');
  if (source.loading) return <output className="app-backups-empty">Reading the history…</output>;
  if (!source.history) return <p className="app-backups-empty">{source.problem}</p>;
  const { run, restore } = source.history;
  const moments = source.history.moments.flatMap((moment) => {
    const saved = moment.apps.find((app) => app.urn === urn);
    return saved ? [{ moment, saved }] : [];
  });
  const running = run?.status === 'running';
  const backUp = async () => {
    setStarting(true);
    setProblem('');
    try {
      await source.addMoment();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : 'The backup did not start.');
    } finally {
      setStarting(false);
    }
  };
  return (
    <>
      <header className="ml-app-head">
        <MemoryLaneTile size={28} />
        <h3>{MEMORY_LANE}</h3>
        <Button
          intent={moments.length ? undefined : 'primary'}
          variant={moments.length ? 'outline' : 'default'}
          disabled={starting || running || restore?.status === 'running'}
          onClick={() => void backUp()}
        >
          {running ? `Backing up${run.percent === null ? '…' : ` ${run.percent}%`}` : starting ? 'Starting…' : 'Back up now'}
        </Button>
        {moments.length ? (
          <Button intent="primary" data-ml-enter="" onClick={(event) => open(urn, event.currentTarget)}>
            Enter
          </Button>
        ) : null}
        {more}
      </header>
      {problem ? <InlineFeedback>{problem}</InlineFeedback> : null}
      {moments.length ? (
        <ul className="ml-app-moments" aria-label={`Moments of ${source.appName(urn)}`}>
          {moments.slice(0, SHOWN).map(({ moment, saved }) => (
            <li key={moment.id}>
              <button type="button" className="ml-app-moment" onClick={(event) => open(urn, event.currentTarget, moment.id)}>
                <strong>
                  {dayLabel(moment.at)} {time(moment.at)}
                </strong>
                <span>{saved.complete ? whyLabel(moment, source.appName) : 'Incomplete'}</span>
                <small>{saved.bytes == null ? '' : size(saved.bytes)}</small>
                <IconChevronRight size={16} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="app-backups-empty">No backup of {source.appName(urn)} yet</p>
      )}
      {moments.length > SHOWN ? (
        <button type="button" className="ml-app-more" onClick={(event) => open(urn, event.currentTarget)}>
          All {moments.length} moments
        </button>
      ) : null}
      {lane}
    </>
  );
}
