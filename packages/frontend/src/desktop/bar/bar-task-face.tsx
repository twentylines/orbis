import { IconAlertTriangle, IconDatabase, IconDeviceSdCard, IconFolderSymlink, IconPackage } from '@tabler/icons-react';
import type { CSSProperties } from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { type BarTask, percentOf } from './bar-tasks';
import { RollText } from './roll-text';

const glyphs = { packages: IconPackage, drives: IconDeviceSdCard, backup: IconDatabase, data: IconFolderSymlink, alert: IconAlertTriangle };

function TaskIcon({ icon, urn }: Pick<BarTask, 'icon' | 'urn'>) {
  if (icon === 'app') return <AppLogo urn={urn ?? ''} size={24} alt="" />;
  if (icon === 'orbis') return <OrbisLogo size={24} />;
  const Glyph = glyphs[icon];
  return <Glyph size={20} />;
}

/** The same fill in the pill and in every row of its list. `mini` is the round one of narrow windows. */
export function BarTaskFace({ task, mini = false, more = 0 }: { task: BarTask; mini?: boolean; more?: number }) {
  const { tone, value, text } = task;
  const band = tone === 'running' && value === undefined;
  const share = tone === 'running' ? (value ?? 0) : tone === 'done' ? 1 : 0;
  const mark =
    tone === 'done' ? (
      <svg className="bar-task-mark" viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
        <path d="M5 12.5l4.5 4.5l9.5 -10" pathLength="1" />
      </svg>
    ) : tone === 'failed' && task.icon !== 'alert' ? (
      <IconAlertTriangle className="bar-task-mark" size={18} aria-hidden="true" />
    ) : null;
  return (
    <span className="bar-task" data-tone={tone} data-band={band || undefined} data-mini={mini || undefined} aria-hidden="true">
      {mini ? (
        <svg className="bar-task-ring" viewBox="0 0 44 44" width="44" height="44" aria-hidden="true">
          <circle cx="22" cy="22" r="17.5" />
          <g>
            <circle
              cx="22"
              cy="22"
              r="17.5"
              pathLength="100"
              transform="rotate(-90 22 22)"
              strokeDasharray={`${band ? 26 : tone === 'failed' ? 100 : Math.max(0.1, share * 100)} 100`}
            />
          </g>
        </svg>
      ) : (
        <span className="bar-task-well">
          <span className="bar-task-fill" style={{ '--share': share } as CSSProperties} />
          <span className="bar-task-band" />
        </span>
      )}
      <span className="bar-task-icon" key={task.urn ?? task.icon} data-glyph={task.icon in glyphs || undefined}>
        <TaskIcon icon={task.icon} urn={task.urn} />
      </span>
      {mini ? null : <RollText text={text} />}
      {mini ? null : (
        <span className="bar-task-side">
          {mark ?? percentOf(value)}
          {more ? <span className="bar-task-more">+{more}</span> : null}
        </span>
      )}
      {mini && tone === 'done' ? mark : null}
    </span>
  );
}
