import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PropsWithChildren, type ReactNode } from 'react';
import { revealPageFocus, useDesktopWindows } from './window-viewport';
import { useCustomAppMotion } from './custom-app-motion';
import { prefersReducedMotion } from './motion-setting';
import { usePageFrame } from './page-frame';
import { pageScrollSelector } from './dock-scroll-state';
import { sectionMotionEasing, sectionMotionTiming, visibleSectionBounds } from './section-motion-geometry';
import { useDesktopDisplay } from './preferences';
import './route-surface.css';
import { RouteHeaderToolbarContext } from './route-header-toolbar';
import { RouteHeaderStatusContext } from './route-header-status';

const sizes = new Map<string, number>();

// A split pane can fill after its viewport has settled. Observe both sides
// of that measurement, independently of the dock's auto-hide preference.
function watchPaneOverflow(view: HTMLElement) {
  let panes: Element[] = [];
  const measure = () => {
    const fits = panes.map((pane) => pane.scrollHeight <= pane.clientHeight);
    for (const [index, pane] of panes.entries()) pane.toggleAttribute('data-pane-fits', fits[index]);
  };
  const resize = new ResizeObserver(measure);
  const observe = () => {
    resize.disconnect();
    panes = Array.from(view.querySelectorAll(pageScrollSelector));
    for (const pane of panes) {
      resize.observe(pane);
      for (const child of pane.children) resize.observe(child);
    }
  };
  const changes = new MutationObserver((records) => {
    for (const record of records) {
      if (record.target instanceof Element && record.target.matches(pageScrollSelector)) return observe();
      for (const node of [...record.addedNodes, ...record.removedNodes]) {
        if (node instanceof Element && (node.matches(pageScrollSelector) || node.querySelector(pageScrollSelector))) return observe();
      }
    }
  });
  changes.observe(view, { childList: true, subtree: true });
  observe();
  return () => {
    changes.disconnect();
    resize.disconnect();
    for (const pane of panes) pane.removeAttribute('data-pane-fits');
  };
}

