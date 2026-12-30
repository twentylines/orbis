import { AppPicture } from '@/components/app-logo/app-logo';
import './memory-lane-card.css';
import { IconAlertTriangle } from '@tabler/icons-react';
import { type CSSProperties, type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { ProgressNumber } from '@/components/progress-number/progress-number';
import type { HistoryMoment } from '../history/history-api';
import { HomePicture, useView } from './home-picture';
import type { History } from './lane-model';
import type { LaneSource } from './lane-source';
import { restoreSubject, size } from './lane-words';
import { MemoryLaneTile } from './memory-lane-icon';
import { MEMORY_LANE } from './memory-lane-name';

export type Tone = 'warning' | 'danger' | undefined;
type Line = { icon?: string; text: string; more?: string };

/** How much is saved, in the unit of the whole. */
export function doneOf(done: number, total: number) {
  const [amount = '', unit = ''] = size(total).split(' ');
  const power = Math.max(0, ['B', 'KiB', 'MiB', 'GiB', 'TiB'].indexOf(unit));
  const digits = power < 2 ? 0 : 1;
  return `${(Math.min(done, total) / 1024 ** power).toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits })} of ${amount} ${unit}`;
}

/** What is being saved or put back, or nothing while nobody works. */
export function workOf(history: History, source: Pick<LaneSource, 'appName' | 'appIcon'>) {
  const { run, restore } = history;
  if (run?.status === 'running') {
    const { app, doneBytes, totalBytes, percent, message, step } = run;
    // An older Host does not say where it is.
    const last = step ? step === 'apps' : percent === 99 && doneBytes === totalBytes;
    const amount = !last && doneBytes !== undefined && totalBytes ? doneOf(doneBytes, totalBytes) : undefined;
    const line: Line = app
      ? { icon: source.appIcon(app), text: source.appName(app), more: last ? 'stops for a moment' : amount }
      : amount
        ? { text: 'Orbis', more: amount }
        : { text: message.replace(/\.$/, '') || 'Getting ready' };
    return { id: run.id, percent, line, label: 'Backing up' };
  }
  if (restore?.status === 'running') {
    const subject = restoreSubject(source.appName, restore.app, restore.path) ?? 'the server';
    return {
      id: restore.id,
      percent: restore.percent,
      line: { ...(restore.app && { icon: source.appIcon(restore.app) }), text: `Restoring ${subject}` } as Line,
      label: 'Restoring',
    };
  }
  return null;
}

type Work = NonNullable<ReturnType<typeof workOf>>;
/** Keeps finished work on the card until its number has reached the end. */
function useFinish(work: Work | null, succeeded: boolean) {
  const last = useRef<Work | null>(null);
  const [finished, setFinished] = useState<Work | null>(null);
  const working = Boolean(work);
  useLayoutEffect(() => {
    if (work) last.current = work;
  }, [work]);
  useLayoutEffect(() => {
    const was = last.current;
    if (working || !was) return;
    last.current = null;
    if (!succeeded) return;
    setFinished({ ...was, percent: 100, line: { text: was.label === 'Restoring' ? 'Restored' : 'Saved' } });
    const timer = window.setTimeout(() => setFinished(null), 1300);
    return () => {
      window.clearTimeout(timer);
      setFinished(null);
    };
  }, [working, succeeded]);
  return work ?? finished;
}

type Props = {
  source: LaneSource;
  history: History | undefined;
  moment: HistoryMoment | undefined;
  visible: boolean;
  tone: Tone;
  title: string;
  text: string;
  more?: string | undefined;
  /** Nothing is saved yet, so the line says what Memory Lane does. */
  first?: boolean | undefined;
  /** The main button and the way into the lane. */
  actions: ReactNode;
  facts: ReactNode;
  notice: ReactNode;
};

/** How the backups are doing: the last Home as a picture, and beside it the time or how far the present one is. */
export function MemoryLaneCard({ source, history, moment, visible, tone, title, text, more, first, actions, facts, notice }: Props) {
  const running = history ? workOf(history, source) : null;
  const work = useFinish(running, history?.run?.status === 'succeeded' || history?.restore?.status === 'succeeded');
  const percent = work?.percent ?? null;
  const line: Line = work?.line ?? { text, ...(more && { more }) };
  const view = useView();
  const left = work && percent !== null ? 1 - percent / 100 : work ? 1 : 0;
  return (
    <div className="mlc-box">
      <section
        id="setting-memory-lane"
        className="mlc"
        data-tone={tone}
        data-first={(first && !work) || undefined}
        data-working={work ? (percent === null ? 'soon' : '') : undefined}
        aria-label={`${MEMORY_LANE} status`}
      >
        <div
          className="mlc-picture"
          style={{ '--left': left.toFixed(3), '--picture-width': view.width, '--picture-height': view.height } as CSSProperties}
          aria-hidden="true"
        >
          {moment ? <HomePicture source={source} moment={moment} view={view} active={visible} /> : <MemoryLaneTile size={64} />}
        </div>
        <div className="mlc-text">
          <h2 className="mlc-name">
            <MemoryLaneTile size={24} />
            {MEMORY_LANE}
          </h2>
          <div className="mlc-words" aria-live="polite">
            <p className="mlc-head" data-number={percent === null ? undefined : ''}>
              <span className="mlc-title">
                {tone ? <IconAlertTriangle size={22} aria-hidden="true" /> : null}
                {work ? 'Starting' : title}
              </span>
              {percent === null ? null : (
                <span
                  className="mlc-number"
                  role="progressbar"
                  aria-label={work?.label}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(percent)}
                >
                  <ProgressNumber value={percent} />
                </span>
              )}
            </p>
            <p className="mlc-line">
              {line.icon ? <AppPicture key={line.icon} src={line.icon} width={20} height={20} /> : null}
              <span>
                <span>{line.text}</span>
                {line.more ? <span className="mlc-more">{line.more}</span> : null}
              </span>
            </p>
          </div>
          <div className="mlc-actions">{actions}</div>
        </div>
        {facts ? <div className="mlc-facts">{facts}</div> : null}
        {notice}
      </section>
    </div>
  );
}
