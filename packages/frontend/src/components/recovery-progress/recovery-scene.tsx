import { useId, useContext, type ReactNode } from 'react';
import { DialogOpenContext } from '@/components/ui/Dialog/Dialog';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/Dialog';
import { useReducedMotion, useReducedTransparency } from '@/desktop/motion-preferences';
import { useWindowVisible } from '@/desktop/window-visibility';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { StartupMark } from '@/components/startup/startup-mark';
import { DepthTravel } from './depth-travel';
import { RecoveryProgressBar } from './recovery-progress';
import { formationProgress } from '@/components/startup/dot-formation';
import '@/components/startup/orbit-sky.css';
import './recovery-scene.css';

function RecoverySpace({
  active,
  departing,
  variant,
  sharedBackdrop,
}: {
  active: boolean;
  departing: boolean;
  variant: 'restore' | 'update' | 'downgrade' | 'restart' | 'onboarding';
  sharedBackdrop: boolean;
}) {
  const clouds = useId();
  const open = useContext(DialogOpenContext);
  if (sharedBackdrop) return null;
  if (variant === 'update' || variant === 'downgrade' || variant === 'restart')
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
  return <DepthTravel active={active} departing={departing} distance={open ? 1 : 0} variant={variant} className="loading-galaxy-space" />;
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
  sharedBackdrop = false,
  footer,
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
  variant?: 'restore' | 'update' | 'downgrade' | 'restart' | 'onboarding';
  indicator?: 'progress' | 'restart';
  sharedBackdrop?: boolean;
  footer?: ReactNode;
  actions?: ReactNode;
}) {
  const visible = useWindowVisible();
  const solid = useReducedTransparency();
  const reduced = useReducedMotion();
  const updating = variant === 'update' || variant === 'downgrade';
  const percentage = formationProgress(progress);
  const explanation = detail ? <p className="recovery-scene-detail">{detail}</p> : null;
  const readout = (
    <>
      {status ? (
        <output aria-live="polite">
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
    <Dialog open={open} onOpenChange={() => undefined}>
      <DialogContent
        presentation="scene"
        className="recovery-scene"
        overlayClassName={sharedBackdrop ? 'recovery-scene-shared-overlay' : undefined}
        data-shared-backdrop={sharedBackdrop || undefined}
        data-solid={solid || undefined}
        data-visible={visible}
        data-reduced={Boolean(reduced)}
        data-variant={variant}
        data-indicator={indicator}
        data-departing={departing || undefined}
        data-footer={Boolean(footer || stages) || undefined}
        closeDisabled
        hideClose
        onEscapeKeyDown={(event) => event.preventDefault()}
        onInteractOutside={(event) => event.preventDefault()}
      >
        <RecoverySpace active={visible && (active || departing)} departing={departing} variant={variant} sharedBackdrop={sharedBackdrop} />
        <div className="recovery-scene-content">
          {variant === 'update' || variant === 'downgrade' || variant === 'restart' ? (
            <OrbisLogo size={84} plain />
          ) : progressContent ? null : (
            <StartupMark label={status ?? title} />
          )}
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="visually-hidden">Recovery status</DialogDescription>
          {updating && !progressContent ? <div className="recovery-update-readout">{readout}</div> : readout}
          {progressContent}
          {actions ? <div className="recovery-scene-actions">{actions}</div> : null}
        </div>
        {stages}
        {footer ? <p className="recovery-scene-footer">{footer}</p> : null}
      </DialogContent>
    </Dialog>
  );
}
