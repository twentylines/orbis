import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { isComposingInput } from '@/lib/keyboard-input';
import { AnimatePresence, motion } from 'framer-motion';
import {
  IconBrush,
  IconBuildingStore,
  IconChevronLeft,
  IconFileText,
  IconInfoCircle,
  IconWorld,
  IconNetwork,
  IconPlug,
  IconRefresh,
  IconSearch,
  IconSettings,
  IconShieldLock,
  IconX,
} from '@tabler/icons-react';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { DialogVisibilityContext } from '@/components/ui/Dialog/Dialog';
import { WindowVisibilityContext } from '@/desktop/window-visibility';
import { usePageFrame } from '@/desktop/page-frame';
import { usePageArrangement, type PageModule } from '@/desktop/page-modules';
import { useDockBack } from '@/desktop/dock-back';
import { useDockSections } from '@/desktop/dock-sections';
import { RouteHeaderToolbar } from '@/desktop/route-header-toolbar';
import { SecureConnectionIndicator } from '@/components/secure-connection-indicator';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { IconMemoryLane } from '@/modules/memory-lane/memory-lane-icon';
import {
  searchSettings,
  settingsSections,
  retainSettingsSections,
  type SettingEntry,
  type SettingsAccess,
  type SettingsSection,
} from '../helpers/settings-catalogue';
import { useSpringCards } from '../helpers/spring-cards';
import './settings-page.css';
import { SettingsSaveActions, SettingsSaveProblem, SettingsSaveStatus } from './settings-save';
import { useSettingsPush } from './settings-push';

const sectionIcons: Record<SettingsSection, typeof IconSettings> = {
  general: IconSettings,
  customise: IconBrush,
  store: IconBuildingStore,
  updates: IconRefresh,
  backups: IconMemoryLane,
  'time-machine': IconMemoryLane,
  security: IconShieldLock,
  https: IconWorld,
  cluster: IconNetwork,
  integrations: IconPlug,
  logs: IconFileText,
  about: IconInfoCircle,
};

export function SettingsPanel({
  active,
  children,
  id,
  label,
  entering = false,
  still = false,
}: {
  entering?: boolean;
  still?: boolean;
  active: boolean;
  children: ReactNode;
  id: string;
  label: string;
}) {
  const parentVisible = useContext(WindowVisibilityContext);
  const reduced = useReducedMotion() || still;
  const panel = useRef<HTMLElement>(null);
  useSpringCards(panel);
  return (
    <WindowVisibilityContext.Provider value={parentVisible && active}>
      <DialogVisibilityContext.Provider value={parentVisible && active}>
        <motion.section
          ref={panel}
          id={id}
          hidden={!active}
          aria-label={label}
          className="settings-category-panel"
          tabIndex={-1}
          data-page-focus-align="managed"
          style={{ outline: 'none' }}
          initial={!entering || reduced ? false : { opacity: 0, x: 12 }}
          animate={{ opacity: active ? 1 : 0, x: active || reduced ? 0 : 12 }}
          transition={{ duration: reduced ? 0 : 0.22, ease: [0.22, 0.68, 0.2, 1] }}
        >
          {children}
        </motion.section>
      </DialogVisibilityContext.Provider>
    </WindowVisibilityContext.Provider>
  );
}

