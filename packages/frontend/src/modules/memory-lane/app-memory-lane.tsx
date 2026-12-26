import { Button } from '@/components/ui/Button';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useMemoryLaneOpener } from './enter-memory-lane';
import { dayLabelLower, time } from './lane-words';
import { MemoryLaneTile } from './memory-lane-icon';
import { MEMORY_LANE } from './memory-lane-name';
import { useOrbisLaneSource } from './orbis-lane-source';

/** The row on an app's Backups tab that opens Memory Lane on that app alone. */
export function AppMemoryLane({ urn }: { urn: string }) {
  const { user } = useAppContext();
  const visible = useWindowVisible();
  const source = useOrbisLaneSource(visible && user?.operator === true);
  const { open, lane } = useMemoryLaneOpener(source);
  if (!source.operator || !source.history) return null;
  const moments = source.history.moments.filter((moment) => moment.apps.some((app) => app.urn === urn));
  const newest = moments[0];
  return (
    <div className="ml-app-row">
      <MemoryLaneTile size={28} />
      <p>
        {newest
          ? `${moments.length} ${moments.length === 1 ? 'moment' : 'moments'} · newest ${dayLabelLower(newest.at)} ${time(newest.at)}`
          : `No moments of ${source.appName(urn)} yet`}
      </p>
      <Button
        size="sm"
        variant="outline"
        className="ml-enter"
        data-ml-enter=""
        disabled={!newest}
        onClick={(event) => open(urn, event.currentTarget)}
      >
        <MemoryLaneTile size={18} />
        <span>Enter {MEMORY_LANE}</span>
      </Button>
      {lane}
    </div>
  );
}
