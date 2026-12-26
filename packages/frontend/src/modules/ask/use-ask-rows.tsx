import { useDecided } from '@/modules/themes/active-look';
import {
  IconArchive,
  IconArrowUpRight,
  IconBell,
  IconCalculator,
  IconClock,
  IconCpu,
  IconDatabase,
  IconDeviceSdCard,
  IconDownload,
  IconFileText,
  IconMoon,
  IconNetwork,
  IconPlayerPlay,
  IconPlayerStop,
  IconRefresh,
  IconSettings,
  IconShoppingBag,
  IconSun,
  IconTemperature,
  IconTrash,
  type Icon,
} from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState, type CSSProperties } from 'react';
import { searchAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { AppLogo } from '@/components/app-logo/app-logo';
import { useAppContext } from '@/context/app-context';
import { useContainerTelemetry } from '@/desktop/containers';
import { useOpenedApps } from '@/desktop/app-launcher';
import { useDesktopPreferences } from '@/desktop/preferences';
import { useSearchCalculation } from '@/desktop/search-calculator-result';
import { searchPalettePresets } from '@/desktop/search-intent';
import { searchSettingChoices } from '@/desktop/search-setting-choices';
import { presetName } from '@runtipi/common/schemas/colour-presets';
import { useColourPresets } from '@/desktop/use-colour-presets';
import { presetWallpaperColours } from '@/desktop/wallpaper-presets';
import { storeLabel } from '@/modules/app/components/app-source/app-source';
import { catalogueOffers } from '@/modules/app/helpers/catalogue-compatibility';
import { settingsReviewPath, settingsSections } from '@/modules/settings/helpers/settings-catalogue';
import { useSettingToggles } from '@/modules/settings/hooks/use-setting-toggles';
import type { AskAct, AskRow, KnownApp } from './ask-row';
import { understand, type Meaning, type ValueName, type Verb } from './understand';
import { useAskReadings } from './use-ask-readings';
import { useAskWorld } from './use-ask-world';

const tile = (Glyph: Icon) => <Glyph size={20} aria-hidden="true" />;
const verbs: Record<Verb, { label: (name: string) => string; detail: string; Icon: Icon }> = {
  restart: { label: (name) => `Restart ${name}`, detail: 'Briefly unavailable. Its data stays.', Icon: IconRefresh },
  stop: { label: (name) => `Stop ${name}`, detail: 'Its data stays', Icon: IconPlayerStop },
  start: { label: (name) => `Start ${name}`, detail: 'It is stopped now', Icon: IconPlayerPlay },
  update: { label: (name) => `Update ${name}`, detail: 'With a backup first', Icon: IconDownload },
  backup: { label: (name) => `Back up ${name}`, detail: 'Saves its data now', Icon: IconArchive },
  logs: { label: (name) => `Logs of ${name}`, detail: 'Opens the live log', Icon: IconFileText },
  tab: { label: (name) => `Open ${name} in a new tab`, detail: 'Outside of Orbis', Icon: IconArrowUpRight },
  manage: { label: (name) => `Manage ${name}`, detail: 'Settings, backups and details', Icon: IconSettings },
  uninstall: { label: (name) => `Uninstall ${name}`, detail: 'Asks you first', Icon: IconTrash },
};
/** The first four that are possible stand below the best result. */
const chips: { verb: Verb; label: string; Icon: Icon }[] = [
  { verb: 'restart', label: 'Restart', Icon: IconRefresh },
  { verb: 'start', label: 'Start', Icon: IconPlayerPlay },
  { verb: 'logs', label: 'Logs', Icon: IconFileText },
  { verb: 'manage', label: 'Manage', Icon: IconSettings },
  { verb: 'update', label: 'Update', Icon: IconDownload },
  { verb: 'backup', label: 'Back up', Icon: IconArchive },
  { verb: 'tab', label: 'New tab', Icon: IconArrowUpRight },
];
const monitor: Record<Exclude<ValueName, 'updates'>, { path: string; Icon: Icon }> = {
  disk: { path: '/monitor?section=devices#host-storage-title', Icon: IconDeviceSdCard },
  memory: { path: '/monitor?section=performance&metric=memory#telemetry-memory-title', Icon: IconDatabase },
  processor: { path: '/monitor?section=performance&metric=cpu#telemetry-cpu-title', Icon: IconCpu },
  temperature: { path: '/monitor?section=sensors#host-temperatures-title', Icon: IconTemperature },
  address: { path: '/settings?tab=general', Icon: IconNetwork },
  uptime: { path: '/monitor', Icon: IconClock },
};
const words = (status: string) => {
  const plain = status.replaceAll('_', ' ');
  return plain.charAt(0).toUpperCase() + plain.slice(1);
};
const listed = (names: readonly string[]) =>
  names.length > 3
    ? `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`
    : names.length > 1
      ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
      : (names[0] ?? '');

/** How the parts of an app say it is, when they were asked. */
function useHealth(wanted: boolean) {
  const { data } = useContainerTelemetry('health', wanted);
  return (urn: string) => {
    const parts = data?.available ? data.containers.filter(({ appUrn, finished }) => appUrn === urn && !finished) : [];
    if (parts.some(({ health }) => health === 'unhealthy')) return 'Its health check fails. ';
    if (parts.some(({ health }) => health === 'starting')) return 'It is still getting ready. ';
    return parts.some(({ health }) => health === 'healthy') ? 'Healthy. ' : '';
  };
}

const openApp = (app: KnownApp): AskAct =>
  app.server ? { kind: 'server', id: app.server } : app.request ? { kind: 'launch', request: app.request } : { kind: 'go', path: app.path };

/** Where a server without apps begins. */
const starters = ['/app-store', '/monitor', '/settings'];

export type AskScope = 'all' | 'apps';

/** The rows for what was typed, best first. Whether an AI is asked is decided by `asks` and never in here. */
export function useAskRows(text: string, scope: AskScope, open: boolean, chat = false) {
  const { user, userSettings } = useAppContext();
  const { preferences, resolvedMode, update } = useDesktopPreferences();
  const colourPresets = useColourPresets();
  const { world, known, settings, sections, pending, failed } = useAskWorld(open, chat);
  const opened = useOpenedApps();
  const query = text.trim();
  const said = understand(query, scope === 'apps' ? { ...world, places: [], values: [] } : world);
  const values = said.found.flatMap((one) => (one.kind === 'value' ? [one.value] : []));
  const readings = useAskReadings(values, open);
  const chosen = said.found.flatMap((one) => (one.kind === 'place' && one.place.kind === 'setting' ? [one.place.key] : []));
  const toggles = useSettingToggles(chosen, open && chosen.length > 0);
  const healthOf = useHealth(open && said.found.some((one) => one.kind === 'app' && one.state));
  const sum = useSearchCalculation(query, userSettings.timeZone, user.locale, open && scope === 'all');
  const decided = useDecided();
  const presets = !decided.has('palette') && scope === 'all' && query ? searchPalettePresets(query, preferences.colours.presets) : [];

  const wish = said.found.find((one) => one.kind === 'store');
  const browse = !sum && query.length > 1 && (wish !== undefined || said.found.every((one) => one.kind === 'app' && !one.state));
  const search = browse ? (wish?.query ?? query) : '';
  const [settled, setSettled] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setSettled(search), 220);
    return () => window.clearTimeout(timer);
  }, [search]);
  const store = useQuery({
    ...searchAppsOptions({ query: { search: settled, pageSize: 12 } }),
    enabled: open && settled.length > 1 && settled === search,
    staleTime: 30_000,
    retry: false,
  });

  const appRow = (app: KnownApp, asked: boolean): AskRow => {
    const running = app.status === 'running';
    const state = app.status ? words(app.status) : '';
    const outcome = app.reason ?? (app.request ? 'Enter opens it.' : 'Enter shows its page.');
    return {
      id: app.key,
      label: asked && state ? `${app.name} is ${state.toLowerCase()}` : app.name,
      detail:
        asked && state
          ? `${app.key.includes('/') ? `${app.detail}. ` : running ? healthOf(app.urn) : ''}${outcome}`
          : (app.reason ?? [state, app.detail].filter(Boolean).join('. ')),
      short: asked ? undefined : (app.reason ?? (app.status ? state : app.detail)),
      place: app.place,
      icon: app.icon,
      act: openApp(app),
    };
  };
  const verbRow = (app: KnownApp, verb: Verb): AskRow => {
    const { label, detail, Icon: Glyph } = verbs[verb];
    const versions = app.versions?.from && app.versions.to ? `${app.versions.from} to ${app.versions.to}, with a backup first` : detail;
    const act: AskAct =
      verb === 'logs'
        ? { kind: 'go', path: `${app.path}?tab=logs` }
        : verb === 'manage'
          ? { kind: 'go', path: app.path }
          : verb === 'tab' && app.request
            ? { kind: 'launch', request: app.request, tab: true }
            : { kind: 'do', verb, app };
    return {
      id: `${verb}:${app.key}`,
      label: label(app.name),
      detail: verb === 'update' ? versions : detail,
      place: app.place,
      icon: tile(Glyph),
      act,
    };
  };
  const actionsOf = (app: KnownApp): AskRow[] => {
    const can = world.apps.find(({ key }) => key === app.key)?.verbs ?? [];
    return chips
      .filter(({ verb }) => can.includes(verb))
      .slice(0, 4)
      .map(({ verb, label, Icon: Glyph }) => ({ ...verbRow(app, verb), short: label, icon: <Glyph size={17} aria-hidden="true" /> }));
  };
  const outdated = [...known.values()].filter(({ versions }) => versions);
  const updates = (): AskRow => ({
    id: 'updates',
    label: outdated.length ? `${outdated.length === 1 ? '1 app' : `${outdated.length} apps`} can be updated` : 'Every app is up to date',
    detail: outdated.length
      ? `${listed(outdated.map(({ name }) => name))}. Enter updates ${outdated.length === 1 ? 'it' : 'all'}.`
      : 'Enter opens Updates.',
    icon: tile(IconDownload),
    act: outdated.length ? { kind: 'update-all', apps: outdated } : { kind: 'go', path: '/updates' },
  });
  const valueRow = (value: ValueName): AskRow => {
    if (value === 'updates')
      return pending
        ? { id: 'updates', label: 'Updates', detail: 'Reading…', icon: tile(IconDownload), act: { kind: 'go', path: '/updates' } }
        : updates();
    const { Icon: Glyph, path } = monitor[value];
    const { copy, ...reading } = readings[value] ?? { label: '', detail: '' };
    return { id: `value:${value}`, ...reading, icon: tile(Glyph), act: copy ? { kind: 'copy', text: copy } : { kind: 'go', path } };
  };
  const settingRows = (id: string, first: boolean): AskRow[] => {
    const entry = settings.get(id);
    if (!entry) return [];
    const path = settingsReviewPath(entry);
    const section = settingsSections.find((one) => one.id === entry.section)?.label ?? 'Settings';
    if (id === 'dark-mode' || id === 'light-mode') {
      const mode = id === 'dark-mode' ? 'dark' : 'light';
      const on = resolvedMode === mode;
      return [
        {
          id: `setting:${id}`,
          label: on ? entry.label : `Switch to ${mode} mode`,
          detail: on ? 'On now' : section,
          icon: tile(mode === 'dark' ? IconMoon : IconSun),
          control: on ? { kind: 'choice', on } : undefined,
          act: on ? { kind: 'go', path } : { kind: 'set', set: () => update({ mode }) },
        },
      ];
    }
    const toggle = toggles[id];
    const page: AskRow = {
      id: `setting:${id}`,
      label: entry.review ? (entry.review.label === 'Reset' ? entry.label : entry.review.label) : entry.label,
      detail: `Settings, ${section}`,
      icon: tile(IconSettings),
      act: { kind: 'go', path },
    };
    if (toggle)
      return [
        {
          ...page,
          detail: toggle.error ?? page.detail,
          control: { kind: 'switch', on: toggle.checked, busy: toggle.pending },
          act: toggle.disabled
            ? page.act
            : { kind: 'set', set: toggle.error && toggle.retry ? toggle.retry : () => toggle.setChecked(!toggle.checked) },
        },
        ...(first ? [{ ...page, id: `page:${id}`, label: `${entry.label} in Settings`, detail: section }] : []),
      ];
    const choices = first ? searchSettingChoices(id, preferences) : [];
    return [
      page,
      ...choices.map(
        ({ value, label, selected, patch }): AskRow => ({
          id: `choice:${id}:${value}`,
          label,
          detail: entry.label,
          icon: tile(IconSettings),
          control: { kind: 'choice', on: selected },
          act: { kind: 'set', set: () => update(patch) },
        }),
      ),
    ];
  };
  let settingsSeen = 0;
  const rowsOf = (meaning: Meaning): AskRow[] => {
    if (meaning.kind === 'value') return [valueRow(meaning.value)];
    if (meaning.kind === 'update-all') return [updates()];
    if (meaning.kind === 'store') return [];
    if (meaning.kind === 'place') {
      const { key, label, kind } = meaning.place;
      if (kind === 'setting') return settingRows(key, settingsSeen++ === 0);
      const Glyph = sections.get(key)?.Icon ?? IconSettings;
      return [
        {
          id: key,
          label,
          detail: key.startsWith('/monitor?') ? 'Monitor' : key.startsWith('/settings?') ? 'Settings' : 'Page',
          icon: tile(Glyph),
          act: { kind: 'go', path: key },
        },
      ];
    }
    const app = known.get(meaning.app.key);
    if (!app) return [];
    if (meaning.kind === 'app')
      return app.key.startsWith('link:')
        ? [{ ...appRow(app, false), act: { kind: 'link', url: app.path } }]
        : [{ ...appRow(app, meaning.state), actions: actionsOf(app) }];
    return [verbRow(app, meaning.verb)];
  };

  const rows: AskRow[] = [];
  if (sum)
    rows.push({
      id: 'sum',
      label: sum.label ?? sum.error ?? 'Reading exchange rates…',
      detail: [
        sum.detail,
        sum.inferred,
        sum.asOf && `ECB reference rates of ${sum.asOf}${sum.stale ? ', not current' : ''}. An estimate`,
        sum.approximation,
      ]
        .filter(Boolean)
        .join('. ')
        .concat(sum.copyValue ? '. Enter copies it.' : ''),
      icon: tile(IconCalculator),
      act: sum.copyValue ? { kind: 'copy', text: sum.copyValue } : { kind: 'set', set: () => undefined },
    });
  if (sum?.sourceUrl)
    rows.push({
      id: 'sum:source',
      label: 'Exchange rates',
      detail: 'European Central Bank',
      icon: tile(IconArrowUpRight),
      act: { kind: 'link', url: sum.sourceUrl },
    });
  if (!sum) for (const meaning of said.found) rows.push(...rowsOf(meaning));
  if (!sum)
    for (const preset of presets)
      rows.push({
        id: `preset:${typeof preset === 'string' ? preset : `own:${preset.id}`}`,
        label: presetName(preset),
        detail: 'Colours of Orbis',
        icon: (
          <span
            className="ask-swatch"
            style={{ '--ask-swatch': typeof preset === 'string' ? presetWallpaperColours[preset].themeColour : preset.light.accent } as CSSProperties}
          />
        ),
        control: {
          kind: 'choice',
          on: colourPresets.isShown(preset),
        },
        act: {
          kind: 'set',
          set: () => colourPresets.choose(preset),
        },
      });
  const offered = browse && settled === search ? (store.data?.data ?? []).filter((one) => catalogueOffers(one) && !known.has(one.urn)) : [];
  for (const info of offered.slice(0, wish ? 6 : 3)) {
    const [id = '', from = ''] = info.urn.split(':');
    rows.push({
      id: `store:${info.urn}`,
      label: info.name,
      detail: `${info.store ? storeLabel(info.store) : 'Store'}. ${info.short_desc}`,
      icon: <AppLogo urn={info.urn} size={32} alt="" />,
      act: { kind: 'go', path: `/app-store/${encodeURIComponent(from)}/${encodeURIComponent(id)}` },
    });
  }
  const searching = browse && (settled !== search || store.isPending);
  if (wish && !offered.length && (searching || store.isError))
    rows.push({
      id: 'store',
      label: searching ? 'Searching the Store…' : 'The Store could not be searched',
      detail: `“${wish.query}”`,
      icon: tile(IconShoppingBag),
      act: { kind: 'store', query: wish.query },
    });
  if (failed && query)
    rows.push({
      id: 'failed',
      label: 'Installed apps could not be loaded',
      detail: 'Enter tries again.',
      icon: tile(IconBell),
      act: { kind: 'set', set: failed },
    });
  if (!query) {
    const recent = [...known.values()].filter(({ server }) => !server).sort((a, b) => (opened[b.key] ?? 0) - (opened[a.key] ?? 0));
    for (const app of recent.slice(0, scope === 'apps' ? 50 : 3)) rows.push(appRow(app, false));
    if (!recent.length && !pending && scope === 'all')
      for (const place of world.places) if (starters.includes(place.key)) rows.push(...rowsOf({ kind: 'place', place }));
  }

  const seen = new Set<string>();
  return {
    rows: rows.filter(({ id }) => !seen.has(id) && seen.add(id)),
    asks: !sum && (said.asks || !rows.length),
    pending: pending || searching,
    nameOf: (app: string) => known.get(app)?.name,
    /** Changes whenever what nameOf and launchOf answer may change. */
    names: [...known.values()].map(({ key, name, status, request }) => `${key} ${name} ${status} ${JSON.stringify(request ?? null)}`).join('\n'),
    appPath: (app: string) => known.get(app)?.path,
    launchOf: (app: string) => known.get(app)?.request,
  };
}