export function SettingsSearch({ access, onSetting }: { access: SettingsAccess; onSetting: (entry: SettingEntry) => void }) {
  const id = useId();
  const reduced = useReducedMotion();
  const [query, setQuery] = useState('');
  const [pointerFocus, setPointerFocus] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const resultsRoot = useRef<HTMLUListElement>(null);
  const results = searchSettings(query, access);
  const choose = (entry: SettingEntry) => {
    setQuery('');
    onSetting(entry);
  };

  return (
    <search
      className="settings-search settings-header-search"
      onPointerDownCapture={() => setPointerFocus(true)}
      onMouseDown={(event) => {
        // Safari does not focus a pressed button, so the field would lose focus and take the results away before the click.
        if (event.target instanceof Element && event.target.closest('button')) event.preventDefault();
      }}
      onKeyDownCapture={(event) => {
        if (['Tab', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) setPointerFocus(false);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setQuery('');
          setPointerFocus(false);
        }
      }}
    >
      <label part="field" data-pointer-focus={pointerFocus} className="settings-search-field" htmlFor={`${id}-search`}>
        <IconSearch size={20} aria-hidden="true" />
        <input
          ref={search}
          id={`${id}-search`}
          type="search"
          data-focus-surface="parent"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Find a setting"
          aria-label="Find a setting"
          autoComplete="off"
          aria-controls={query.trim() ? `${id}-results` : undefined}
          onKeyDown={(event) => {
            if (isComposingInput(event.nativeEvent)) return;
            if (event.key === 'Escape' && query) {
              event.preventDefault();
              event.stopPropagation();
              setQuery('');
              return;
            }
            if (event.key === 'Enter' && results[0]) {
              event.preventDefault();
              choose(results[0]);
            }
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              resultsRoot.current?.querySelector('button')?.focus();
            }
          }}
        />
        {query ? (
          <button
            part="button"
            type="button"
            aria-label="Clear settings search"
            onClick={() => {
              setQuery('');
              search.current?.focus();
            }}
          >
            <IconX size={18} aria-hidden="true" />
          </button>
        ) : null}
      </label>
      <AnimatePresence initial={false}>
        {query.trim() ? (
          <motion.ul
            key="settings-search-results"
            initial={reduced ? false : { opacity: 0, y: 3 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: reduced ? 0 : 3 }}
            transition={{ duration: reduced ? 0 : 0.18, ease: [0.22, 0.68, 0.2, 1] }}
            ref={resultsRoot}
            id={`${id}-results`}
            className="settings-search-results"
            aria-label="Matching settings"
          >
            {results.map((entry) => (
              <li key={entry.id}>
                <button
                  part="list.item"
                  type="button"
                  onClick={() => choose(entry)}
                  onKeyDown={(event) => {
                    if (event.key === 'Escape') {
                      event.preventDefault();
                      event.stopPropagation();
                      setQuery('');
                      search.current?.focus();
                    }
                    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
                      event.preventDefault();
                      const buttons = [...(resultsRoot.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])];
                      const index = buttons.indexOf(event.currentTarget);
                      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1);
                      if (next < 0) search.current?.focus();
                      else buttons[Math.min(next, buttons.length - 1)]?.focus();
                    }
                  }}
                >
                  <span>
                    <strong part="list.item.label">{entry.label}</strong>
                    <small part="list.item.detail">{settingsSections.find((item) => item.id === entry.section)?.label}</small>
                  </span>
                </button>
              </li>
            ))}
            {results.length ? null : <li className="settings-search-empty">No matching settings.</li>}
          </motion.ul>
        ) : null}
      </AnimatePresence>
    </search>
  );
}

export function settingsModules(access: SettingsAccess, panels: Record<SettingsSection, ReactNode>): PageModule<SettingsSection>[] {
  return settingsSections.map(({ id, label, detail }) => ({
    id,
    label,
    description: detail,
    Icon: sectionIcons[id],
    available: (id !== 'https' || access.http === true || access.operator) && (id !== 'backups' || access.operator) && id !== 'time-machine',
    render: () => panels[id],
  }));
}

const compactWidth = 43;

