import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import { IconCheck, IconSettings, IconTrash } from '@tabler/icons-react';
import { type ReactNode, useLayoutEffect, useRef, useState } from 'react';
import { clamp, Spring } from '@/desktop/spring';
import { sizeNames } from '@/modules/widgets/widget-preview';
import type { Frames } from './frames';

export type Choice = { key: string; label: string; checked: boolean; picture?: ReactNode; pick: () => void };
export type TileTools = {
  key: string;
  name: string;
  size?: WidgetSize;
  sizes: readonly WidgetSize[];
  choices?: { options: Choice[]; more?: ReactNode } | undefined;
};
type Box = { left: number; top: number; width: number; height: number };
type Props = {
  frames: Frames;
  tools: TileTools | null;
  focus: boolean;
  /** Where the tile is, and the room the bar may use. */
  aim: () => { tile: Box; room: { left: number; right: number; top: number; bottom: number } } | undefined;
  onSize: (size: WidgetSize) => void;
  onRemove: () => void;
};

/** The small bar at a tile: its size, what it shows, and away with it. */
export function TileBar({ frames, tools, focus, aim, onSize, onRemove }: Props) {
  const bar = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const more = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLElement>(null);
  const [springs] = useState(() => ({
    up: new Spring(0, 480, 27),
    x: new Spring(0, 460, 34),
    y: new Spring(0, 460, 34),
    w: new Spring(200, 460, 33),
    h: new Spring(52, 460, 33),
    thumbX: new Spring(0, 520, 34),
    thumbW: new Spring(0, 520, 34),
  }));
  const [last, setLast] = useState(tools);
  if (tools && tools !== last) setLast(tools);
  const shown = tools ?? last;
  const [opened, setOpened] = useState<string>();
  const open = tools !== null && opened === tools.key && Boolean(tools.choices);
  const latest = useRef({ tools, open, aim });
  latest.current = { tools, open, aim };
  const key = tools?.key;

  useLayoutEffect(() => {
    let above = false;
    const target = () => {
      const { tools, open, aim } = latest.current;
      const place = tools && aim();
      const [line, list] = [row.current, more.current];
      if (!place || !line || !list || !bar.current) return;
      const { tile, room } = place;
      const away = 10;
      const height = line.offsetHeight;
      const extra = open ? list.offsetHeight : 0;
      const width = Math.max(line.scrollWidth, open ? 248 : 0);
      let y = tile.top + tile.height + away;
      if (y + height > room.bottom) y = tile.top - away - height >= room.top ? tile.top - away - height : Math.max(room.top, room.bottom - height);
      const down = open ? y + height + extra <= room.bottom : bar.current.hasAttribute('data-down');
      bar.current.toggleAttribute('data-down', down);
      if (open && !down) y = Math.max(room.top, y - extra);
      above = y < tile.top + tile.height / 2;
      springs.x.target = clamp(tile.left + tile.width / 2 - width / 2, room.left, Math.max(room.left, room.right - width));
      springs.y.target = y;
      springs.w.target = width;
      springs.h.target = height + extra;
      const chosen = line.querySelector<HTMLElement>('[aria-pressed="true"]');
      springs.thumbX.target = chosen?.offsetLeft ?? 0;
      springs.thumbW.target = chosen?.offsetWidth ?? 0;
    };
    return frames.add({
      springs: () => Object.values(springs),
      before: () => {
        target();
        return false;
      },
      draw: () => {
        const element = bar.current;
        if (!element) return;
        const { up, x, y, w, h, thumbX, thumbW } = springs;
        const on = up.value > 0.01 || up.target > 0;
        element.toggleAttribute('data-on', on);
        if (!on) return;
        Object.assign(element.style, {
          width: `${w.value}px`,
          height: `${h.value}px`,
          transform: `translate(${x.value}px, ${y.value}px) scale(${0.4 + 0.6 * up.value})`,
          transformOrigin: above ? '50% 100%' : '50% 0',
          opacity: up.value > 0.98 ? '1' : String(clamp(up.value * 1.7)),
        });
        if (thumb.current) {
          thumb.current.style.width = `${thumbW.value}px`;
          thumb.current.style.translate = `${thumbX.value}px 0`;
        }
      },
    });
  }, [frames, springs]);
  useLayoutEffect(() => {
    const { up, ...others } = springs;
    const fresh = up.value < 0.05;
    up.target = key === undefined ? 0 : 1;
    if (key === undefined) setOpened(undefined);
    frames.wake();
    if (key === undefined || !fresh) return;
    // It opens at its tile instead of flying there from the one before.
    return frames.settle(() => {
      for (const spring of Object.values(others)) spring.snap();
    });
  }, [frames, key, springs]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Other contents need another width.
  useLayoutEffect(() => frames.wake(), [frames, tools, open]);
  useLayoutEffect(() => {
    if (!focus || key === undefined) return;
    bar.current?.toggleAttribute('data-on', true);
    (row.current?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? row.current?.querySelector('button'))?.focus({ preventScroll: true });
  }, [focus, key]);

  if (!shown) return null;
  const { choices } = shown;
  return (
    <div ref={bar} part="menu" className="home-tools" role="toolbar" aria-label={shown.name} inert={!tools} data-more={open || undefined}>
      <div className="home-tools-more" ref={more} inert={!open}>
        {choices ? (
          <fieldset className="home-tools-list" aria-label={`Shown in ${shown.name}`}>
            {choices.options.map(({ key, label, checked, picture, pick }) => (
              <button key={key} type="button" aria-pressed={checked} onClick={pick}>
                {picture}
                <span>{label}</span>
                <IconCheck size={20} aria-hidden="true" />
              </button>
            ))}
          </fieldset>
        ) : null}
        {choices?.more}
      </div>
      <div className="home-tools-row" ref={row}>
        {shown.sizes.length > 1 ? (
          <fieldset className="home-sizes" aria-label="Size">
            <i ref={thumb} />
            {shown.sizes.map((size) => (
              <button key={size} type="button" aria-pressed={size === shown.size} onClick={() => onSize(size)}>
                {sizeNames[size]}
              </button>
            ))}
          </fieldset>
        ) : null}
        {choices ? (
          <button
            type="button"
            data-icon
            aria-expanded={open}
            aria-label={`Settings of ${shown.name}`}
            onClick={() => setOpened(open ? undefined : shown.key)}
          >
            <IconSettings size={20} aria-hidden="true" />
          </button>
        ) : null}
        <button type="button" data-icon aria-label={`Remove ${shown.name}`} onClick={onRemove}>
          <IconTrash size={20} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
