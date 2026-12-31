import { roomBetweenBars } from '@/desktop/bar-room';
import { useContext, useLayoutEffect, useRef, useState, type ComponentProps, type RefObject } from 'react';
import { DialogContent } from './Dialog';
import { placeAnchoredConfirmation } from './anchor-position';
import { askInPlace } from './ask-in-place';
import { animateConfirmationSurface } from './confirmation-morph';
import { menuQuestion, type PressedEntry, pressedEntry, quietFocus, wasDeclined } from './pressed';
import { QuestionFormContext } from './question-form';

const widths = { sm: 22, md: 32, lg: 40, xl: 56 } as const;

export function AnchoredDialogContent({
  anchor,
  action = false,
  alignChoices = false,
  expand: expands = true,
  morph: morphs = expands,
  topLayer = true,
  closeDisabled = false,
  inPlace = false,
  ...props
}: Omit<ComponentProps<typeof DialogContent>, 'ref' | 'presentation'> & {
  anchor: RefObject<HTMLElement | null>;
  action?: boolean;
  alignChoices?: boolean;
  expand?: boolean;
  morph?: boolean;
  /** Keep forms with portaled dropdowns in the same stacking layer as their menus. */
  topLayer?: boolean;
  /** The pressed control becomes the question itself. Only for stopping, restarting and removing an app. */
  inPlace?: boolean;
}) {
  const form = useContext(QuestionFormContext);
  const kind = props.kind ?? (action ? 'question' : 'dialog');
  const question = kind === 'question';
  /** A theme may ask somewhere else, and shows every form as one. */
  const beside = !form || (kind === 'question' && (form.shape === 'balloon' || form.shape === 'inline'));
  const expand = expands && !form;
  const asksInPlace = question && inPlace && expand;
  const morph = morphs && !form && !asksInPlace;
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const outside = useRef<HTMLElement | null>(null);
  const size = useRef(props.size ?? 'sm');
  size.current = props.size ?? 'sm';
  const opened = useRef<{ panel: HTMLElement; entry?: PressedEntry; held?: HTMLElement }>(undefined);
  const reposition = useRef<() => void>(undefined);

  useLayoutEffect(() => {
    if (!beside || !panel || panel.dataset.state === 'closed') return;

    if (opened.current?.panel !== panel) {
      const pressed = expand ? pressedEntry(anchor.current) : undefined;
      const held = pressed?.item.isConnected && 'asks' in pressed.item.dataset;
      opened.current = { panel, entry: held ? undefined : pressed, held: held ? pressed.item : undefined };
    }
    const { entry, held } = opened.current;
    const opener = held?.isConnected ? held : anchor.current;
    // Radix coordinates dismissal and focus with the existing dialog stack.
    // Manual Popover enhances stacking without introducing a second dismissal path.
    if (topLayer && typeof panel.showPopover === 'function' && !panel.matches(':popover-open')) {
      panel.setAttribute('popover', 'manual');
      try {
        panel.showPopover();
      } catch {
        panel.removeAttribute('popover');
      }
    }

    if (asksInPlace) {
      if (!opener?.getClientRects().length) return;
      const asking = askInPlace(panel, opener, {
        width: Number.parseFloat(getComputedStyle(panel).fontSize) * widths[size.current],
        still: () =>
          panel.matches('[data-reduced="true"]') ||
          document.documentElement.dataset.orbisEffects === 'low' ||
          window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      });
      return () => asking.dispose();
    }

    let frame: number | undefined;
    let originMeasured = false;
    // Measure once per opening. The skeleton, real fields and errors can
    // all have different heights, but the controls must stay on one edge.
    let openingSide: 'top' | 'bottom' | undefined;
    let paint: ReturnType<typeof animateConfirmationSurface>;
    function updatePosition() {
      if (!panel || !opener?.isConnected || !opener.getClientRects().length) return;
      const viewport = window.visualViewport;
      const bounds = {
        left: viewport?.offsetLeft ?? 0,
        top: viewport?.offsetTop ?? 0,
        right: (viewport?.offsetLeft ?? 0) + (viewport?.width ?? window.innerWidth),
        bottom: (viewport?.offsetTop ?? 0) + (viewport?.height ?? window.innerHeight),
      };
      const windowBounds = opener.closest('.desktop-window-content')?.getBoundingClientRect();
      if (windowBounds) {
        bounds.left = Math.max(bounds.left, windowBounds.left);
        if (!expand) bounds.top = Math.max(bounds.top, windowBounds.top);
        bounds.right = Math.min(bounds.right, windowBounds.right);
        bounds.bottom = Math.min(bounds.bottom, windowBounds.bottom);
      }
      const button = opener.getBoundingClientRect();
      const rect = entry ? new DOMRect(button.left + entry.left, button.top + entry.top, entry.width, entry.height) : button;
      const hidden = rect.bottom <= bounds.top || rect.top >= bounds.bottom;
      const room = roomBetweenBars(opener);
      if (!expand) bounds.top = Math.max(bounds.top, room.top);
      bounds.bottom = Math.min(bounds.bottom, room.bottom);
      bounds.left = Math.max(bounds.left, room.left);
      bounds.right = Math.min(bounds.right, room.right);

      const preferredWidth = Number.parseFloat(getComputedStyle(panel).fontSize) * widths[size.current];
      const width = Math.min(preferredWidth, Math.max(0, bounds.right - bounds.left - 16), Math.max(0, (viewport?.width ?? window.innerWidth) - 32));
      if (width <= 0 || bounds.bottom - bounds.top < 32 || hidden) {
        panel.removeAttribute('data-placement');
        panel.style.removeProperty('left');
        panel.style.removeProperty('top');
        panel.style.removeProperty('bottom');
        panel.style.removeProperty('width');
        panel.style.removeProperty('max-height');
        panel.style.removeProperty('--orbis-confirmation-height');
        return;
      }

      panel.style.width = `${width}px`;
      const card = panel.querySelector('.orbis-named-choices') && opener.closest('[part~="card"]')?.getBoundingClientRect();
      if (card && rect.left + rect.width / 2 + width / 2 > card.right) bounds.right = Math.min(bounds.right, rect.right + 8);
      const origin = morph ? { x: rect.width / 2, y: rect.height } : undefined;
      const choices = alignChoices && panel.querySelector<HTMLElement>('.orbis-action-choices');
      const height = panel.scrollHeight + panel.offsetHeight - panel.clientHeight;
      const choiceY = choices ? panel.clientTop + choices.offsetTop + choices.offsetHeight / 2 : 0;
      const position = placeAnchoredConfirmation(
        rect,
        { width, height },
        bounds,
        expand,
        choices
          ? {
              x: panel.clientLeft + choices.offsetLeft + choices.offsetWidth / 2,
              y: panel.dataset.placement === 'top' ? height - choiceY : choiceY,
            }
          : undefined,
        openingSide,
      );
      openingSide ??= position.side;
      panel.style.left = `${position.left}px`;
      // Let layout hold the button edge in place as a wizard changes height.
      // Recomputing top from last frame's height makes the footer drift.
      const pinBottom = expand && position.side === 'top';
      const pinnedEdge = position.top + Math.min(height, position.maxHeight);
      panel.style.top = pinBottom ? 'auto' : `${position.top}px`;
      panel.style.bottom = pinBottom ? `${window.innerHeight - pinnedEdge}px` : 'auto';
      panel.style.maxHeight = `${position.maxHeight}px`;
      panel.style.setProperty('--orbis-confirmation-height', panel.style.maxHeight);
      panel.dataset.placement = position.side;
      paint?.sync();
      if (!origin || originMeasured || !rect.width || !rect.height) return;
      const pivotX = Math.min(width, Math.max(0, rect.left + origin.x - position.left));
      const pivotY = position.side === 'top' ? panel.offsetHeight : 0;
      const scaleX = rect.width / width;
      const scaleY = rect.height / Math.max(1, panel.offsetHeight);
      const x = rect.left - position.left - pivotX * (1 - scaleX);
      const y = rect.top - position.top - pivotY * (1 - scaleY);
      const corner = entry ? String(entry.surface.borderRadius) : getComputedStyle(opener).borderTopLeftRadius;
      const radius = Math.min(Number.parseFloat(corner) || 0, rect.height / 2, rect.width / 2);
      panel.style.setProperty('--orbis-confirm-origin', `${pivotX}px`);
      panel.style.setProperty('--orbis-confirm-start', `translate3d(${x}px, ${y}px, 0) scale(${scaleX}, ${scaleY})`);
      panel.style.setProperty('--orbis-confirm-start-radius', `${radius / scaleX}px / ${radius / scaleY}px`);
      originMeasured = true;
      if (
        !panel.matches('[data-reduced="true"]') &&
        document.documentElement.dataset.orbisEffects !== 'low' &&
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ) {
        paint = animateConfirmationSurface(panel, opener, {
          entry,
          home: () => (held && !(question && wasDeclined(panel)) ? (anchor.current ?? opener) : opener),
        });
      }
    }

    function schedulePosition(event?: Event) {
      // Scrolling a form inside the dialog cannot move its anchor.
      if (event instanceof Event && event.target instanceof Node && panel?.contains(event.target)) return;
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        updatePosition();
      });
    }

    updatePosition();
    reposition.current = updatePosition;
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(() => updatePosition()) : null;
    observer?.observe(panel);
    for (const child of panel.children) {
      if (!child.classList.contains('orbis-confirmation-paint')) observer?.observe(child);
    }
    if (opener) observer?.observe(opener);
    window.addEventListener('resize', schedulePosition);
    window.addEventListener('scroll', schedulePosition, true);
    window.visualViewport?.addEventListener('resize', schedulePosition);
    window.visualViewport?.addEventListener('scroll', schedulePosition);
    return () => {
      reposition.current = undefined;
      paint?.dispose();
      observer?.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedulePosition);
      window.removeEventListener('scroll', schedulePosition, true);
      window.visualViewport?.removeEventListener('resize', schedulePosition);
      window.visualViewport?.removeEventListener('scroll', schedulePosition);
    };
  }, [alignChoices, anchor, asksInPlace, beside, expand, morph, panel, question, topLayer]);

  useLayoutEffect(() => {
    // The entry may be gone by the time its question is answered. The menu is not.
    const menu = opened.current?.panel === panel ? opened.current?.held?.closest('[role="menu"]') : undefined;
    if (!panel || !menu) return;
    const tell = (name: string) => menu.dispatchEvent(new CustomEvent(name));
    const end = () => tell(question && wasDeclined(panel) ? menuQuestion.declined : menuQuestion.answered);
    let open = false;
    const follow = () => {
      if (open === (panel.dataset.state === 'open')) return;
      open = !open;
      if (open) tell(menuQuestion.asked);
      else end();
    };
    follow();
    const observer = new MutationObserver(follow);
    observer.observe(panel, { attributeFilter: ['data-state'] });
    return () => {
      observer.disconnect();
      if (open) end();
    };
  }, [panel, question]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Another size only moves the open panel. It must not open again.
  useLayoutEffect(() => reposition.current?.(), [props.size]);

  return (
    <DialogContent
      {...props}
      ref={setPanel}
      presentation={beside ? 'anchored' : 'dialog'}
      size={props.size ?? (beside ? undefined : 'sm')}
      kind={kind}
      data-in-place={asksInPlace ? 'tall' : undefined}
      data-action-pill={(action && !form && !asksInPlace) || undefined}
      data-confirmation-morph={morph || undefined}
      data-painted-confirmation={morph || undefined}
      hideClose={(action && !(form && kind === 'dialog')) || props.hideClose}
      closeDisabled={closeDisabled}
      restoreFocusTo={props.restoreFocusTo ?? anchor}
      onOpenAutoFocus={(event) => {
        outside.current = null;
        props.onOpenAutoFocus?.(event);
        if (event.defaultPrevented || !(event.target instanceof HTMLElement)) return;
        const cancel = event.target.querySelector<HTMLElement>('[data-confirmation-cancel], [data-cancel]');
        if (!cancel || (!asksInPlace && event.target.scrollHeight > event.target.clientHeight)) return;
        event.preventDefault();
        cancel.focus(quietFocus());
      }}
      onCloseAutoFocus={(event) => {
        props.onCloseAutoFocus?.(event);
        if (event.defaultPrevented) return;
        if (outside.current?.isConnected && outside.current === document.activeElement) {
          event.preventDefault();
          return;
        }
        const item = opened.current?.held;
        if (item?.isConnected && item.getClientRects().length && !item.matches('[aria-disabled="true"]')) {
          event.preventDefault();
          item.focus({ preventScroll: true });
        }
      }}
      onEscapeKeyDown={(event) => {
        if (closeDisabled) event.preventDefault();
        else props.onEscapeKeyDown?.(event);
      }}
      onInteractOutside={(event) => {
        if (closeDisabled) {
          event.preventDefault();
          return;
        }
        props.onInteractOutside?.(event);
        const node = event.detail.originalEvent.target;
        outside.current =
          node instanceof Element ? node.closest<HTMLElement>('button,a[href],[data-orbis-href],input,select,textarea,[tabindex]') : null;
      }}
    />
  );
}
