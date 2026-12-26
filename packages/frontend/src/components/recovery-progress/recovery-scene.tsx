import { useId, type ReactNode } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { useReducedMotion, useReducedTransparency } from '@/desktop/motion-preferences';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useCovered } from '@/modules/themes/session/session-cover';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { RecoveryProgressBar } from './recovery-progress';
import { formationProgress } from '@/components/startup/dot-formation';
import '@/components/startup/orbit-sky.css';
import './recovery-scene.css';

export function RecoverySpace() {
  const clouds = useId();
  return (
    <div className="orbit-sky" aria-hidden="true">
      <div className="orbit-limb">
        <div className="orbit-clouds">
          <svg aria-hidden="true" viewBox="0 0 1100 360" preserveAspectRatio="none">
            <defs>
              <filter id={clouds} x="0" y="0" width="100%" height="100%" colorInterpolationFilters="sRGB">
                <feTurbulence type="fractalNoise" baseFrequency=".019 .16" numOctaves="4" seed="41" />
                <feColorMatrix values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  2 2 1 0 -2.48" result="cloudMask" />
                <feFlood floodColor="currentColor" />
                <feComposite in2="cloudMask" operator="in" />
              </filter>
            </defs>
            <rect width="1100" height="360" filter={`url(#${clouds})`} />
          </svg>
        </div>
      </div>
      <div className="orbit-passage" />
    </div>
  );
}

export function RecoveryScene({
  open = true,
  title,
  status,
  detail,
  progress,
  progressContent,
  stages,
  active,
  departing = false,
  variant = 'restore',
  indicator = 'progress',
  mark,
  actions,
}: {
  open?: boolean;
  title: string;
  status?: string;
  detail?: string;
  progress?: number;
  progressContent?: ReactNode;
  stages?: ReactNode;
  active: boolean;
  departing?: boolean;
  variant?: 'restore' | 'update' | 'downgrade' | 'restart';
  indicator?: 'progress' | 'restart';
  /** Stands in place of the logo. */
  mark?: ReactNode;
  actions?: ReactNode;
}) {
  const visible = useWindowVisible();
  const covered = useCovered();
  const solid = useReducedTransparency();
  const reduced = useReducedMotion();
  const updating = variant === 'update' || variant === 'downgrade';
  const percentage = formationProgress(progress);
  const explanation = detail ? (
    <p part="shutdown.text" className="recovery-scene-detail">
      {detail}
    </p>
  ) : null;
  const readout = (
    <>
      {status ? (
        <output part="shutdown.text" aria-live="polite">
          <span key={status}>{status}</span>
        </output>
      ) : null}
      {!updating && explanation}
      {!progressContent && (active || progress !== undefined) ? (
        <RecoveryProgressBar label={status ?? title} percentage={percentage} variant={percentage === undefined ? 'scan' : 'bar'} />
      ) : null}
      {updating && explanation}
    </>
  );
  return (
    <Dialog open={open && !covered} onOpenChange={() => undefined}>
      <DialogContent
        presentation="scene"
        kind="shutdown"
        className="recovery-scene"
        data-solid={solid || undefined}
        data-visible={visible}
        data-reduced={Boolean(reduced)}
        data-variant={variant}
        data-indicator={indicator}
        data-departing={departing || undefined}
        data-footer={Boolean(stages) || undefined}
        closeDisabled
        hideClose
        onOpenAutoFocus={mark ? (event) => event.preventDefault() : undefined}
        onEscapeKeyDown={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
      >
        <RecoverySpace />
        <div className="recovery-scene-content" data-wake={mark ? '' : undefined}>
          {mark ?? <OrbisLogo part="shutdown.icon" size={84} plain />}
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription part={undefined} className="visually-hidden">
            Recovery status
          </DialogDescription>
          {updating && !progressContent ? <div className="recovery-update-readout">{readout}</div> : readout}
          {progressContent}
          {actions ? <div className="recovery-scene-actions">{actions}</div> : null}
        </div>
        {stages}
      </DialogContent>
    </Dialog>
  );
}
