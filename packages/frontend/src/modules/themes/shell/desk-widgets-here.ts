import {
  arrangeWidgets,
  type Box,
  type DesktopWidget,
  type DesktopWidgetSize,
  firstDesktopWidgets,
  freeSpot,
  maximumDesktopWidgets,
  placeOf,
} from '@runtipi/common/schemas/desktop-widgets';
import { deskSizes } from '@runtipi/common/schemas/theme/basics';
import type { ViewAction } from '@runtipi/common/schemas/template-view';
import { useEffect, useState } from 'react';
import { useDesktopPreferences } from '@/desktop/preferences';
import { newKey } from '@/modules/widgets/home-cards';
import { useWidgetAbout } from '@/modules/widgets/widget-data';

const none: readonly DesktopWidget[] = [];
const framesOf = (layer: Element) => [...layer.querySelectorAll<HTMLElement>('[data-desk-widget]')];
const keyOf = ({ dataset }: HTMLElement) => dataset.deskWidget ?? '';

/** What stands on the desktop now, seen from its top left corner. On a phone the widgets have no places. */
function measureDesk() {
  const layer = document.querySelector<HTMLElement>('.desktop-widgets');
  if (!layer || layer.dataset.column) return null;
  const origin = layer.getBoundingClientRect();
  const area = { width: layer.clientWidth, height: layer.clientHeight };
  const icons = [...document.querySelectorAll('.theme-shell [part~="desktop.icons"] [data-icon]')].flatMap((icon): Box[] => {
    const { left, top, width, height } = icon.getBoundingClientRect();
    const box = { x: left - origin.left, y: top - origin.top, width, height };
    return box.x < area.width && box.y < area.height ? [box] : [];
  });
  const boxes = new Map(
    framesOf(layer).map((frame): [string, Box] => [
      keyOf(frame),
      { x: frame.offsetLeft, y: frame.offsetTop, width: frame.offsetWidth, height: frame.offsetHeight },
    ]),
  );
  return { layer, area, icons, boxes };
}

/** Puts every widget where it belongs. The one that is being dragged stays under the pointer. */
export function arrangeDesk(widgets: readonly DesktopWidget[]) {
  const desk = measureDesk();
  if (!desk) return;
  const places = arrangeWidgets(widgets, desk.boxes, desk.area, desk.icons);
  for (const frame of framesOf(desk.layer)) {
    const place = places.get(keyOf(frame));
    if (!place || frame.dataset.dragging) continue;
    frame.style.left = `${place.x}px`;
    frame.style.top = `${place.y}px`;
  }
}

/** The widgets on the desktop of a theme. Those on Home are others: each has its own list. */
export function useDeskWidgets() {
  const { preferences, update, syncState } = useDesktopPreferences();
  const { workspace } = preferences;
  const saved = workspace.desktopWidgets;
  const [read, setRead] = useState(syncState === 'saved');
  useEffect(() => {
    if (syncState === 'saved') setRead(true);
  }, [syncState]);
  // Until the server has answered nobody knows whether they were removed.
  const widgets = saved ?? (read || syncState === 'saved' ? firstDesktopWidgets : none);
  /** Those that lined up by themselves keep the place they have, so that none moves when another one does. */
  const change = (next: (settled: DesktopWidget[]) => DesktopWidget[]) => {
    const desk = measureDesk();
    const settled = widgets.map((one) => {
      const box = one.at ? undefined : desk?.boxes.get(one.key);
      return desk && box ? { ...one, at: placeOf(box, desk.area) } : one;
    });
    update({ workspace: { ...workspace, desktopWidgets: next(settled) } });
  };
  return {
    widgets,
    full: widgets.length >= maximumDesktopWidgets,
    add: ({ widget, size, only }: Pick<DesktopWidget, 'widget' | 'size' | 'only'>) =>
      change((list) => [...list, { key: newKey(), widget, size, ...(only !== undefined && { only }) }]),
    remove: (key: string) => change((list) => list.filter((one) => one.key !== key)),
    resize: (key: string, size: DesktopWidgetSize) => change((list) => list.map((one) => (one.key === key ? { ...one, size } : one))),
    move: (key: string, wanted: { x: number; y: number }) => {
      const desk = measureDesk();
      const box = desk?.boxes.get(key);
      if (!desk || !box) return;
      const others = [...desk.boxes].flatMap(([other, taken]) => (other === key ? [] : [taken]));
      const at = placeOf({ ...box, ...freeSpot(wanted, box, desk.area, [...desk.icons, ...others]) }, desk.area);
      change((list) => list.map((one) => (one.key === key ? { ...one, at } : one)));
    },
  };
}

/** What the menu of one widget says and does. */
export function useWidgetMenu(key: string | undefined) {
  const { widgets, remove, resize } = useDeskWidgets();
  const placed = widgets.find((one) => one.key === key);
  const { name, sizes, refresh } = useWidgetAbout(placed?.widget);
  const possible = deskSizes.filter((size) => sizes.includes(size));
  return {
    title: name ?? placed?.widget,
    sizes: possible.length,
    run: ({ action, target }: ViewAction): (() => void) | undefined => {
      if (!placed) return undefined;
      const size = possible.find((one) => one === target);
      if (action === 'remove-widget') return () => remove(placed.key);
      if (action === 'refresh-widget') return refresh;
      return action === 'size-widget' && size ? () => resize(placed.key, size) : undefined;
    },
    ticked: ({ action, target }: ViewAction) => (action === 'size-widget' ? target === placed?.size : undefined),
  };
}
