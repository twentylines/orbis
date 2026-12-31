import { Suspense, useId, type ReactNode } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { useReducedMotion, useReducedTransparency } from '@/desktop/motion-preferences';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useCovered } from '@/modules/themes/session/session-cover';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { GlobePassage } from './globe-passage';
import { useRestoreFlies } from './restore-hold';
import { RecoveryProgressBar } from './recovery-progress';
import { formationProgress } from '@/components/startup/dot-formation';
import { createLazy } from '@/lib/lazy-component';
import { ThemeBox, useThemed } from '@/modules/themes/theme-box';
import '@/components/startup/orbit-sky.css';
import './recovery-scene.css';

const restoreSpace = createLazy(
  () => import('./restore-space'),
  (module) => module.RestoreSpace,
);
const RestoreSpace = restoreSpace.Component;

export function RecoverySpace({ children }: { children?: ReactNode }) {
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
      {children}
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
  variant: given,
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
  const [covered, flying] = [useCovered(), useRestoreFlies()];
  const shown = open && !covered && !flying;
  const solid = useReducedTransparency();
  const reduced = useReducedMotion();
  const themed = useThemed() && !mark;
  const variant = given ?? 'restore';
  // A restore looks like the travel in Memory Lane, wherever it is seen.
  const travels = given === 'restore' && !mark && (active || progress !== undefined);
  const updating = variant === 'update' || variant === 'downgrade';
  const percentage = formationProgress(progress);
  const explanation = detail ? (
    <p part="shutdown.text" className="recovery-scene-detail">
      {detail}
    </p>
  ) : null;
  const bar =
    !progressContent && (active || progress !== undefined) ? (
      <RecoveryProgressBar label={status ?? title} percentage={percentage} variant={percentage === undefined ? 'scan' : 'bar'} />
    ) : null;
  const holdOpen = {
    presentation: 'scene',
    kind: 'shutdown',
    closeDisabled: true,
    hideClose: true,
    onEscapeKeyDown: (event: Event) => event.preventDefault(),
    onInteractOutside: (event: Event) => event.preventDefault(),
  } as const;
  if (themed)
    return (
      <Dialog open={shown} onOpenChange={() => undefined}>
        <DialogContent {...holdOpen} aria-describedby={undefined} className="theme-box-scene">
          <DialogTitle className="visually-hidden">{title}</DialogTitle>
          <ThemeBox title={title} text={[status?.replace(/\.$/, ''), detail].filter(Boolean).join('. ')}>
            <div className="theme-box-answers">
              {bar}
              {progressContent}
              {actions ? <div className="theme-box-row">{actions}</div> : null}
            </div>
          </ThemeBox>
        </DialogContent>
      </Dialog>
    );
  const holds = {
    ...holdOpen,
    className: 'recovery-scene',
    'data-solid': solid || undefined,
    'data-visible': visible,
    'data-reduced': Boolean(reduced),
    'data-indicator': indicator,
    'data-departing': departing || undefined,
  };
  const readout = (
    <>
      {status ? (
        <output part="shutdown.text" aria-live="polite">
          <span key={status}>{status}</span>
        </output>
      ) : null}
      {!updating && explanation}
      {bar}
      {updating && explanation}
    </>
  );
  const plain = (
    <>
      <RecoverySpace>
        {updating && !reduced && document.documentElement.dataset.orbisEffects !== 'low' ? <GlobePassage departing={departing} /> : null}
      </RecoverySpace>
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
    </>
  );
  return (
    <Dialog open={shown} onOpenChange={() => undefined}>
      <DialogContent
        {...holds}
        data-variant={variant}
        data-footer={Boolean(stages) || undefined}
        onOpenAutoFocus={mark ? (event) => event.preventDefault() : undefined}
      >
        {travels ? (
          <ErrorBoundary fallback={plain}>
            <Suspense fallback={<DialogTitle className="visually-hidden">{title}</DialogTitle>}>
              <RestoreSpace
                label={title}
                progress={progress}
                active={active}
                heading={<DialogTitle>{title}</DialogTitle>}
                text={(active && detail) || status || detail}
                actions={actions}
              />
            </Suspense>
          </ErrorBoundary>
        ) : (
          plain
        )}
        {stages}
      </DialogContent>
    </Dialog>
  );
}
