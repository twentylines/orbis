import { useReducedMotion } from '@/desktop/motion-preferences';
import {
  createContext,
  useContext,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type PropsWithChildren,
} from 'react';
import { createPortal } from 'react-dom';
import toast, { resolveValue, useToaster, type Toast } from 'react-hot-toast';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { IconAlertCircle, IconAlertTriangle, IconCheck, IconLoader2, IconX } from '@tabler/icons-react';
import { useDesktopDisplay } from '@/desktop/preferences';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { createLazy } from '@/lib/lazy-component';
import { useIdlePreload } from '@/lib/idle-preload';
import type { PromptItem, SystemPromptData } from './orbis-toaster-tray';
import { noticeText } from './notice-text';
import './orbis-toaster.css';
import { useBodyMark } from '@/lib/body-mark';

type Prompt = SystemPromptData;

const mostShown = 3;
const saysSame = (left: Toast, right: Toast) =>
  left.id === right.id || (typeof left.message === 'string' && left.message === right.message && left.type === right.type);

/** The latest few, and what is said twice only once. Older errors come back as soon as there is room. */
function shownToasts(toasts: readonly Toast[]) {
  const open = toasts.filter((item) => item.visible);
  const latest = open
    .filter((item, at) => open.findIndex((other) => saysSame(other, item)) === at)
    .sort((left, right) => right.createdAt - left.createdAt)
    .slice(0, mostShown);
  return open.filter((item) => latest.includes(item));
}

// A pending decision belongs to the workspace, outside the timed toast queue.
const promptId = 'system-prompt';
const animatedCards = createLazy(
  () => import('./orbis-toaster-tray'),
  (module) => module.AnimatedNotificationCards,
);
const PromptContext = createContext<((prompt: Prompt | null) => void) | null>(null);

export function SystemPrompt(prompt: Prompt) {
  const publish = useContext(PromptContext);
  const { message, disabled, confirmLabel, cancelLabel } = prompt;
  const latest = useRef(prompt);
  latest.current = prompt;
  useLayoutEffect(() => {
    if (!publish) return;
    publish({
      message,
      disabled,
      confirmLabel,
      cancelLabel,
      onCancel: () => latest.current.onCancel(),
      onConfirm: () => latest.current.onConfirm(),
    });
  }, [publish, message, disabled, confirmLabel, cancelLabel]);
  useLayoutEffect(() => () => publish?.(null), [publish]);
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
    error: { duration: Number.POSITIVE_INFINITY },
    loading: { duration: Number.POSITIVE_INFINITY },
    removeDelay: 280,
  });
  const reducedMotion = useReducedMotion();
  const tray = useRef<HTMLElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);
  const hoveredIds = useRef(new Set<string>());
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const visibleToasts = shownToasts(toasts);
  const hasVisibleNotifications = Boolean(prompt) || visibleToasts.length > 0;
  const AnimatedCards = useSyncExternalStore(
    animatedCards.subscribe,
    () => animatedCards.getLoaded(),
    () => null,
  );
  const [useAnimated, setUseAnimated] = useState(() => AnimatedCards !== null);

  useIdlePreload(animatedCards.preload, !AnimatedCards);

  useEffect(() => {
    if (hasVisibleNotifications && !AnimatedCards) animatedCards.preload();
  }, [hasVisibleNotifications, AnimatedCards]);

  useEffect(() => {
    if (AnimatedCards && !useAnimated && !hasVisibleNotifications) setUseAnimated(true);
  }, [AnimatedCards, useAnimated, hasVisibleNotifications]);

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
    const focusedElement = document.activeElement;
    if (!(focusedElement instanceof HTMLElement) || focusedElement.closest<HTMLElement>('[data-notification-id]')?.dataset.notificationId !== id)
      return;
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
        : document.querySelector<HTMLElement>(
            '.desktop-dock-item[aria-current="page"], .desktop-search-trigger, .bar-field, .desktop-auth input, #root',
          ));
    target?.focus({ preventScroll: true });
  };
  const dismiss = (id: string) => {
    hoveredIds.current.delete(id);
    if (hoveredIds.current.size === 0) setHovered(false);
    restoreFocus(id);
    const closed = toasts.find((item) => item.id === id);
    for (const item of toasts) if (item.visible && closed && saysSame(item, closed)) toast.dismiss(item.id);
  };
  const dismissPrompt = () => {
    hoveredIds.current.delete(promptId);
    if (hoveredIds.current.size === 0) setHovered(false);
    restoreFocus(promptId);
    prompt?.onCancel();
  };
  const onFocus = (event: FocusEvent<HTMLElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget)) {
      previousFocus.current = event.relatedTarget instanceof HTMLElement ? event.relatedTarget : null;
    }
    setFocused(true);
  };

  useBodyMark('orbis-theme');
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
      onKeyDownCapture={(event) => {
        if (!prompt || event.key !== 'Escape' || !(event.target instanceof Element)) return;
        const card = event.target.closest<HTMLElement>('[data-notification-id]');
        if (card?.dataset.notificationId === promptId && card.dataset.notificationExiting !== 'true') {
          event.stopPropagation();
          dismissPrompt();
        }
      }}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
      }}
    >
      {useAnimated && AnimatedCards ? (
        <AnimatedCards
          prompt={prompt}
          promptId={promptId}
          visibleToasts={visibleToasts}
          reducedMotion={Boolean(reducedMotion)}
          onHoverStart={enterCard}
          onHoverEnd={leaveCard}
          onDismiss={dismiss}
          onDismissPrompt={dismissPrompt}
        />
      ) : (
        <>
          {prompt && (
            <StaticNotificationCard
              key={promptId}
              item={{ ...prompt, id: promptId, type: 'prompt', ariaProps: { role: 'status', 'aria-live': 'polite' } }}
              onHoverStart={enterCard}
              onHoverEnd={leaveCard}
              onDismiss={dismissPrompt}
            />
          )}
          {visibleToasts.map((item) => (
            <StaticNotificationCard key={item.id} item={item} onHoverStart={enterCard} onHoverEnd={leaveCard} onDismiss={dismiss} />
          ))}
        </>
      )}
    </aside>,
    document.body,
  );
}

