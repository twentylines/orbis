import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import { maximumPlacements, placeSizes, type WidgetEntry } from '@runtipi/common/schemas/widgets';
import { IconArrowBackUp, IconDots, IconPlus } from '@tabler/icons-react';
import { type ReactNode, type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal, flushSync } from 'react-dom';
import { AppLogo } from '@/components/app-logo/app-logo';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { Switch } from '@/components/ui/Switch/Switch';
import { DockTools, useDockInUse } from '@/desktop/dock-tools';
import { defaultDesktopPreferences, useDesktopPreferences, type WidgetId, widgetIds } from '@/desktop/preferences';
import { maximumHomePins } from '@/desktop/workspace-apps';
import { type HomeView, type SmallCard, toolbarActionIds } from '@/desktop/workspace-layout';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { homeCards, homeItem, isHomeCard, newPlacement } from '@/modules/widgets/home-cards';
import { useWidgetChoices, useWidgetList } from '@/modules/widgets/widget-data';
import { starter } from '@/modules/widgets/widget-files';
import { WidgetLibrary } from '@/modules/widgets/widget-library';
import { sizeNames } from '@/modules/widgets/widget-preview';
import { Widget } from '@/modules/widgets/widget-view';
import { cardSizes, type HomeDraft, savedHome, shapeIn, spanOf } from '../home-content';
import { freeSpot, settle, type Tile } from '../home-layout';
import { contentOf, watchTiles } from '../home-room';
import { createFrames } from './frames';
import { type AppChoice, type DrawerHandle, type DrawerPlace, HomeDrawer, type Piece } from './home-drawer';
import { createHomeGestures, entryOf, glideApps, type HomeGestures, type HomeModel, type Offer, type Target, without } from './home-gestures';
import { changedMeanwhile, type HalfSavedHome, keepDraft, type SavedHome, textOf, useHomeSave, wasRefused } from './home-save';
import { createHomeStage, type HomeStage } from './home-stage';
import { useHomeKeys } from './home-keys';
import { type Choice, TileBar, type TileTools } from './tile-bar';
import './home-editor.css';

export type HomeEditorProps = {
  grid: RefObject<HTMLElement | null>;
  /** What opened the editor. */
  opener: RefObject<HTMLElement | null>;
  view: HomeView;
  columns: number;
  userId: number;
  /** False while Home settles after the last change. */
  active: boolean;
  /** Home as it was, to go back to. */
  start: HomeDraft;
  saved: SavedHome;
  draft: HomeDraft;
  begin: 'drawer' | 'apps' | undefined;
  cards: Record<WidgetId, ReactNode>;
  placed: { key: string; name: string; sizes: readonly WidgetSize[] }[];
  apps: { choices: AppChoice[]; missing: string[]; ready: boolean; failed: boolean };
  /** Why the widgets of this account cannot be changed now. */
  problem: string | undefined;
  onDraft: (draft: HomeDraft) => void;
  onEnd: () => void;
  onGone: () => void;
};

const cardWords: Record<WidgetId, string> = {
  applications: 'apps pinned',
  activity: 'cpu memory storage gpu network processor',
  storage: 'tasks activity history',
  attention: 'problems updates',
};
const small = ['clock', 'disks', 'available-updates', 'apps-running'];
const shelf = ['ai-usage', 'clock', 'disks', 'system-load', 'available-updates', 'apps-running', 'recent-tasks'];
const placeOf = (id: string) => (shelf.indexOf(id) + shelf.length + 1) % (shelf.length + 1);
const moveHelp =
  'Press Enter for size, settings and remove. Press Space to pick up, arrows to move, Enter to drop, or Escape to put it back. Plus and minus change the size.';
const markOf = ({ workspace, widgets, tiles, toolbar }: HomeDraft) =>
  textOf([workspace, widgets, [...tiles].sort((a, b) => a.y - b.y || a.x - b.x).map(({ id, x, w }) => [id, x, w]), toolbar]);

