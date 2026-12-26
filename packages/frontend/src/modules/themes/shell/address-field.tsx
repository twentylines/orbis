import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { useQuery } from '@tanstack/react-query';
import { IconChevronDown } from '@tabler/icons-react';
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { getInstalledAppsOptions } from '@/api-client/@tanstack/react-query.gen';
import { own, type TemplateHost } from '@/modules/widgets/template-view';
import { pageAddress } from '@/modules/widgets/template-actions';
import { pageAt } from '../workspace/page-registry';
import { usePlaceRows } from '../workspace/page-names';

/** What somebody has typed into the address of a window. Null shows where the window is. */
export type Typed = string | null;
const plain = (text: unknown) => String(text).trim().toLocaleLowerCase();
const nameOf = ({ title, detail }: WidgetRow) => (detail ? `${detail} › ${title}` : String(title));

/** Everything that can stand in the address: pages, their categories and apps. */
export function useAddresses(enabled: boolean): readonly WidgetRow[] {
  const installed = useQuery({ ...getInstalledAppsOptions(), enabled, staleTime: 15_000 }).data?.installed;
  const places = usePlaceRows();
  return useMemo(
    () => [
      ...places,
      ...(installed ?? [])
        .filter(({ info }) => info.available)
        .map(({ info }): WidgetRow => ({ id: `app:${info.urn}`, title: info.name, icon: info.urn })),
    ],
    [installed, places],
  );
}
/** What fits to the typed words, the best first. */
export function matching(rows: readonly WidgetRow[], typed: Typed): readonly WidgetRow[] {
  const words = plain(typed ?? '');
  if (!words) return rows;
  const rank = (row: WidgetRow) => {
    const [title, name, orbis] = [plain(row.title), plain(nameOf(row)), plain(row.orbis ?? '')];
    return title === words || name === words || orbis === words
      ? 0
      : title.startsWith(words) || orbis.startsWith(words)
        ? 1
        : name.includes(words) || orbis.includes(words)
          ? 2
          : 3;
  };
  return rows
    .map((row) => ({ row, at: rank(row) }))
    .filter(({ at }) => at < 3)
    .sort((left, right) => left.at - right.at)
    .map(({ row }) => row);
}
/** Where the typed words lead: an address of Orbis such as /settings, or the entry they name. */
export function placeOf(rows: readonly WidgetRow[], typed: Typed): { path: string } | { app: string } | null {
  const text = typed?.trim() ?? '';
  if (/^\/(?!\/)/.test(text)) {
    const { origin, pathname, search, hash } = new URL(text, window.location.origin);
    return origin === window.location.origin && pageAt(pathname) ? { path: pathname + search + hash } : null;
  }
  return text ? targetOf(matching(rows, text)[0]) : null;
}
function targetOf(row: WidgetRow | undefined): { path: string } | { app: string } | null {
  const id = String(row?.id ?? '');
  if (!row) return null;
  return id.startsWith('app:') ? { app: id.slice(4) } : { path: pageAddress(id.slice(5)) };
}

export function AddressField({
  shown,
  typed,
  type,
  rows,
  go,
  picture,
  classes,
}: {
  shown: string;
  typed: Typed;
  type: (typed: Typed) => void;
  rows: readonly WidgetRow[];
  go: (target: { path: string } | { app: string }) => void;
  picture: TemplateHost['picture'];
  classes: string[];
}) {
  const id = useId();
  const field = useRef<HTMLSpanElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(-1);
  const found = open ? matching(rows, typed) : [];
  const close = () => {
    setOpen(false);
    setAt(-1);
  };
  const leave = () => {
    close();
    type(null);
  };
  const take = (target: ReturnType<typeof placeOf>) => {
    if (!target) return;
    leave();
    go(target);
  };
  useLayoutEffect(() => {
    const [box, place] = [list.current, field.current?.getBoundingClientRect()];
    if (!open || !box || !place) return;
    const below = window.innerHeight - place.bottom;
    const up = below < 160 && place.top > below;
    Object.assign(box.style, {
      left: `${place.left}px`,
      width: `${place.width}px`,
      maxHeight: `${Math.min(320, (up ? place.top : below) - 8)}px`,
      ...(up ? { bottom: `${window.innerHeight - place.top}px` } : { top: `${place.bottom}px` }),
    });
  }, [open]);
  useLayoutEffect(() => {
    list.current?.children[at]?.scrollIntoView({ block: 'nearest' });
  }, [at]);
  useEffect(() => {
    if (!open) return;
    const outside = ({ target }: Event) => {
      if (target instanceof Node && !field.current?.contains(target) && !list.current?.contains(target)) close();
    };
    document.addEventListener('pointerdown', outside, true);
    window.addEventListener('resize', close);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      window.removeEventListener('resize', close);
    };
  });
  return (
    <span ref={field} className="address-field">
      <input
        ref={input}
        part="window.address.field"
        className="shell-field"
        role="combobox"
        aria-label="Address"
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        aria-activedescendant={open && at >= 0 ? `${id}-${at}` : undefined}
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
        value={typed ?? shown}
        {...own(classes)}
        onFocus={(event) => event.target.select()}
        onBlur={({ relatedTarget }) => {
          if (!field.current?.contains(relatedTarget) && !list.current?.contains(relatedTarget)) close();
        }}
        onChange={({ target }) => {
          type(target.value);
          setOpen(true);
          setAt(-1);
        }}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            const down = event.key === 'ArrowDown';
            if (open)
              setAt((before) =>
                found.length ? (before < 0 && !down ? found.length - 1 : (before + (down ? 1 : -1) + found.length) % found.length) : -1,
              );
            else setOpen(true);
          } else if (event.key === 'Enter') take(at >= 0 ? targetOf(found[at]) : placeOf(rows, typed));
          else if (event.key === 'Escape' && (open || typed !== null)) {
            event.stopPropagation();
            if (open) close();
            else type(null);
          } else return;
          event.preventDefault();
        }}
      />
      <button
        type="button"
        part="window.address.open"
        className="shell-control"
        tabIndex={-1}
        aria-label="Show places"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          input.current?.focus();
        }}
      >
        <IconChevronDown size={16} aria-hidden="true" />
      </button>
      {open && found.length
        ? createPortal(
            <div ref={list} id={id} role="listbox" aria-label="Places" part="menu" className="address-list">
              {found.map((row, place) => (
                // biome-ignore lint/a11y/useKeyWithClickEvents: The field has the keyboard.
                <div
                  key={String(row.id)}
                  id={`${id}-${place}`}
                  role="option"
                  tabIndex={-1}
                  aria-selected={place === at}
                  part="menu.item"
                  data-highlighted={place === at ? '' : undefined}
                  className="address-entry"
                  onPointerMove={() => setAt(place)}
                  onPointerDown={(event) => event.preventDefault()}
                  onClick={() => take(targetOf(row))}
                >
                  <span part="menu.item.icon" aria-hidden="true">
                    {picture?.(String(row.icon), '', [])}
                  </span>
                  <span part="menu.item.label">{nameOf(row)}</span>
                </div>
              ))}
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}
