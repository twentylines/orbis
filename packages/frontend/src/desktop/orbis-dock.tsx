import { IconApps } from '@tabler/icons-react';
import { useLayoutEffect, useRef } from 'react';
import { Link, useLocation, useNavigation } from 'react-router';
import { useStartupComplete } from '@/components/startup/startup-boundary';
import { useAppContext } from '@/context/app-context';
import { MinimizedApps } from './app-launcher';
import { requestCatalogueReturn } from './catalogue-return';
import { DockBack, DockContent, DockGlass, DockMain, DockScrollReveal, useDockMotion } from './dock';
import { useDockAction } from './dock-action';
import { useDockBackEntry, useDockBackHost } from './dock-back';
import { dockMode, dockStyle } from './dock-scroll-state';
import { useDockSectionMenu } from './dock-sections';
import { useDockInUse } from './dock-tools';
import { desktopNavigation as navigation, dockNavigation } from './navigation';
import { useNavigationPreload, useNavigationWarmup } from './navigation-warmup';
import { OrbisUpdateIcon } from './orbis-update-notice';
import { useDesktopPreferences } from './preferences';
import { useDockCorner } from './use-dock-corner';
import { useDockScroll } from './use-dock-scroll';
import { isRestoredFocus } from './use-tab-focus';

const sectionAt = (pathname: string) => navigation.find(({ path }) => pathname === path || pathname.startsWith(`${path}/`));

/** The menu below the pages, unless a theme brings one. */
export function OrbisDock({ ending }: { ending: boolean }) {
  const { user } = useAppContext();
  const { preferences } = useDesktopPreferences();
  const location = useLocation();
  const routeNavigation = useNavigation();
  const dock = useRef<HTMLElement>(null);
  const tools = useDockInUse();
  const corner = !tools && dockStyle(preferences.appearance) === 'corner';
  const mode = tools ? 'expanded' : corner ? 'corner' : dockMode(preferences.appearance);
  const dockScroll = useDockScroll(dock, location.pathname + location.search, !ending, mode);
  useDockCorner(dock, corner && !dockScroll.collapsed, dockScroll.collapse);
  const preloadNavigation = useNavigationPreload(useStartupComplete() && !ending);
  const warmNavigation = useNavigationWarmup(preloadNavigation);
  const current = sectionAt(location.pathname);
  const pendingPath = routeNavigation.location?.pathname;
  const pendingSection = pendingPath && pendingPath !== location.pathname ? sectionAt(pendingPath) : undefined;
  const dockSection = pendingSection ?? current;
  useDockBackHost(dock, true);
  const dockBack = useDockBackEntry() !== null;
  const action = useDockAction(location.pathname, user.operator === true);
  const updates = action.count;
  const sectionMenu = useDockSectionMenu(dock, corner ? undefined : dockSection?.path, dockScroll.collapsed);
  useDockMotion(
    dock,
    true,
    corner,
    {
      selected: dockNavigation.findIndex((item) => item.path === dockSection?.path),
      collapsed: dockScroll.collapsed,
      scrollTop: dockScroll.canScrollToTop,
      iconOnly: mode === 'auto',
      back: dockBack,
      sections: sectionMenu.sections?.items.length ?? 0,
      open: sectionMenu.open && !tools,
      tools,
      action: action.action !== null && !pendingSection,
      asks: action.asks,
    },
    {
      onHot: (index) => {
        const target = dockNavigation[index];
        if (target) warmNavigation(target.path);
      },
      expand: dockScroll.expand,
      onSections: sectionMenu.setOpen,
    },
  );
  useLayoutEffect(() => {
    const desktop = dock.current?.closest('.desktop');
    return () => desktop?.removeAttribute('data-dock-action');
  }, []);
  const CornerIcon = dockNavigation.find((item) => item.path === dockSection?.path)?.Icon ?? IconApps;
  return (
    <nav
      ref={dock}
      part="taskbar"
      className="desktop-dock"
      aria-label="Main navigation"
      data-dock-mode={mode}
      data-scroll-collapsed={dockScroll.collapsed || undefined}
      data-scroll-top={dockScroll.canScrollToTop || undefined}
      data-back={dockBack || undefined}
      data-tools={tools || undefined}
    >
      <DockGlass />
      <DockMain
        inert={dockScroll.collapsed}
        links={dockNavigation.map(({ path, label, dockLabel, Icon }) => (
          <Link
            key={path}
            to={path}
            draggable={false}
            onClick={(event) => {
              if (
                event.defaultPrevented ||
                event.button !== 0 ||
                event.metaKey ||
                event.ctrlKey ||
                event.shiftKey ||
                event.altKey ||
                current?.path !== path
              )
                return;
              if (sectionMenu.sections?.path === path && location.pathname === path) {
                event.preventDefault();
                sectionMenu.setOpen(!sectionMenu.open, event.detail === 0);
              } else if ((path === '/dashboard' && location.pathname === path) || requestCatalogueReturn(path)) event.preventDefault();
            }}
            prefetch={preloadNavigation && (path === '/apps' || path === '/app-store') ? 'render' : 'intent'}
            onPointerEnter={() => warmNavigation(path)}
            onTouchStart={() => warmNavigation(path)}
            onFocus={(event) => {
              if (!isRestoredFocus(event.nativeEvent)) warmNavigation(path);
            }}
            part="taskbar.item"
            className={`desktop-dock-item ${dockSection?.path === path ? 'is-active' : ''}`}
            aria-label={path === '/updates' && updates ? `${label}, ${updates} available` : label}
            aria-current={current?.path === path ? 'page' : undefined}
            aria-expanded={sectionMenu.sections?.path === path && location.pathname === path ? sectionMenu.open : undefined}
            aria-busy={pendingSection?.path === path || undefined}
          >
            <DockContent
              icon={path === '/updates' ? <OrbisUpdateIcon /> : <Icon size={20} stroke={1.8} aria-hidden="true" />}
              label={dockLabel ?? label}
              count={path === '/updates' ? updates : 0}
            />
          </Link>
        ))}
        action={action}
        sections={sectionMenu.sections}
        open={sectionMenu.open}
        onChoose={() => sectionMenu.setOpen(false)}
      />
      <DockScrollReveal
        {...dockScroll}
        corner={
          corner ? dockSection?.path === '/updates' ? <OrbisUpdateIcon /> : <CornerIcon size={22} stroke={1.8} aria-hidden="true" /> : undefined
        }
      />
      <MinimizedApps />
      <DockBack />
    </nav>
  );
}