export function HomeEditor(props: HomeEditorProps) {
  const { grid, view, columns, userId, active, start, saved, draft, begin, cards, apps, problem, onEnd, onGone } = props;
  const latest = useRef(props);
  latest.current = props;
  const [frames] = useState(createFrames);
  const stage = useRef<HomeStage>(undefined);
  const gestures = useRef<HomeGestures>(undefined);
  const drawer = useRef<DrawerHandle>(null);
  const add = useRef<HTMLButtonElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const now = useRef(draft);
  const base = useRef(saved);
  const half = useRef<HalfSavedHome>({});
  /** While Home is saved, nothing may change that the save would not know about. */
  const locked = useRef(false);
  const [past, setPast] = useState<HomeDraft[]>(draft === start ? [] : [start]);
  const [open, setOpen] = useState(begin === 'drawer');
  const [chosen, setChosen] = useState<{ target: Target; focus: boolean } | null>(
    begin === 'apps' ? { target: { id: 'applications', adds: true }, focus: false } : null,
  );
  /** Every app that is added moves the place the list opened at, but the list must stay below the hand. */
  const listAt = useRef<{ target: Target; box: DOMRect }>(undefined);
  const [words, setWords] = useState('Editing Home.');
  const [asking, setAsking] = useState(false);
  const [saving, setSaving] = useState(false);
  /** Most saves are done before anybody could see that the buttons wait. */
  const [waiting, setWaiting] = useState(false);
  const [failure, setFailure] = useState<string>();
  const [newer, setNewer] = useState<SavedHome>();
  const [replacing, setReplacing] = useState(false);
  const [library, setLibrary] = useState<{ key: number; open: boolean; make?: true; review?: string }>({ key: 0, open: false });
  const [place, setPlace] = useState<DrawerPlace>({ sheet: view === 'phone', fit: 1, unit: 180, gap: 18, pad: 18, columns: 2 });
  const { preferences, update } = useDesktopPreferences();
  const save = useHomeSave();
  const list = useWidgetList();
  const changed = markOf(now.current) !== markOf(start);
  const state = useRef({ open, chosen, asking, changed });
  state.current = { open, chosen, asking, changed };

  const [focusAfter] = useState(() => ({
    get current() {
      return (latest.current.active ? cancel : latest.current.opener).current;
    },
  }));

  const page = grid.current?.closest<HTMLElement>('.page-window') ?? null;
  const layer = page ?? grid.current?.closest<HTMLElement>('.desktop') ?? document.body;
  const bounds = useCallback(() => {
    const frame = stage.current?.scroller.closest('.page-window') ? stage.current.scroller.getBoundingClientRect() : undefined;
    if (frame)
      return {
        left: frame.left,
        right: frame.right,
        top: frame.top,
        bottom: frame.bottom - (document.querySelector('.home-edit-bar')?.clientHeight ?? 0),
      };
    const bar = document.querySelector('.desktop-system-bar')?.getBoundingClientRect();
    const dock = document.querySelector('.desktop-dock')?.getBoundingClientRect();
    return { left: 0, right: document.documentElement.clientWidth, top: Math.max(0, bar?.bottom ?? 0), bottom: dock?.top ?? window.innerHeight };
  }, []);

  const nameOf = useCallback(({ id, app }: Target) => {
    const { apps, placed } = latest.current;
    if (app) return apps.choices.find(({ urn }) => urn === app)?.name ?? app.split(':')[0] ?? app;
    return isHomeCard(id) ? homeCards[id].label : (placed.find((widget) => homeItem(widget) === id)?.name ?? 'Widget');
  }, []);
  const sizesOf = useCallback(
    (id: string): readonly WidgetSize[] => {
      if (isHomeCard(id)) return id === 'applications' && columns === 2 ? ['large'] : cardSizes[id];
      const sizes = latest.current.placed.find((widget) => homeItem(widget) === id)?.sizes ?? [];
      return placeSizes.home.filter((size) => sizes.includes(size));
    },
    [columns],
  );
  const shapeNow = (id: string) => shapeIn(now.current, columns)(id);

  /** What a tile says about itself while it can be moved. */
  const dress = useCallback(() => {
    for (const { id, element, corner } of stage.current?.figures.values() ?? []) {
      const { active } = latest.current;
      const sizes = sizesOf(id);
      const content = contentOf(element);
      if (content) content.inert = active;
      element.toggleAttribute('data-sizes', active && sizes.length > 1);
      corner.hidden = !active;
      if (active) {
        element.tabIndex = 0;
        element.setAttribute('role', 'button');
        element.setAttribute('aria-describedby', 'home-move-help');
        const size = shapeIn(now.current, columns)(id).size;
        element.setAttribute('aria-label', sizes.length > 1 ? `${nameOf({ id })}, ${sizeNames[size]}` : nameOf({ id }));
      } else for (const name of ['tabindex', 'role', 'aria-describedby', 'aria-label', 'data-chosen', 'data-lifted']) element.removeAttribute(name);
    }
  }, [columns, nameOf, sizesOf]);

  const show = useCallback(
    (next: HomeDraft, quiet = false): readonly Tile[] => {
      const home = stage.current;
      const { draft: before, onDraft, start } = latest.current;
      if (!home) return next.tiles;
      const [was, is] = [shapeIn(before, columns), shapeIn(next, columns)];
      const only = (from: HomeDraft, id: string) => from.workspace.grid?.only?.[id.slice(2)];
      const stays = next.tiles.filter(({ id }) => before.tiles.some((tile) => tile.id === id));
      const other = stays.filter(({ id }) => was(id).size !== is(id).size || only(before, id) !== only(next, id)).map(({ id }) => id);
      const gone = before.tiles.filter(({ id }) => !next.tiles.some((tile) => tile.id === id)).map(({ id }) => id);
      const after = quiet ? undefined : home.before(other, gone);
      const glide = glideApps(home.grid);
      flushSync(() => onDraft(next));
      home.setShape(is);
      const tiles = home.show(next.tiles, { loose: next === start });
      after?.();
      glide();
      dress();
      return tiles;
    },
    [columns, dress],
  );
  const keep = useCallback(
    (next: HomeDraft) => {
      now.current = next;
      const { start } = latest.current;
      keepDraft(userId, markOf(next) === markOf(start) ? null : { view, columns, base: base.current, draft: next });
    },
    [columns, userId, view],
  );
  const commit = useCallback(
    (next: HomeDraft, said: string) => {
      const before = now.current;
      if (locked.current) return void show(before);
      const settled = { ...next, tiles: [...show(next)] };
      setWords(said);
      if (markOf(settled) === markOf(before)) return void show(before);
      keep(settled);
      latest.current.onDraft(settled);
      setPast((steps) => [...steps, before]);
      setFailure(undefined);
    },
    [keep, show],
  );
  const back = useCallback(
    (to: HomeDraft) => {
      if (to.toolbar !== now.current.toolbar) update({ toolbarOrder: to.toolbar ?? [...toolbarActionIds] });
      setChosen(null);
      keep(to);
      show(to);
    },
    [keep, show, update],
  );
  const undo = useCallback(() => {
    const before = past.at(-1);
    if (!before || locked.current || gestures.current?.busy) return;
    back(before);
    setPast(past.slice(0, -1));
    setWords('Undone.');
  }, [back, past]);

  const model = useMemo(
    (): HomeModel => ({
      now: () => now.current,
      show,
      commit,
      sizesOf,
      nameOf,
      resize: (from, id, size) => {
        const tiles = from.tiles.map((tile) => (tile.id === id ? { id, x: tile.x, y: tile.y } : tile));
        if (!isHomeCard(id))
          return { ...from, tiles, widgets: from.widgets.map((widget) => (homeItem(widget) === id ? { ...widget, size } : widget)) };
        const others = from.workspace.grid?.small?.filter((card) => card !== id) ?? [];
        const cards = size === 'medium' ? [...others, id as SmallCard] : others;
        return { ...from, tiles, workspace: { ...from.workspace, grid: { version: 1, ...from.workspace.grid, small: cards } } };
      },
      add: (from, { widget, size }) => {
        if (isHomeCard(widget)) return { id: widget, draft: { ...from, tiles: [...from.tiles, { id: widget, x: 0, y: Number.MAX_SAFE_INTEGER }] } };
        const placement = newPlacement(widget, size);
        const id = homeItem(placement);
        return { id, draft: { ...from, widgets: [...from.widgets, placement], tiles: [...from.tiles, { id, x: 0, y: Number.MAX_SAFE_INTEGER }] } };
      },
      pin: (from, pins) => ({
        ...from,
        workspace: { ...from.workspace, pinnedApps: pins },
        tiles: from.tiles.some(({ id }) => id === 'applications') ? from.tiles : [...from.tiles, { id: 'applications', x: 0, y: -1 }],
      }),
      placeWords: (id) => {
        const { tiles = [], room } = stage.current ?? {};
        const tile = tiles.find((one) => one.id === id);
        if (!tile || !room) return '';
        const above = tiles.filter((one) => one.x < tile.x + room.span(tile) && tile.x < one.x + room.span(one) && one.y < tile.y);
        return `Column ${tile.x + 1}, ${above.length + 1} from the top.`;
      },
    }),
    [commit, nameOf, show, sizesOf],
  );

  const drawerPlace = useCallback((): DrawerPlace => {
    const { room } = stage.current ?? {};
    if (!room) return { sheet: view === 'phone', fit: 1, unit: 180, gap: 18, pad: 18, columns: 2 };
    const { left, widths, unit, gap } = room;
    const width = (left.at(-1) ?? 0) + (widths.at(-1) ?? 0);
    const sheet = view === 'phone' || width < 700;
    // A theme can allow less room around things than Orbis takes.
    const allowed = Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--limit-gap'));
    const pad = Math.min(sheet ? 14 : 18, allowed || 18);
    const pair = 2 * unit + gap;
    const screen = bounds();
    const fit = sheet ? Math.min(1, (screen.right - screen.left - 2 * pad) / width) : (width - gap - 2 * pad) / (width + pair);
    return { sheet, fit, unit, gap, pad, columns: sheet ? columns : 2 };
  }, [bounds, columns, view]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: The stage lives as long as this arrangement. What changes goes through refs.
  useLayoutEffect(() => {
    const element = grid.current;
    if (!element) return;
    const home = createHomeStage(element, columns, frames);
    stage.current = home;
    const { draft, start } = latest.current;
    home.setShape(shapeIn(draft, columns));
    const tiles = home.show(draft === start ? start.tiles : draft.tiles, { loose: draft === start, instant: true });
    if (draft !== start) now.current = { ...draft, tiles: [...tiles] };
    const hands = createHomeGestures({
      stage: home,
      frames,
      model,
      layer,
      bounds,
      drawer: () => {
        const element = drawer.current?.element;
        const { sheet, fit } = drawerPlace();
        return state.current.open && element ? { element, sheet, fit } : null;
      },
      lifted: () => {
        setChosen(null);
        if (drawerPlace().sheet) setOpen(false);
      },
      tapped: (target) =>
        setChosen((before) =>
          before?.target.id === target.id && before.target.app === target.app && before.target.adds === target.adds ? null : { target, focus: false },
        ),
    });
    gestures.current = hands;
    dress();
    return () => {
      hands.dispose();
      home.dispose();
      stage.current = undefined;
    };
  }, [grid, frames, columns, model, layer]);
  useEffect(dress);
  const names = draft.tiles
    .map(({ id }) => id)
    .sort()
    .join(' ');
  // Readings that come in later can need more room, and so can a wider window.
  // biome-ignore lint/correctness/useExhaustiveDependencies: Other tiles have to be watched.
  useEffect(() => (grid.current ? watchTiles(grid.current, () => !gestures.current?.busy && stage.current?.refresh()) : undefined), [grid, names]);
  useEffect(() => frames.stop, [frames]);

  // The order of the top bar is changed at the bar itself, and is one step like any other.
  const { toolbarOrder } = preferences;
  useEffect(() => {
    const before = now.current;
    if (!latest.current.active || textOf(before.toolbar) === textOf(toolbarOrder)) return;
    const next = { ...before, toolbar: toolbarOrder };
    keep(next);
    latest.current.onDraft(next);
    setPast((steps) => [...steps, before]);
  }, [keep, toolbarOrder]);

  const { sheet } = place;
  useLayoutEffect(() => {
    const next = drawerPlace();
    if (open) setPlace(next);
    if (!next.sheet) stage.current?.zoomTo(open && active ? next.fit : 1, bounds().top + next.gap);
  }, [active, bounds, drawerPlace, open]);
  useEffect(() => {
    if (open && !sheet) drawer.current?.focus();
  }, [open, sheet]);
  const arrange = useCallback(
    (element: HTMLElement, shut: number) => {
      const home = stage.current?.grid.getBoundingClientRect();
      const { sheet, unit, gap, fit, pad } = drawerPlace();
      const screen = bounds();
      if (!home) return;
      const origin = page?.getBoundingClientRect() ?? { left: 0, top: 0 };
      if (sheet) {
        const floor = page ? screen.bottom : window.innerHeight;
        const height = Math.round((floor - (page ? screen.top : 0)) * 0.68);
        Object.assign(element.style, {
          left: `${screen.left - origin.left}px`,
          top: `${floor - height - origin.top}px`,
          width: `${screen.right - screen.left}px`,
          height: `${height + 40}px`,
          translate: `0 ${shut * (height + 12)}px`,
        });
        element.style.setProperty('--home-under', `${floor - screen.bottom + 40 + pad}px`);
        return;
      }
      const { left, widths } = stage.current?.room ?? { left: [], widths: [] };
      const width = fit * (2 * unit + gap) + 2 * pad;
      const top = Math.max(home.top, screen.top + gap);
      const start = home.left + (left.at(-1) ?? 0) + (widths.at(-1) ?? 0) - width;
      const dock = page ? undefined : document.querySelector('.desktop-dock-main')?.getBoundingClientRect();
      const floor = dock && dock.right + gap <= start ? dock.bottom : screen.bottom - gap;
      Object.assign(element.style, {
        left: `${start - origin.left}px`,
        top: `${top - origin.top}px`,
        width: `${width}px`,
        height: `${floor - top}px`,
        translate: `${shut * (width + 60)}px 0`,
      });
      element.style.setProperty('--home-under', `${pad}px`);
    },
    [bounds, drawerPlace, page],
  );
  useEffect(() => {
    const follow = () => (state.current.open || state.current.chosen) && frames.wake();
    const scroller = stage.current?.scroller;
    const target = scroller === document.scrollingElement ? window : scroller;
    target?.addEventListener('scroll', follow, { passive: true });
    window.addEventListener('resize', follow);
    return () => {
      target?.removeEventListener('scroll', follow);
      window.removeEventListener('resize', follow);
    };
  }, [frames]);

  /** The first free place that can be seen, or the top of what can be seen. */
  const addTile = (offer: Offer, face: Element) => {
    const home = stage.current;
    if (!home) return;
    if (!isHomeCard(offer.widget) && (problem || draft.widgets.length >= maximumPlacements)) return;
    const from = now.current;
    const added = model.add(from, offer);
    const box = face.getBoundingClientRect();
    const [x, y] = home.toGrid(box.left, box.top);
    home.birth(added.id, { x, y, scale: sheet ? place.fit * 100 : 100 });
    show({ ...added.draft, tiles: [...from.tiles, { id: added.id, x: 0, y: Number.MAX_SAFE_INTEGER }] }, true);
    const tile: Tile = { id: added.id, x: 0, y: 0 };
    const { top, bottom } = bounds();
    const [seen, end] = [Math.max(0, home.toGrid(0, top + 10)[1]), home.toGrid(0, bottom)[1]];
    const rows = [...new Set([0, ...from.tiles.map((one) => one.y)])].filter((row) => row >= seen - 40).sort((a, b) => a - b);
    const spot = freeSpot(
      home.room,
      from.tiles,
      tile,
      rows.filter((row) => row < end - 60),
    ) ?? { x: 0, y: rows[0] ?? 0 };
    commit({ ...added.draft, tiles: settle(home.room, from.tiles, tile, spot) }, `${nameOf({ id: added.id })} added.`);
    setWords(`${nameOf({ id: added.id })} added. ${model.placeWords(added.id)}`);
    if (sheet) setOpen(false);
  };
  const addApp = (urn: string) => {
    const { pinnedApps } = now.current.workspace;
    if (pinnedApps.length < maximumHomePins)
      commit(model.pin(now.current, [...pinnedApps, urn]), `${nameOf({ id: '', app: urn })} added to Applications.`);
  };
  const remove = (target: Target) => {
    const home = stage.current;
    if (!home) return;
    const from = now.current;
    setChosen(null);
    if (target.app) {
      commit(
        model.pin(
          from,
          from.workspace.pinnedApps.filter((urn) => urn !== target.app),
        ),
        `${nameOf(target)} removed.`,
      );
      home.figures.get('applications')?.element.focus({ preventScroll: true });
      return;
    }
    if (!isHomeCard(target.id) && problem) return setFailure(problem);
    const gone = home.boxOf(target.id);
    const said = `${nameOf(target)} removed.`;
    commit({ ...from, tiles: without(home, target.id), widgets: from.widgets.filter((widget) => homeItem(widget) !== target.id) }, said);
    const near = [...home.figures.keys()].map((id) => ({ id, box: home.boxOf(id) })).sort((a, b) => far(a.box, gone) - far(b.box, gone))[0];
    ((near && home.figures.get(near.id)?.element) ?? add.current)?.focus({ preventScroll: true });
  };
  const resize = (id: string, size: WidgetSize) => {
    const from = now.current;
    if (shapeNow(id).size === size || !gestures.current) return;
    if (!isHomeCard(id) && problem) return setFailure(problem);
    commit(gestures.current.placeResized(model.resize(from, id, size), stage.current?.tiles ?? [], id), `${nameOf({ id })}, ${sizeNames[size]}.`);
  };
  const showOnly = (id: string, title: string | undefined) => {
    const from = now.current;
    const { [id.slice(2)]: _before, ...others } = from.workspace.grid?.only ?? {};
    const only = title === undefined ? others : { ...others, [id.slice(2)]: title };
    commit(
      { ...from, workspace: { ...from.workspace, grid: { version: 1, ...from.workspace.grid, only } } },
      `${nameOf({ id })}, ${title ?? 'all'}.`,
    );
  };
  const reset = () => {
    const from = now.current;
    const x = columns === 6 ? { applications: 0, activity: 4, storage: 0, attention: 2 } : undefined;
    const { order, wide } = defaultDesktopPreferences.workspace;
    const only = from.workspace.grid?.only;
    const tiles = [...widgetIds, ...from.widgets.map(homeItem)].map((id, y) => ({ id, x: x && isHomeCard(id) ? x[id] : -1, y }));
    update({ toolbarOrder: [...toolbarActionIds] });
    commit(
      {
        ...from,
        tiles,
        toolbar: [...toolbarActionIds],
        workspace: { ...from.workspace, order: [...order], hidden: [], wide: [...wide], grid: { version: 1, ...(only && { only }) } },
      },
      'Layout reset.',
    );
  };

  const end = (said: string) => {
    keepDraft(userId, null);
    setOpen(false);
    setChosen(null);
    setWords(said);
    onEnd();
  };
  const hold = async (work: () => Promise<void>) => {
    if (locked.current || gestures.current?.busy) return;
    locked.current = true;
    setSaving(true);
    setFailure(undefined);
    setChosen(null);
    try {
      await work();
    } catch (error) {
      setFailure((error as Error).message);
    } finally {
      locked.current = false;
      setSaving(false);
    }
  };
  const isHalfSaved = () => Object.keys(half.current).length > 0;
  /** Saving may have stopped between the two places it writes to. */
  const leave = async () => {
    if (isHalfSaved()) await save.takeBack(half.current);
    if (newer) {
      keep(start);
      show(start);
      save.refresh();
    } else back(start);
    end('Nothing was changed.');
  };
  const discard = () => {
    setAsking(false);
    void hold(leave);
  };
  const finish = async (over = false) => {
    if (!changed && !isHalfSaved()) return end('Nothing was changed.');
    await hold(async () => {
      if (!changed) return leave();
      setWords('Saving Home.');
      const next = savedHome(now.current, view, columns, base.current.places.order);
      const ask = (server: SavedHome) => {
        setNewer(server);
        setReplacing(true);
      };
      const server = await save.read();
      const ours = (part: keyof SavedHome) => half.current[part]?.sent.some((sent) => textOf(sent) === textOf(server[part]));
      const known = (part: keyof SavedHome) => textOf(server[part]) === textOf(base.current[part]) || ours(part);
      if (!over && !(known('places') && known('workspace'))) return ask(server);
      const write = async <Part extends keyof SavedHome>(part: Part, send: () => Promise<unknown>) => {
        const earlier = half.current;
        const { before, sent } = (ours(part) && half.current[part]) || { before: server[part], sent: [] };
        half.current = { ...half.current, [part]: { before, sent: [...sent, next[part]] } };
        try {
          await send();
          half.current = { ...half.current, [part]: { before, sent: [next[part]] } };
        } catch (error) {
          if (wasRefused(error)) half.current = earlier;
          throw error;
        }
      };
      try {
        if (textOf(next.places) !== textOf(server.places)) {
          await write('places', () => save.sendWidgets(next.places));
          base.current = { workspace: server.workspace, places: next.places };
        }
        await write('workspace', () => save.sendWorkspace(next.workspace, server));
      } catch (error) {
        if (!changedMeanwhile(error)) throw error;
        return ask(await save.read());
      }
      end('Home saved.');
    });
  };
  useEffect(() => {
    if (!saving) return setWaiting(false);
    const timer = window.setTimeout(() => setWaiting(true), 250);
    return () => window.clearTimeout(timer);
  }, [saving]);
  useEffect(() => {
    const home = grid.current;
    if (!home || !saving) return;
    home.inert = true;
    return () => {
      home.inert = false;
    };
  }, [grid, saving]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: The way out is taken once, when everything has come to rest.
  useEffect(() => (active ? undefined : frames.rest(onGone)), [active, frames]);

  const closeDrawer = useCallback(() => {
    setOpen(false);
    add.current?.focus({ preventScroll: true });
  }, []);
  const help = useHomeKeys({
    enabled: active && !saving,
    stage,
    gestures,
    model,
    bounds,
    say: setWords,
    undo,
    remove,
    resize,
    sizeOf: (id) => shapeNow(id).size,
    choose: (target) => setChosen({ target, focus: true }),
    leave: () => {
      const { chosen, open } = state.current;
      if (chosen) {
        setChosen(null);
        stage.current?.figures.get(chosen.target.id)?.element.focus({ preventScroll: true });
      } else if (open) closeDrawer();
    },
  });
  useEffect(() => {
    if (!active) return;
    const away = (event: PointerEvent) => {
      const { target } = event;
      if (!(target instanceof Element)) return;
      if (state.current.chosen && !target.closest('.home-tools, [data-home-tile]')) setChosen(null);
      if (
        state.current.open &&
        sheet &&
        !target.closest('.home-drawer, .home-tools, .desktop-dock, .home-edit-bar, .orbis-dropdown-menu, [role="dialog"]')
      )
        setOpen(false);
    };
    document.addEventListener('pointerdown', away, true);
    return () => document.removeEventListener('pointerdown', away, true);
  }, [active, sheet]);

  const docked = useDockInUse();
  // The bar lets nobody in before it has made room.
  // biome-ignore lint/correctness/useExhaustiveDependencies: The bar is the reason to try again.
  useEffect(() => {
    if (!state.current.open) add.current?.focus({ preventScroll: true });
  }, [docked]);

  const target = chosen?.target;
  useLayoutEffect(() => {
    const figure = target && stage.current?.figures.get(target.id);
    const element = figure && (target.app || target.adds ? entryOf(figure.element, target) : figure.element);
    if (!element) return;
    element.dataset.chosen = '';
    return () => {
      delete element.dataset.chosen;
    };
  }, [target]);
  const own = target && !isHomeCard(target.id) ? draft.widgets.find((widget) => homeItem(widget) === target.id) : undefined;
  const titles = useWidgetChoices(own?.widget);
  const tools = ((): TileTools | null => {
    if (!target || !active) return null;
    const name = nameOf(target);
    if (target.app) return { key: target.app, name, sizes: [] };
    if (target.adds) return { key: 'add-apps', name: 'Apps on Home', sizes: [], list: true, choices: { options: pinChoices(), more: pinMore() } };
    const { size } = shapeIn(draft, columns)(target.id);
    const common = { key: target.id, name, size, sizes: sizesOf(target.id) };
    if (target.id === 'applications') return { ...common, choices: { options: pinChoices(), more: pinMore(), add: 'Add apps' } };
    if (!own || titles.length < 2) return common;
    const only = draft.workspace.grid?.only?.[own.key];
    const single = own.widget === 'disks' && size === 'small';
    const current = titles.includes(only ?? '') ? only : single ? titles[0] : undefined;
    const option = (label: string, title: string | undefined): Choice => ({
      key: label,
      label,
      checked: current === title,
      pick: () => showOnly(target.id, title),
    });
    return {
      ...common,
      choices: { options: [...(single ? [] : [option('All', undefined)]), ...titles.map((title) => option(title, title))] },
    };
  })();
  function pinChoices(): Choice[] {
    const { pinnedApps } = draft.workspace;
    return apps.choices.map(({ urn, name, logoUrl, server }) => ({
      key: urn,
      label: server ? `${name} on ${server}` : name,
      checked: pinnedApps.includes(urn),
      picture: <AppLogo urn={urn} url={logoUrl} size={28} alt="" loading="lazy" startupOptional />,
      pick: () => {
        const pins = now.current.workspace.pinnedApps;
        if (pins.includes(urn))
          commit(
            model.pin(
              now.current,
              pins.filter((pin) => pin !== urn),
            ),
            `${name} removed.`,
          );
        else addApp(urn);
      },
    }));
  }
  function pinMore() {
    const { missing } = apps;
    const { workspace } = draft;
    return (
      <div className="home-tools-extra">
        <Switch
          label="Show all apps"
          checked={workspace.showAllApps}
          onCheckedChange={(showAllApps) =>
            commit({ ...now.current, workspace: { ...now.current.workspace, showAllApps } }, showAllApps ? 'All apps shown.' : 'Pinned apps shown.')
          }
        />
        {missing.length ? (
          <button
            type="button"
            onClick={() =>
              commit(
                model.pin(
                  now.current,
                  now.current.workspace.pinnedApps.filter((urn) => !missing.includes(urn)),
                ),
                'Unavailable pins removed.',
              )
            }
          >
            Remove {missing.length} unavailable {missing.length === 1 ? 'pin' : 'pins'}
          </button>
        ) : null}
      </div>
    );
  }
  const aim = useCallback(() => {
    const home = stage.current;
    const { chosen } = state.current;
    if (!home || !chosen) return undefined;
    const { target } = chosen;
    const figure = home.figures.get(target.id);
    const entry = figure && entryOf(figure.element, target);
    let tile = entry ? entry.getBoundingClientRect() : home.boxOf(target.id);
    if (!tile || !figure) return undefined;
    if (target.adds) {
      const { left, top } = figure.element.getBoundingClientRect();
      if (listAt.current?.target !== target) {
        const plus = entry?.querySelector('.workspace-app-plus')?.getBoundingClientRect() ?? tile;
        listAt.current = { target, box: new DOMRect(plus.left - left, tile.top - top, plus.width, tile.height) };
      }
      const { box } = listAt.current;
      tile = new DOMRect(left + box.left, top + box.top, box.width, box.height);
    }
    const screen = bounds();
    const origin = page?.getBoundingClientRect() ?? { left: 0, top: 0 };
    const { left, right } = home.grid.getBoundingClientRect();
    const edge = Math.max(screen.left + 10, left);
    const { sheet, gap } = drawerPlace();
    const end = Math.min(
      screen.right - 10,
      right,
      state.current.open && !sheet ? (drawer.current?.element?.getBoundingClientRect().left ?? right) - gap : right,
    );
    return {
      tile: { left: tile.left - origin.left, top: tile.top - origin.top, width: tile.width, height: tile.height },
      room: { left: edge - origin.left, right: end - origin.left, top: screen.top + 8 - origin.top, bottom: screen.bottom - 12 - origin.top },
    };
  }, [bounds, drawerPlace, page]);

  const { data, isError, error } = list;
  const groups = useMemo(() => {
    const piece = ({ id, active }: WidgetEntry): Piece[] => {
      const sizes = placeSizes.home.filter((size) => active?.ok && active.manifest?.sizes.includes(size));
      const size = small.includes(id) && sizes.includes('small') ? 'small' : sizes.includes('medium') ? 'medium' : sizes[0];
      const { name = id, description = '' } = active?.manifest ?? {};
      return size
        ? [{ widget: id, size, name, words: description, wide: size !== 'small', card: undefined, body: <Widget id={id} size={size} /> }]
        : [];
    };
    const free = widgetIds.filter((id) => !draft.tiles.some((tile) => tile.id === id));
    const known = data?.widgets ?? [];
    const orbis = known.filter(({ builtin }) => builtin).sort((a, b) => placeOf(a.id) - placeOf(b.id));
    return [
      {
        title: 'Orbis',
        pieces: [
          ...free.map((id): Piece => {
            const size = cardSizes[id][0] ?? 'large';
            const shape = { size: columns === 2 && id === 'applications' ? 'large' : size, card: id } as const;
            return {
              widget: id,
              size: shape.size,
              name: homeCards[id].label,
              words: cardWords[id],
              wide: Math.min(2, spanOf(shape, columns)) === 2,
              card: id,
              body: cards[id],
            };
          }),
          ...orbis.flatMap(piece),
        ],
      },
      { title: 'Your widgets', pieces: known.filter(({ builtin }) => !builtin).flatMap(piece) },
    ];
  }, [cards, columns, data, draft.tiles]);
  const drafts = (data?.manage && data.widgets.filter((widget) => widget.draft)) || [];
  const openLibrary = (what: { make?: true; review?: string }) => setLibrary(({ key }) => ({ key: key + 1, open: true, ...what }));
  const alert = failure ?? problem;

  const buttons = (
    <>
      <button
        ref={add}
        type="button"
        part="button"
        aria-expanded={open}
        aria-controls="home-drawer"
        aria-disabled={waiting}
        onClick={() => {
          if (locked.current) return;
          setChosen(null);
          setOpen(!open);
        }}
      >
        <IconPlus aria-hidden="true" />
        Add
      </button>
      <button type="button" part="button" className="home-undo" aria-label="Undo" aria-disabled={waiting || !past.length} onClick={undo}>
        <IconArrowBackUp aria-hidden="true" />
        <span>Undo</span>
      </button>
      <button
        ref={cancel}
        type="button"
        part="button"
        aria-disabled={waiting}
        onClick={() => {
          if (locked.current) return;
          if (changed || isHalfSaved()) setAsking(true);
          else end('Nothing was changed.');
        }}
      >
        Cancel
      </button>
      <button type="button" part="button" data-main data-kind="primary" aria-busy={waiting} onClick={() => void finish()}>
        <span>Done</span>
      </button>
    </>
  );
  return (
    <>
      {active ? (
        <DockTools
          aside={(tools) =>
            createPortal(
              <div className="home-edit-bar" role="toolbar" aria-label="Edit Home">
                {tools}
              </div>,
              layer,
            )
          }
        >
          {buttons}
        </DockTools>
      ) : null}
      <span className="visually-hidden" id="home-move-help">
        {moveHelp}
      </span>
      <output className="visually-hidden" aria-live="polite" aria-atomic="true">
        {help ?? words}
      </output>
      {active && alert
        ? createPortal(
            <div className="home-alert" part="notice" data-level="error" role="alert">
              {alert}
            </div>,
            layer,
          )
        : null}
      {createPortal(
        <>
          <HomeDrawer
            ref={drawer}
            frames={frames}
            gestures={() => gestures.current}
            open={open && active}
            locked={saving}
            place={place}
            arrange={arrange}
            groups={groups}
            apps={apps.choices.filter(({ urn }) => !draft.workspace.pinnedApps.includes(urn))}
            note={
              <>
                {drafts.length ? (
                  <section className="home-group">
                    <h3 part="gallery.title">Drafts</h3>
                    {drafts.map(({ id, draft }) => (
                      <button key={id} type="button" part="button" className="home-draft" onClick={() => openLibrary({ review: id })}>
                        <span>{draft?.manifest?.name ?? id}</span>
                        <small>{draft?.from === 'ai' ? 'Written by an AI app' : 'Saved by you'}</small>
                      </button>
                    ))}
                  </section>
                ) : null}
                {isError ? <p role="alert">{error.message}</p> : null}
                {apps.failed ? <p role="alert">Your apps could not be loaded.</p> : null}
              </>
            }
            menu={
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button type="button" part="button" className="home-drawer-menu" aria-label="More" data-wordless="">
                    <IconDots size={20} aria-hidden="true" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {data?.manage ? <DropdownMenuItem onSelect={() => openLibrary({ make: true })}>Make a widget</DropdownMenuItem> : null}
                  {data?.manage ? <DropdownMenuItem onSelect={() => openLibrary({})}>Manage widgets</DropdownMenuItem> : null}
                  <DropdownMenuItem onSelect={reset}>Reset layout</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            }
            onAdd={addTile}
            onAddApp={addApp}
            onClose={closeDrawer}
          />
          <TileBar
            frames={frames}
            tools={tools}
            focus={chosen?.focus ?? false}
            aim={aim}
            onSize={(size) => target && resize(target.id, size)}
            onRemove={() => target && remove(target)}
          />
        </>,
        layer,
      )}
      {library.key ? (
        <WidgetLibrary
          key={library.key}
          open={library.open}
          first={library.make ? { name: 'edit', files: starter(), key: 0 } : library.review ? { name: 'review', id: library.review } : undefined}
          onClose={() => setLibrary((before) => ({ ...before, open: false }))}
        />
      ) : null}
      <ConfirmDialog
        title="Discard your changes?"
        submitLabel="Discard"
        cancelLabel="Keep editing"
        intent="danger"
        isOpen={asking}
        restoreFocusTo={focusAfter}
        onClose={() => setAsking(false)}
        onConfirm={discard}
      >
        {newer ? 'You get Home from the other window.' : 'Home goes back to how it was.'}
      </ConfirmDialog>
      <ConfirmDialog
        title="Replace the newer Home?"
        submitLabel="Replace"
        intent="danger"
        isOpen={replacing}
        onClose={() => setReplacing(false)}
        onConfirm={() => {
          setReplacing(false);
          void finish(true);
        }}
      >
        It was changed in another window.
      </ConfirmDialog>
    </>
  );
}

type Box = ReturnType<HomeStage['boxOf']>;
const far = (a: Box, b: Box) => (a && b ? Math.hypot(a.left - b.left, a.top - b.top) : Number.POSITIVE_INFINITY);