// Narrow windows show the categories as their own page of cards.
function useCompactSettings(root: RefObject<HTMLDivElement | null>) {
  const [compact, setCompact] = useState(false);
  useLayoutEffect(() => {
    const element = root.current;
    if (!element || typeof ResizeObserver !== 'function') return;
    const measure = () => {
      const width = element.clientWidth;
      if (width) setCompact(width <= compactWidth * Number.parseFloat(getComputedStyle(document.documentElement).fontSize));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [root]);
  return compact;
}

export function SettingsWorkspace({
  current,
  access,
  browsing = false,
  targeted = false,
  whole = false,
  onBrowse,
  onSection,
  onSetting,
  panels,
}: {
  current: SettingsSection;
  access: SettingsAccess;
  browsing?: boolean;
  targeted?: boolean;
  /** Shows the category as Orbis draws it. */
  whole?: boolean;
  onBrowse?: () => void;
  onSection: (section: SettingsSection) => void;
  onSetting: (entry: SettingEntry) => void;
  panels: Record<SettingsSection, ReactNode>;
}) {
  const root = useRef<HTMLDivElement>(null);
  const frame = usePageFrame();
  const single = frame?.only !== undefined;
  const separate = frame?.categories === 'windows' && !single;
  const arrangement = usePageArrangement('settings');
  const narrow = useCompactSettings(root);
  const compact = narrow || single || separate || arrangement !== null;
  const index = compact && !single && (browsing || arrangement?.shows(current) === true);
  // The page sliding away keeps its category instead of falling back to the first.
  const shown = useRef(current);
  if (!index) shown.current = current;
  const active = shown.current;
  useSettingsPush(root, compact ? (index ? 'index' : active) : null, targeted);
  const alone = compact && !index ? active : null;
  const ownDrawing = usePageArrangement(`settings.${alone ?? ''}`);
  const drawn = alone !== null && !whole ? ownDrawing : null;
  const [visited, setVisited] = useState<ReadonlySet<SettingsSection>>(() => new Set([active]));
  useEffect(() => {
    setVisited((previous) => retainSettingsSections(previous, active));
  }, [active]);
  const docked = useDockBack(compact && !index && !single && onBrowse ? 'All settings' : null, () => onBrowse?.());
  const ActiveIcon = sectionIcons[active];
  const Index = arrangement ? 'div' : 'nav';
  const modules = settingsModules(access, panels);
  const sections = modules.filter(({ available }) => available);
  useDockSections(
    index
      ? null
      : {
          path: '/settings',
          label: 'Settings',
          items: sections.map(({ id, label, disabled }) => ({ id, label, disabled })),
          current: active,
          choose: (id) => {
            const chosen = sections.find((entry) => entry.id === id);
            if (chosen) onSection(chosen.id);
          },
        },
  );
  return (
    <div ref={root} className="settings-workspace" data-compact={compact || undefined}>
      <RouteHeaderToolbar>
        {compact && !index && !single ? (
          <div className={`settings-mobile-heading${docked ? ' desktop-page-title' : ''}`}>
            {docked ? (
              <span className="desktop-window-icon" aria-hidden="true">
                <ActiveIcon size={19} stroke={1.8} />
              </span>
            ) : (
              <button part="button" type="button" aria-label="All settings" onClick={onBrowse}>
                <IconChevronLeft size={22} aria-hidden="true" />
              </button>
            )}
            <h2>{settingsSections.find((entry) => entry.id === active)?.label}</h2>
          </div>
        ) : null}
        {drawn ? null : <SettingsSaveActions />}
        {compact ? null : <SettingsSearch access={access} onSetting={onSetting} />}
        <SecureConnectionIndicator compact />
      </RouteHeaderToolbar>
      <SettingsSaveStatus />
      <div className="settings-layout">
        {compact ? null : (
          <nav className="settings-sidebar" aria-label="Settings categories">
            <SelectionGroup className="settings-category-list">
              {sections.map(({ id, label, disabled, Icon = IconSettings }) => (
                <button part="category" key={id} type="button" disabled={disabled} aria-pressed={active === id} onClick={() => onSection(id)}>
                  <Icon part="category.icon" size={20} stroke={1.75} aria-hidden="true" />
                  <strong part="category.label">{label}</strong>
                </button>
              ))}
            </SelectionGroup>
          </nav>
        )}
        {compact ? (
          <Index className="settings-index" {...(arrangement ? { 'data-arranged': true } : { 'aria-label': 'Settings categories' })} hidden={!index}>
            <SettingsSearch access={access} onSetting={onSetting} />
            {arrangement ? (
              // Inside a window it stands above everything else, so it is only there while it is meant.
              index || !frame?.place ? (
                <arrangement.View
                  modules={modules}
                  current={index && !browsing ? current : null}
                  open={(id) => onSection(id as SettingsSection)}
                  above={<SettingsSaveProblem />}
                />
              ) : null
            ) : (
              sections.map(({ id, label, description, disabled, Icon = IconSettings }) => (
                <button
                  part="category"
                  key={id}
                  type="button"
                  className="settings-index-card"
                  data-settings-section={id}
                  disabled={disabled}
                  onClick={() => onSection(id)}
                >
                  <span part="category.icon" className="settings-index-icon">
                    <Icon size={20} stroke={1.75} aria-hidden="true" />
                  </span>
                  <span>
                    <strong part="category.label">{label}</strong>
                    <small part="category.detail">{description}</small>
                  </span>
                </button>
              ))
            )}
          </Index>
        ) : null}
        {drawn ? (
          <drawn.View
            key={active}
            modules={modules}
            current={null}
            about={active}
            open={(id) => onSection(id as SettingsSection)}
            above={<SettingsSaveProblem />}
          />
        ) : null}
        <div className="settings-content" hidden={index || drawn !== null}>
          {modules
            .filter(({ id }) => !(drawn && id === active) && !(index && separate) && !arrangement?.shows(id) && (visited.has(id) || id === active))
            .map((entry) => (
              <SettingsPanel
                entering={!visited.has(entry.id)}
                still={compact}
                key={entry.id}
                id={`settings-panel-${entry.id}`}
                label={entry.label}
                active={active === entry.id}
              >
                {entry.render()}
              </SettingsPanel>
            ))}
        </div>
      </div>
    </div>
  );
}