function StaticNotificationCard({
  item,
  onDismiss,
  onHoverStart,
  onHoverEnd,
}: {
  item: Toast | PromptItem;
  onDismiss: (id: string) => void;
  onHoverStart: (id: string) => void;
  onHoverEnd: (id: string) => void;
}) {
  const alert = item.type === 'error' || item.ariaProps.role === 'alert';
  const kind = item.type;
  const { message, named } = noticeText(kind, item.type === 'prompt' ? item.message : resolveValue(item.message, item), () => onDismiss(item.id));
  useEffect(() => {
    if (kind === 'loading' || kind === 'prompt') return;
    if (kind === 'error') publishThemeSound('notification.error');
    else if (kind === 'success') publishThemeSound('notification.success');
    else publishThemeSound(alert ? 'notification.warning' : 'notification.info');
  }, [alert, kind]);
  const Icon = item.type === 'error' ? IconAlertCircle : alert ? IconAlertTriangle : item.type === 'loading' ? IconLoader2 : OrbisLogo;
  return (
    <div
      part="notification"
      data-level={alert ? (kind === 'error' ? 'error' : 'warning') : kind === 'success' ? 'success' : undefined}
      className="orbis-notification"
      data-notification-type={item.type}
      data-notification-alert={alert || undefined}
      data-notification-id={item.id}
      data-notification-exiting={false}
      {...item.ariaProps}
      role={item.ariaProps.role}
      aria-live={item.ariaProps['aria-live']}
      aria-atomic="true"
      onPointerEnter={() => onHoverStart(item.id)}
      onPointerMove={() => onHoverStart(item.id)}
      onPointerLeave={() => onHoverEnd(item.id)}
    >
      <span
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
      </span>
      <div {...named} className="orbis-notification-message">
        {message}
      </div>
      {item.type === 'prompt' ? (
        <div part="notification.actions" className="orbis-notification-choices">
          <button part="button" type="button" className="orbis-notification-dismiss" aria-label={item.cancelLabel} onClick={() => onDismiss(item.id)}>
            <IconX part="button.icon" size={20} aria-hidden="true" />
            <span part="button.label" className="orbis-notification-word">
              {item.cancelLabel}
            </span>
          </button>
          <button
            part="button"
            type="button"
            className="orbis-notification-action"
            disabled={item.disabled}
            aria-label={item.confirmLabel}
            onClick={item.onConfirm}
          >
            <IconCheck part="button.icon" size={20} aria-hidden="true" />
            <span part="button.label" className="orbis-notification-word">
              {item.confirmLabel}
            </span>
          </button>
        </div>
      ) : (
        <button
          part="notification.close"
          type="button"
          className="orbis-notification-dismiss"
          aria-label={alert ? 'Dismiss alert' : 'Dismiss notification'}
          onClick={() => onDismiss(item.id)}
        >
          <IconX size={16} stroke={1.8} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
