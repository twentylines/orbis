import { useEffect, type ReactNode } from 'react';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import { resolveValue, type Toast } from 'react-hot-toast';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { IconAlertCircle, IconAlertTriangle, IconCheck, IconLoader2, IconX } from '@tabler/icons-react';
import { OrbisMotionConfig } from '@/desktop/motion-config';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';

const spring = { type: 'spring', stiffness: 440, damping: 30, mass: 0.92 } as const;
const retract = {
  opacity: 0,
  y: -9,
  scale: 0.86,
  transition: {
    y: { ...spring, restDelta: 0.4, restSpeed: 12 },
    scale: { ...spring, velocity: 2.2, restDelta: 0.008, restSpeed: 0.2 },
    opacity: { delay: 0.055, duration: 0.15 },
  },
} as const;

export type SystemPromptData = {
  message: ReactNode;
  disabled: boolean;
  confirmLabel: string;
  cancelLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
};

export type PromptItem = SystemPromptData & { type: 'prompt'; id: string; ariaProps: Toast['ariaProps'] };

export function AnimatedNotificationCards({
  prompt,
  promptId,
  visibleToasts,
  reducedMotion,
  onHoverStart,
  onHoverEnd,
  onDismiss,
  onDismissPrompt,
}: {
  prompt: SystemPromptData | null;
  promptId: string;
  visibleToasts: Toast[];
  reducedMotion: boolean;
  onHoverStart: (id: string) => void;
  onHoverEnd: (id: string) => void;
  onDismiss: (id: string) => void;
  onDismissPrompt: () => void;
}) {
  return (
    <OrbisMotionConfig>
      <AnimatePresence>
        {prompt && (
          <NotificationCard
            key={promptId}
            item={{ ...prompt, id: promptId, type: 'prompt', ariaProps: { role: 'status', 'aria-live': 'polite' } }}
            reducedMotion={reducedMotion}
            onHoverStart={onHoverStart}
            onHoverEnd={onHoverEnd}
            onDismiss={onDismissPrompt}
          />
        )}
        {visibleToasts.map((item) => (
          <NotificationCard
            key={item.id}
            item={item}
            reducedMotion={Boolean(reducedMotion)}
            onHoverStart={onHoverStart}
            onHoverEnd={onHoverEnd}
            onDismiss={onDismiss}
          />
        ))}
      </AnimatePresence>
    </OrbisMotionConfig>
  );
}

function NotificationCard({
  item,
  reducedMotion,
  onDismiss,
  onHoverStart,
  onHoverEnd,
}: {
  item: Toast | PromptItem;
  reducedMotion: boolean;
  onDismiss: (id: string) => void;
  onHoverStart: (id: string) => void;
  onHoverEnd: (id: string) => void;
}) {
  const present = useIsPresent();
  const alert = item.type === 'error' || item.ariaProps.role === 'alert';
  const kind = item.type;
  const message = item.type === 'prompt' ? item.message : resolveValue(item.message, item);
  useEffect(() => {
    if (!present || kind === 'loading' || kind === 'prompt') return;
    if (kind === 'error') publishThemeSound('notification.error');
    else if (kind === 'success') publishThemeSound('notification.success');
    else publishThemeSound(alert ? 'notification.warning' : 'notification.info');
  }, [alert, kind, present]);
  const contentMotion = { layout: reducedMotion ? false : 'position', transition: { layout: spring } } as const;
  const Icon = item.type === 'error' ? IconAlertCircle : alert ? IconAlertTriangle : item.type === 'loading' ? IconLoader2 : OrbisLogo;
  return (
    <motion.div
      layout={!reducedMotion}
      part="notification"
      data-level={alert ? (kind === 'error' ? 'error' : 'warning') : kind === 'success' ? 'success' : undefined}
      className="orbis-notification"
      data-notification-type={item.type}
      data-notification-alert={alert || undefined}
      data-notification-id={item.id}
      data-notification-exiting={!present}
      {...item.ariaProps}
      aria-live={present ? item.ariaProps['aria-live'] : 'off'}
      aria-atomic="true"
      inert={!present}
      onPointerEnter={() => present && onHoverStart(item.id)}
      onPointerMove={() => present && onHoverStart(item.id)}
      onPointerLeave={() => onHoverEnd(item.id)}
      onKeyDown={(event) => {
        if (present && item.type === 'prompt' && event.key === 'Escape') {
          event.stopPropagation();
          onDismiss(item.id);
        }
      }}
      initial={reducedMotion ? false : { opacity: 0, y: -24, scale: 0.88 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={reducedMotion ? { opacity: 0, transition: { duration: 0 } } : retract}
      transition={reducedMotion ? { duration: 0 } : { layout: spring, y: spring, scale: spring, opacity: { duration: 0.13 } }}
    >
      <motion.span
        {...contentMotion}
        part="notification.icon"
        data-source={item.type !== 'prompt' && item.icon ? 'app' : undefined}
        className="orbis-notification-icon"
        aria-hidden="true"
      >
        {(!alert && item.type !== 'prompt' && item.icon) || <Icon size={alert || kind === 'loading' ? 24 : 34} />}
        {kind === 'success' && !alert && (
          <span className="orbis-notification-check">
            <IconCheck size={13} stroke={3} />
          </span>
        )}
      </motion.span>
      <motion.div
        {...contentMotion}
        {...(typeof message === 'string' ? { part: 'notification.text' } : undefined)}
        className="orbis-notification-message"
      >
        {message}
      </motion.div>
      {item.type === 'prompt' ? (
        <motion.div {...contentMotion} part="notification.actions" className="orbis-notification-choices">
          <button
            part="button"
            type="button"
            className="orbis-notification-dismiss"
            disabled={!present}
            aria-label={item.cancelLabel}
            onClick={() => onDismiss(item.id)}
          >
            <IconX part="button.icon" size={20} aria-hidden="true" />
            <span part="button.label" className="orbis-notification-word">
              {item.cancelLabel}
            </span>
          </button>
          <button
            part="button"
            type="button"
            className="orbis-notification-action"
            disabled={!present || item.disabled}
            aria-label={item.confirmLabel}
            onClick={item.onConfirm}
          >
            <IconCheck part="button.icon" size={20} aria-hidden="true" />
            <span part="button.label" className="orbis-notification-word">
              {item.confirmLabel}
            </span>
          </button>
        </motion.div>
      ) : (
        <motion.button
          {...contentMotion}
          part="notification.close"
          type="button"
          className="orbis-notification-dismiss"
          disabled={!present}
          aria-label={alert ? 'Dismiss alert' : 'Dismiss notification'}
          onClick={() => onDismiss(item.id)}
        >
          <IconX size={16} stroke={1.8} aria-hidden="true" />
        </motion.button>
      )}
    </motion.div>
  );
}
