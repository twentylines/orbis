import { useLayoutEffect, useRef, useState, type ComponentProps, type RefObject } from 'react';
import { DialogContent } from './Dialog';
import { placeAnchoredConfirmation, type ConfirmationPoint } from './anchor-position';
import { animateConfirmationSurface } from './confirmation-morph';

export function AnchoredDialogContent({
  anchor,
  point,
  action = false,
  expand = true,
  morph = expand,
  closeDisabled = false,
  menuItem,
  ...props
}: Omit<ComponentProps<typeof DialogContent>, 'ref' | 'presentation'> & {
  anchor: RefObject<HTMLElement | null>;
  point?: ConfirmationPoint;
  action?: boolean;
  expand?: boolean;
  morph?: boolean;
  menuItem?: RefObject<HTMLElement | null>;
}) {
  const [panel, setPanel] = useState<HTMLDivElement | null>(null);
  const outside = useRef<HTMLElement | null>(null);

  const pointX = point?.x;
  const pointY = point?.y;
  useLayoutEffect(() => {
    if (!panel || panel.dataset.state === 'closed') return;

    const item = menuItem?.current;
    const opener = expand && item?.isConnected && item.getClientRects().length ? item : anchor.current;
    // Radix coordinates dismissal and focus with the existing dialog stack.
    // Manual Popover enhances stacking without introducing a second dismissal path.
    if (typeof panel.showPopover === 'function' && !panel.matches(':popover-open')) {
      panel.setAttribute('popover', 'manual');
      try {
        panel.showPopover();
      } catch {
        panel.removeAttribute('popover');
      }
    }

    let frame: number | undefined;
    let originMeasured = false;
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
      const bar = document.querySelector('.desktop-system-bar')?.getBoundingClientRect();
      const dock = document.querySelector('.desktop-dock')?.getBoundingClientRect();
      if (!expand && bar?.height) bounds.top = Math.max(bounds.top, bar.bottom);
      if (dock?.height) bounds.bottom = Math.min(bounds.bottom, dock.top);

      const rect = opener.getBoundingClientRect();
      const preferredWidth = Number.parseFloat(getComputedStyle(panel).fontSize) * (props.size === 'md' ? 32 : 22);
      const width = Math.min(preferredWidth, Math.max(0, bounds.right - bounds.left - 16), Math.max(0, (viewport?.width ?? window.innerWidth) - 32));
      if (width <= 0 || bounds.bottom - bounds.top < 32 || rect.bottom <= bounds.top || rect.top >= bounds.bottom) {
        panel.removeAttribute('data-placement');
        panel.style.removeProperty('left');
        panel.style.removeProperty('top');
        panel.style.removeProperty('width');
        panel.style.removeProperty('max-height');
        return;
      }

      panel.style.width = `${width}px`;
      const origin = morph ? { x: rect.width / 2, y: rect.height } : undefined;
      const position = placeAnchoredConfirmation(
        rect,
        { width, height: panel.scrollHeight + panel.offsetHeight - panel.clientHeight },
        bounds,
        pointX === undefined || pointY === undefined ? undefined : { x: pointX, y: pointY },
        expand,
      );
      panel.style.left = `${position.left}px`;
      panel.style.top = `${position.top}px`;
      panel.style.maxHeight = `${position.maxHeight}px`;
      panel.dataset.placement = position.side;
      paint?.sync();
      if (!origin || originMeasured || !rect.width || !rect.height) return;
      const pivotX = Math.min(width, Math.max(0, rect.left + origin.x - position.left));
      const pivotY = position.side === 'top' ? panel.offsetHeight : 0;
      const scaleX = rect.width / width;
      const scaleY = rect.height / Math.max(1, panel.offsetHeight);
      const x = rect.left - position.left - pivotX * (1 - scaleX);
      const y = rect.top - position.top - pivotY * (1 - scaleY);
      const buttonStyle = getComputedStyle(opener);
      const radius = Math.min(Number.parseFloat(buttonStyle.borderTopLeftRadius) || 0, rect.height / 2, rect.width / 2);
      panel.style.setProperty('--orbis-confirm-origin', `${pivotX}px`);
      panel.style.setProperty('--orbis-confirm-start', `translate3d(${x}px, ${y}px, 0) scale(${scaleX}, ${scaleY})`);
      panel.style.setProperty('--orbis-confirm-start-radius', `${radius / scaleX}px / ${radius / scaleY}px`);
      originMeasured = true;
      if (
        !panel.matches('[data-reduced="true"]') &&
        document.documentElement.dataset.orbisEffects !== 'low' &&
        !window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ) {
        paint = animateConfirmationSurface(panel, opener);
      }
    }

    function schedulePosition() {
      if (frame !== undefined) return;
      frame = requestAnimationFrame(() => {
        frame = undefined;
        updatePosition();
      });
    }

    updatePosition();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(schedulePosition) : null;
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
      paint?.dispose();
      observer?.disconnect();
      if (frame !== undefined) cancelAnimationFrame(frame);
      window.removeEventListener('resize', schedulePosition);
      window.removeEventListener('scroll', schedulePosition, true);
      window.visualViewport?.removeEventListener('resize', schedulePosition);
      window.visualViewport?.removeEventListener('scroll', schedulePosition);
    };
  }, [anchor, expand, menuItem, morph, panel, pointX, pointY, props.size]);

  return (
    <DialogContent
      {...props}
      ref={setPanel}
      presentation="anchored"
      data-action-pill={action || undefined}
      data-confirmation-morph={morph || undefined}
      data-painted-confirmation={morph || undefined}
      hideClose={action || props.hideClose}
      closeDisabled={closeDisabled}
      restoreFocusTo={anchor}
      onOpenAutoFocus={(event) => {
        outside.current = null;
        props.onOpenAutoFocus?.(event);
        if (event.defaultPrevented || !(event.target instanceof HTMLElement)) return;
        const cancel = event.target.querySelector<HTMLElement>('[data-confirmation-cancel]');
        if (!cancel || event.target.scrollHeight > event.target.clientHeight) return;
        event.preventDefault();
        cancel.focus({ preventScroll: true });
      }}
      onCloseAutoFocus={(event) => {
        props.onCloseAutoFocus?.(event);
        if (event.defaultPrevented) return;
        if (outside.current?.isConnected && outside.current === document.activeElement) {
          event.preventDefault();
          return;
        }
        const item = menuItem?.current;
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
        outside.current = node instanceof Element ? node.closest<HTMLElement>('button,a[href],input,select,textarea,[tabindex]') : null;
      }}
    />
  );
}
