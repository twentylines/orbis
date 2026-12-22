import { useReducedMotion } from '@/desktop/motion-preferences';
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  type FocusEvent,
  type PropsWithChildren,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useIsPresent } from 'framer-motion';
import toast, { resolveValue, useToaster, type Toast } from 'react-hot-toast';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { IconAlertCircle, IconAlertTriangle, IconCheck, IconLoader2, IconX } from '@tabler/icons-react';
import { useDesktopDisplay } from '@/desktop/preferences';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import './orbis-toaster.css';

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

type Prompt = {
  message: ReactNode;
  disabled: boolean;
  confirmLabel: string;
  cancelLabel: string;
  onCancel: () => void;
  onConfirm: () => void;
};

// A pending decision belongs to the workspace, outside the timed toast queue.
const promptId = 'system-prompt';
const PromptContext = createContext<((prompt: Prompt | null) => void) | null>(null);

export function SystemPrompt(prompt: Prompt) {
  const setPrompt = useContext(PromptContext);
  useLayoutEffect(() => {
    setPrompt?.(prompt);
    return () => setPrompt?.(null);
  }, [setPrompt, prompt]);
  return null;
}

export function OrbisToaster({ children }: PropsWithChildren) {
  const [prompt, setPrompt] = useState<Prompt | null>(null);
  return (
    <PromptContext.Provider value={setPrompt}>
      {children}
      <NotificationTray prompt={prompt} />
    </PromptContext.Provider>
  );
}

function NotificationTray({ prompt }: { prompt: Prompt | null }) {
  const { preferences, resolvedMode } = useDesktopDisplay();
  const { toasts, handlers } = useToaster({
    duration: 5000,
    error: { duration: 8000 },
    loading: { duration: Number.POSITIVE_INFINITY },
    removeDelay: 280,
  });
  const reducedMotion = useReducedMotion();
  const tray = useRef<HTMLElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const hoveredIds = useRef(new Set<string>());
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const visibleToasts = toasts.filter((item) => item.visible);
  const hasVisibleNotifications = Boolean(prompt) || visibleToasts.length > 0;

  useEffect(() => {
    if (!hovered && !focused) return;
    const activeIds = new Set(visibleToasts.map((item) => item.id));
    if (prompt) activeIds.add(promptId);
    for (const id of [...hoveredIds.current]) {
      if (!activeIds.has(id)) hoveredIds.current.delete(id);
    }
    if (hoveredIds.current.size === 0 && hovered) setHovered(false);
    if (!activeIds.size) setFocused(false);
  }, [visibleToasts, prompt, hovered, focused]);

  // react-hot-toast resets the pause clock on every start, even while already paused.
  const paused = hasVisibleNotifications && (hovered || focused);
  const resume = useEffectEvent(handlers.endPause);
  useLayoutEffect(() => {
    if (!paused) return;
    handlers.startPause();
    return () => resume();
  }, [paused, handlers.startPause]);

  const enterCard = (id: string) => {
    if (hoveredIds.current.has(id)) return;
    hoveredIds.current.add(id);
    if (!hovered) setHovered(true);
  };
  const leaveCard = (id: string) => {
    hoveredIds.current.delete(id);
    if (hoveredIds.current.size === 0) setHovered(false);
  };

  const restoreFocus = (id: string) => {
    const focused = document.activeElement;
    if (!(focused instanceof HTMLElement) || focused.closest<HTMLElement>('[data-notification-id]')?.dataset.notificationId !== id) return;
    const visibleIds = new Set(toasts.filter((item) => item.visible).map((item) => item.id));
    if (prompt) visibleIds.add(promptId);
    const buttons = Array.from(tray.current?.querySelectorAll<HTMLButtonElement>('.orbis-notification-dismiss') ?? []).filter(
      (button) =>
        visibleIds.has(button.closest<HTMLElement>('[data-notification-id]')?.dataset.notificationId ?? '') &&
        button.closest<HTMLElement>('[data-notification-id]')?.dataset.notificationId !== id,
    );
    const previous = previousFocus.current;
    const target =
      buttons[0] ??
      (previous?.isConnected && !previous.closest('[inert],[hidden]')
        ? previous
        : document.querySelector<HTMLElement>('.desktop-dock-item[aria-current="page"], .desktop-search-trigger, .desktop-auth input, #root'));
    target?.focus({ preventScroll: true });
  };
  const dismiss = (id: string) => {
    hoveredIds.current.delete(id);
    if (hoveredIds.current.size === 0) setHovered(false);
    restoreFocus(id);
    toast.dismiss(id);
  };
  const onFocus = (event: FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      previousFocus.current = event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null;
    }
    setFocused(true);
  };

  if (typeof document === 'undefined') return null;
  return createPortal(
    <aside
      ref={tray}
      className="orbis-notifications orbis-theme"
      data-reduced-motion={reducedMotion || undefined}
      aria-label="Notifications"
      aria-live="off"
      data-desktop-mode={resolvedMode}
      data-desktop-preset={preferences.preset}
      onFocusCapture={onFocus}
      onClickCapture={(event) => {
        if (!(event.target instanceof Element)) return;
        const action = event.target.closest('.orbis-notification-action');
        const id = action?.closest<HTMLElement>('[data-notification-id]')?.dataset.notificationId;
        if (id) restoreFocus(id);
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      <AnimatePresence>
        {prompt && (
          <NotificationCard
            key={promptId}
            item={{ ...prompt, id: promptId, type: 'prompt', ariaProps: { role: 'status', 'aria-live': 'polite' } }}
            reducedMotion={reducedMotion}
            onHoverStart={enterCard}
            onHoverEnd={leaveCard}
            onDismiss={() => {
              hoveredIds.current.delete(promptId);
              if (hoveredIds.current.size === 0) setHovered(false);
              restoreFocus(promptId);
              prompt.onCancel();
            }}
          />
        )}
        {visibleToasts.map((item) => (
          <NotificationCard
            key={item.id}
            item={item}
            reducedMotion={Boolean(reducedMotion)}
            onHoverStart={enterCard}
            onHoverEnd={leaveCard}
            onDismiss={dismiss}
          />
        ))}
      </AnimatePresence>
    </aside>,
    document.body,
  );
}

type PromptItem = Prompt & { type: 'prompt'; id: string; ariaProps: Toast['ariaProps'] };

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
      <motion.span {...contentMotion} className="orbis-notification-icon" aria-hidden="true">
        {(!alert && item.type !== 'prompt' && item.icon) || <Icon size={alert || kind === 'loading' ? 24 : 34} />}
        {kind === 'success' && !alert && (
          <span className="orbis-notification-check">
            <IconCheck size={13} stroke={3} />
          </span>
        )}
      </motion.span>
      <motion.div {...contentMotion} className="orbis-notification-message">
        {item.type === 'prompt' ? item.message : resolveValue(item.message, item)}
      </motion.div>
      {item.type === 'prompt' ? (
        <motion.div {...contentMotion} className="orbis-notification-choices">
          <button
            type="button"
            className="orbis-notification-dismiss"
            disabled={!present}
            aria-label={item.cancelLabel}
            onClick={() => onDismiss(item.id)}
          >
            <IconX size={20} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="orbis-notification-action"
            disabled={!present || item.disabled}
            aria-label={item.confirmLabel}
            onClick={item.onConfirm}
          >
            <IconCheck size={20} aria-hidden="true" />
          </button>
        </motion.div>
      ) : (
        <motion.button
          {...contentMotion}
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
