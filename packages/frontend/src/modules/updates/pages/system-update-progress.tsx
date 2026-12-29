import { useLook } from '@/modules/themes/active-look';
import { WorkProgress } from '@/components/progress-number/work-progress';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { motion, useIsPresent } from 'framer-motion';
import { useId, useRef, useState } from 'react';
import { IconChevronDown, IconAlertTriangle } from '@tabler/icons-react';
import { useUpdateExpansion } from './use-update-expansion';
import { UpdateTerminal } from './update-terminal';

type PackageJob = {
  id: string;
  kind?: 'refresh' | 'smart-tools' | 'setup';
  state: 'queued' | 'running' | 'complete' | 'failed' | 'interrupted';
  message?: string;
  startedAt?: number;
  finishedAt?: number;
  rebootRequired?: boolean;
  operationCount?: number;
  output?: { text: string; bytes: number; truncated: boolean; updatedAt: number | null };
};

export function SystemUpdateActivity({ job }: { job: PackageJob }) {
  const reduced = useReducedMotion();
  const present = useIsPresent();
  return (
    <motion.div
      className="desktop-os-operation"
      inert={!present}
      initial={reduced ? false : { height: 0, opacity: 0 }}
      animate={{ height: 'auto', opacity: 1 }}
      exit={{ height: 0, opacity: 0 }}
      transition={
        reduced
          ? { duration: 0 }
          : {
              height: { duration: present ? 0.32 : 0.22, ease: [0.22, 0.82, 0.28, 1] },
              opacity: { duration: present ? 0.2 : 0.12, delay: present ? 0.08 : 0, ease: 'easeOut' },
            }
      }
    >
      <SystemUpdateProgress job={job} />
    </motion.div>
  );
}

export function SystemUpdateProgress({ job }: { job: PackageJob }) {
  const themed = Boolean(useLook()?.theme);
  const [expanded, setExpanded] = useState(false);
  const outputId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const busy = job.state === 'queued' || job.state === 'running';
  const checking = job.kind === 'refresh';
  const complete = job.state === 'complete';
  const expansion = useUpdateExpansion(expanded && !complete, toggle, useReducedMotion());
  const title =
    job.kind === 'setup'
      ? complete
        ? 'System updates enabled'
        : busy
          ? 'Installing update tools'
          : 'Update tools need attention'
      : job.kind === 'smart-tools'
        ? complete
          ? 'Drive tools installed'
          : busy
            ? 'Installing drive tools'
            : 'Drive tools need attention'
        : job.state === 'queued'
          ? 'Preparing system update'
          : job.state === 'running'
            ? checking
              ? 'Checking for updates'
              : 'Installing system updates'
            : complete
              ? checking
                ? 'Update check complete'
                : 'System update complete'
              : job.state === 'interrupted'
                ? 'System update interrupted'
                : checking
                  ? 'Update check failed'
                  : 'System update needs attention';
  const output = busy ? job.output?.text.trimEnd() : undefined;
  const latestLine = output?.slice(Math.max(output.lastIndexOf('\n'), output.lastIndexOf('\r')) + 1).trim();
  const detail = latestLine || job.message;
  const showPlan = !busy && !checking && job.operationCount !== undefined;
  const log = (
    <>
      {showPlan || job.startedAt || job.finishedAt ? (
        <dl part="facts">
          {showPlan ? (
            <div>
              <dt part="facts.name">Planned changes</dt>
              <dd part="facts.value">{job.operationCount}</dd>
            </div>
          ) : null}
          {job.startedAt ? (
            <div>
              <dt part="facts.name">Started</dt>
              <dd part="facts.value">
                <time dateTime={new Date(job.startedAt * 1000).toISOString()}>{new Date(job.startedAt * 1000).toLocaleString()}</time>
              </dd>
            </div>
          ) : null}
          {job.finishedAt ? (
            <div>
              <dt part="facts.name">Finished</dt>
              <dd part="facts.value">
                <time dateTime={new Date(job.finishedAt * 1000).toISOString()}>{new Date(job.finishedAt * 1000).toLocaleString()}</time>
              </dd>
            </div>
          ) : null}
        </dl>
      ) : null}
      <UpdateTerminal output={job.output} state={job.state} />
    </>
  );
  return (
    <fieldset
      part="notice"
      {...(complete ? { 'data-level': 'success' } : busy ? undefined : { 'data-level': 'error' })}
      className="system-update-progress"
      data-state={job.state}
      aria-label="System update progress"
      onKeyDown={(event) => {
        if (expanded && event.key === 'Escape' && !event.defaultPrevented) {
          event.stopPropagation();
          setExpanded(false);
          toggle.current?.focus({ preventScroll: true });
        }
      }}
    >
      {busy ? null : (
        <header>
          {complete ? null : (
            <span className="host-job-icon">
              <IconAlertTriangle part="notice.icon" size={21} aria-hidden="true" />
            </span>
          )}
          <div>
            <h3 part="notice.title" aria-live="polite">
              {title}
            </h3>
            {job.message && job.message !== title ? <p part="notice.text">{job.message}</p> : null}
          </div>
          {complete ? null : (
            <button
              part="button"
              type="button"
              className="desktop-update-action secondary host-job-header-toggle"
              ref={toggle}
              aria-controls={outputId}
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              <span part="button.label" className="orbis-control-label">
                View operation details
              </span>
              <IconChevronDown part="button.icon" className="update-disclosure" aria-hidden="true" size={16} />
            </button>
          )}
        </header>
      )}
      {complete ? (
        log
      ) : (
        <>
          {busy ? (
            <div className="host-job-summary">
              <strong part="notice.title" className={themed ? undefined : 'work-wait'} aria-live="polite">
                {title}
              </strong>
              {!checking && job.operationCount !== undefined && job.operationCount > 0 ? (
                <span className="host-job-count">
                  {job.operationCount} {job.operationCount === 1 ? 'change' : 'changes'}
                </span>
              ) : null}
              <button
                part="button"
                type="button"
                className="host-job-toggle"
                ref={toggle}
                aria-controls={outputId}
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                View live output
                <IconChevronDown part="button.icon" className="update-disclosure" aria-hidden="true" size={16} />
              </button>
              <WorkProgress label={title} value={undefined}>
                <progress part="progress" aria-label={title} />
              </WorkProgress>
              {detail && detail !== title ? (
                <span part="notice.text" className="host-job-detail">
                  {detail}
                </span>
              ) : null}
            </div>
          ) : null}
          <div className="host-update-expansion" ref={expansion} id={outputId} data-expanded={expanded} inert={!expanded}>
            <div>{log}</div>
          </div>
        </>
      )}
    </fieldset>
  );
}

export function UpdateRequestError({ error }: { error: Error }) {
  const removalsRequired = /requires removals or unsupported changes/i.test(error.message);
  const reason = 'status' in error && (error.status === 409 || error.status === 503) ? error.message : null;
  return (
    <div part="notice" data-level="error" className="system-update-error" role="alert">
      <p part="notice.text">
        {removalsRequired
          ? 'This update requires removing or replacing packages. Review and apply it directly on the server.'
          : reason || 'Check for updates again before continuing.'}
      </p>
    </div>
  );
}
