import { createContext, use, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';

const attribute = 'data-sheet-page';
/** A setting that is looked for asks the page it stands on to open. */
export const openSheetPage = 'orbis-open-sheet-page';

type Sheet = { open: string | null; alone: ReadonlySet<string>; changed: () => void };
const SheetContext = createContext<Sheet | null>(null);
export const SheetPages = SheetContext;

/** A part of a property sheet that stands under a tab of this name. Without a sheet it is always there. */
export function useSheetPage(name: string) {
  const sheet = use(SheetContext);
  const changed = sheet?.changed;
  // biome-ignore lint/correctness/useExhaustiveDependencies: The tabs are read again when this page is renamed.
  useLayoutEffect(() => {
    if (!changed) return;
    changed();
    return changed;
  }, [changed, name]);
  if (!sheet) return { alone: false };
  return {
    [attribute]: name,
    hidden: sheet.open !== null && sheet.open !== name,
    alone: sheet.open !== null && sheet.alone.has(name),
  };
}

/** The tabs a sheet needs for what stands on it, in the order of the page. */
export function useSheetPages(sheet: RefObject<HTMLElement | null>, wanted: boolean) {
  const [names, setNames] = useState<readonly string[]>([]);
  const [chosen, choose] = useState<string | null>(null);
  const [single, setSingle] = useState('');
  const waiting = useRef(false);
  const changed = useMemo(() => {
    const read = () => {
      waiting.current = false;
      const found = [...(sheet.current?.querySelectorAll(`[${attribute}]`) ?? [])].map((part) => part.getAttribute(attribute) ?? '');
      const next = [...new Set(found)];
      setNames((before) => (before.join('\n') === next.join('\n') ? before : next));
      setSingle(next.filter((name) => found.indexOf(name) === found.lastIndexOf(name)).join('\n'));
    };
    return () => {
      if (waiting.current) return;
      waiting.current = true;
      queueMicrotask(read);
    };
  }, [sheet]);
  const pages = wanted && names.length > 1 ? names : null;
  const open = pages ? (chosen && pages.includes(chosen) ? chosen : (pages[0] ?? null)) : null;
  useLayoutEffect(() => {
    const element = sheet.current;
    if (!element || !wanted) return;
    const show = (event: Event) => choose((event.target as Element).getAttribute(attribute));
    element.addEventListener(openSheetPage, show);
    return () => element.removeEventListener(openSheetPage, show);
  }, [sheet, wanted]);
  const context = useMemo(() => (wanted ? { open, alone: new Set(single.split('\n')), changed } : null), [wanted, open, single, changed]);
  return { pages, open, choose, context };
}
