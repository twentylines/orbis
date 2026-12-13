import { useContext, type ReactNode } from 'react';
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
  variant: 'restore' | 'update' | 'downgrade' | 'onboarding';
  sharedBackdrop: boolean;
}) {
  const open = useContext(DialogOpenContext);
  if (sharedBackdrop) return null;
  if (variant === 'update' || variant === 'downgrade')
    return (
      <div className="orbit-sky" aria-hidden="true">
        <div className="orbit-limb" />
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
  variant?: 'restore' | 'update' | 'downgrade' | 'onboarding';
  indicator?: 'progress' | 'restart';
  sharedBackdrop?: boolean;
  footer?: ReactNode;
  actions?: ReactNode;
}) {
  const visible = useWindowVisible();
  const solid = useReducedTransparency();
  const reduced = useReducedMotion();
  const percentage = formationProgress(progress);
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
          {variant === 'update' || variant === 'downgrade' ? (
            <OrbisLogo size={84} plain />
          ) : progressContent ? null : (
            <StartupMark label={status ?? title} />
          )}
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="visually-hidden">Recovery status</DialogDescription>
          {status ? <output aria-live="polite">{status}</output> : null}
          {detail ? <p>{detail}</p> : null}
          {!progressContent && (active || progress !== undefined) ? (
            <div className="recovery-scene-progress">
              <RecoveryProgressBar label={status ?? title} percentage={percentage} variant={percentage === undefined ? 'scan' : 'bar'} />
              {percentage !== undefined ? <span aria-hidden="true">{Math.floor(percentage)}%</span> : null}
            </div>
          ) : null}
          {progressContent}
          {actions ? <div className="recovery-scene-actions">{actions}</div> : null}
        </div>
        {stages}
        {footer ? <p className="recovery-scene-footer">{footer}</p> : null}
      </DialogContent>
    </Dialog>
  );
}