export function RouteSurface({ label, icon, section, children }: PropsWithChildren<{ label: string; icon: ReactNode; section: string }>) {
  const surface = useRef<HTMLElement>(null);
  const changingForm = useCustomAppMotion(section, surface);
  const heading = useRef<HTMLElement>(null);
  const contentPane = useRef<HTMLDivElement>(null);
  const [toolbar, setToolbar] = useState<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<HTMLDivElement | null>(null);
  const focusFrame = useRef<number | null>(null);
  const deferred = useRef(false);
  const measured = useRef<{ key: string; height: number } | null>(null);
  const reveal = useRef<{ animation: Animation; target: number } | null>(null);
  const { preferences } = useDesktopDisplay();
  const desktop = useDesktopWindows();
  const frame = usePageFrame();
  const routeSection = section.split('/')[1];
  const mainSection = /^\/(?:apps|app-store|settings|tasks|monitor|updates)(?:\/|$)/.test(section);
  const sizeKey = `${section}:${window.innerWidth}:${preferences.appearance.textScale}`;
  const reserve = useMemo(() => sizes.get(sizeKey) ?? Math.max(280, window.innerHeight - 210), [sizeKey]);
  useLayoutEffect(() => {
    const pane = contentPane.current;
    if (!desktop || section !== '/apps' || !pane) return;
    const scrollAppList = (event: KeyboardEvent) => {
      if (frame && !frame.inUse()) return;
      if (
        (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') ||
        event.defaultPrevented ||
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        event.shiftKey ||
        event.isComposing ||
        !(event.target instanceof HTMLElement) ||
        event.target.isContentEditable ||
        event.target.closest('input, textarea, select, [role=dialog], [role=menu], [role=listbox], [role=tablist], [data-dock-scroll-ignore]')
      )
        return;
      if (pane.querySelector('.desktop-route-placeholder')) return;
      const catalogue = pane.querySelector<HTMLElement>('.store-split-desktop .store-catalogue-pane:not([hidden])');
      const scroller = catalogue ?? pane;
      if (catalogue && event.target.closest('.store-app-preview')) return;
      for (let node: HTMLElement | null = event.target; node && node !== scroller && scroller.contains(node); node = node.parentElement) {
        if (node.scrollHeight > node.clientHeight && /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowY)) return;
      }
      // Route arrows to the Apps list even when focus is still on the dock or header.
      event.preventDefault();
      scroller.scrollBy({ top: event.key === 'ArrowDown' ? 48 : -48, behavior: 'instant' });
    };
    window.addEventListener('keydown', scrollAppList);
    return () => window.removeEventListener('keydown', scrollAppList);
  }, [desktop, frame, section]);
  useLayoutEffect(() => {
    const view = surface.current;
    const title = heading.current;
    if (!mainSection || !view || !title) return;
    const measure = (height = title.offsetHeight) => view.style.setProperty('--desktop-route-header-height', `${height}px`);
    measure();
    const observer = new ResizeObserver(([entry]) => measure(entry?.borderBoxSize?.[0]?.blockSize));
    observer.observe(title, { box: 'border-box' });
    const stopWatching = watchPaneOverflow(view);
    return () => {
      stopWatching();
      observer.disconnect();
      view.style.removeProperty('--desktop-route-header-height');
    };
  }, [mainSection]);
  useLayoutEffect(() => {
    const view = surface.current;
    // These pages size their scrolling panes from the viewport, not their contents.
    if (!view || mainSection) return;
    const animateTo = (from: number, height: number, duration = sectionMotionTiming.surface as number) => {
      reveal.current?.animation.cancel();
      view.dataset.cardRevealing = 'true';
      const animation = view.animate([{ height: `${from}px` }, { height: `${height}px` }], {
        duration,
        easing: sectionMotionEasing,
      });
      animation.id = 'orbis-card-reveal';
      reveal.current = { animation, target: height };
      void animation.finished.then(
        () => {
          if (reveal.current?.animation !== animation) return;
          reveal.current = null;
          delete view.dataset.cardRevealing;
          const active = document.activeElement;
          if (active instanceof HTMLElement && view.contains(active)) revealPageFocus(active);
        },
        () => undefined,
      );
    };
    const measure = () => {
      if (view.querySelector('.desktop-route-placeholder')) {
        deferred.current = true;
        return;
      }
      const content = view.querySelector<HTMLElement>('.desktop-window-content');
      const title = heading.current;
      if (!content || !title) return;
      const height = Math.ceil(content.offsetHeight + title.offsetHeight + 2);
      sizes.set(sizeKey, height);
      if (sizes.size > 64) sizes.delete(sizes.keys().next().value as string);
      const previous = measured.current;
      measured.current = { key: sizeKey, height };
      if (deferred.current) {
        deferred.current = false;
        return;
      }
      if (view.dataset.sectionPhase === 'card') return;
      const underway = reveal.current;
      if (underway && ['running', 'paused'].includes(underway.animation.playState)) {
        if (Math.abs(underway.target - height) > 1) {
          const elapsed = typeof underway.animation.currentTime === 'number' ? underway.animation.currentTime : 0;
          const duration = Number(underway.animation.effect?.getTiming().duration) || sectionMotionTiming.surface;
          animateTo(view.getBoundingClientRect().height, height, Math.max(100, duration - elapsed));
        }
        return;
      }
      if (!previous || previous.key !== sizeKey || Math.abs(previous.height - height) < 1 || prefersReducedMotion() || !view.animate) return;
      const moving = view
        .getAnimations?.()
        .some(
          (animation) =>
            ['running', 'paused'].includes(animation.playState) &&
            typeof KeyframeEffect === 'function' &&
            animation.effect instanceof KeyframeEffect &&
            animation.effect.getKeyframes().some((frame) => frame.height),
        );
      if (moving) return;
      const visible = (height: number) =>
        visibleSectionBounds({ left: 0, top: view.getBoundingClientRect().top, width: 0, height }, innerHeight).height;
      const from = visible(previous.height);
      const to = visible(height);
      // A zero-distance reveal would still clip a tall page to the viewport height.
      if (Math.abs(from - to) >= 1) animateTo(from, to);
    };
    let resizeFrame = 0;
    const observer = new ResizeObserver(() => {
      if (!resizeFrame)
        resizeFrame = requestAnimationFrame(() => {
          resizeFrame = 0;
          measure();
        });
    });
    if (heading.current) observer.observe(heading.current);
    if (contentPane.current) observer.observe(contentPane.current);
    resizeFrame = requestAnimationFrame(() => {
      resizeFrame = 0;
      measure();
    });
    return () => {
      observer.disconnect();
      cancelAnimationFrame(resizeFrame);
      reveal.current?.animation.cancel();
      reveal.current = null;
      delete view.dataset.cardRevealing;
    };
  }, [mainSection, sizeKey]);
  useLayoutEffect(
    () => () => {
      if (focusFrame.current !== null) cancelAnimationFrame(focusFrame.current);
    },
    [],
  );

  return (
    <RouteHeaderStatusContext.Provider value={status}>
      <RouteHeaderToolbarContext.Provider value={toolbar}>
        <section
          ref={surface}
          className="desktop-view desktop-view-app desktop-route-window desktop-route-page"
          data-window-navigation="page"
          data-route-section={routeSection}
          data-header-internal-scroll={mainSection || undefined}
          style={{ '--orbis-route-reserve': `${reserve}px` } as CSSProperties}
          aria-label={label}
        >
          <div className="desktop-route-surface" aria-hidden="true" />
          <div className="desktop-route-foreground" inert={changingForm}>
            <header ref={heading} part="page.header" className="desktop-page-heading">
              <div className="desktop-page-label">
                <div className="desktop-page-title">
                  <span part="page.header.icon" className="desktop-window-icon" aria-hidden="true">
                    {icon}
                  </span>
                  <h1 part="page.header.label">{label}</h1>
                </div>
                <div part="page.header.detail" className="desktop-page-status" ref={setStatus} />
              </div>
              <div part="page.actions" className="desktop-page-toolbar" ref={setToolbar} />
            </header>
            <div
              ref={contentPane}
              className="desktop-window-content"
              onFocusCapture={(event) => {
                const target = event.target;
                if (!target.matches(':focus-visible')) return;
                if (focusFrame.current !== null) cancelAnimationFrame(focusFrame.current);
                focusFrame.current = requestAnimationFrame(() => {
                  focusFrame.current = null;
                  if (target.isConnected && document.activeElement === target) revealPageFocus(target);
                });
              }}
            >
              {children}
            </div>
          </div>
        </section>
      </RouteHeaderToolbarContext.Provider>
    </RouteHeaderStatusContext.Provider>
  );
}
