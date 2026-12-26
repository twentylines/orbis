import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { WakeButton } from '@/components/recovery-progress/wake-button';
import type { Cover } from './session-cover';
import './plain-screen.css';

const titles: Partial<Record<Cover['reason'], string>> = { update: 'Updating Orbis', 'update-undone': 'The update was undone' };
function textOf({ template, reason, step, problem, over, target }: Cover) {
  if (problem) return problem;
  if (titles[reason] && template === 'shutdown') return step;
  if (reason === 'suspend' && over) return 'Your apps are still running.';
  if (reason === 'off' && over && target !== 'server') return 'Run orbis in the server’s terminal to use Orbis again.';
  return undefined;
}

/** What covers the screen in a theme that brings no template for it: the same words, in its own colours, letters and parts. */
export function PlainScreen({ cover }: { cover: Cover }) {
  const { template, reason, step, over, played, wake, waking, failed, progress } = cover;
  const title = (template === 'shutdown' && titles[reason]) || step;
  const percent = progress === undefined ? undefined : Math.round(progress);
  const wakes = Boolean(over && played && wake);
  return (
    <div className="plain-screen">
      {wakes && wake ? <WakeButton state={waking ? 'waking' : 'asleep'} onWake={wake} /> : <OrbisLogo part={`${template}.icon`} size={84} plain />}
      <h1 part={`${template}.title`}>{title}</h1>
      {over || failed ? null : (
        <div
          part="progress"
          className="template-progress"
          role="progressbar"
          aria-label={percent === undefined ? 'In progress' : `${percent}%`}
          aria-busy={percent === undefined || undefined}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <span part="progress.bar" style={percent === undefined ? undefined : { inlineSize: `${percent}%` }} />
        </div>
      )}
      <p part={`${template}.text`}>{textOf(cover)}</p>
    </div>
  );
}
