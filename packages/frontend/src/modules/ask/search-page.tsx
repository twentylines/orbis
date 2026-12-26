import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { commandSearchEvent, openCommandSearch } from '@/desktop/command-search-event';
import { usePageFrame } from '@/desktop/page-frame';
import { usePageArrangement, type PageModule } from '@/desktop/page-modules';
import { useWindowVisible } from '@/desktop/window-visibility';
import { isComposingInput } from '@/lib/keyboard-input';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { UninstallDialog } from '@/modules/app/components/dialogs/uninstall-dialog/uninstall-dialog';
import { placeName, usePlaceRows, useWindowNames } from '@/modules/themes/workspace/page-names';
import { pageAt, pageCategories } from '@/modules/themes/workspace/page-registry';
import { pageAddress } from '@/modules/widgets/template-actions';
import { openAssistant } from '../assistant/assistant-access';
import { rememberFirst } from '@/modules/themes/first-address';
import type { AskRow } from './ask-row';
import { searchSections } from './ask-sections';
import { Whole } from './ask-whole';
import { useAsk } from './use-ask';
import './ask.css';
import './ask-page.css';

/** The search as a page of its own, for themes with windows. In every other look the top bar answers. */
export default function SearchPage() {
  return usePageFrame() ? <SearchWindow /> : <ToTopBar />;
}

function ToTopBar() {
  const navigate = useNavigate();
  useEffect(() => {
    // The bar listens once the whole page is there.
    const timer = window.setTimeout(() => {
      openCommandSearch();
      rememberFirst();
      void navigate('/dashboard', { replace: true });
    });
    return () => window.clearTimeout(timer);
  }, [navigate]);
  return null;
}

const stay = () => undefined;
type Found = { key: string; label: string; detail?: string | undefined; picture: ReactNode; on?: boolean | undefined; run: () => void };

/** The page or category a row is about, such as "settings.security". Apps, commands and sums have pictures of their own. */
export function placeOfRow({ id, act }: Pick<AskRow, 'id' | 'act'>): string | undefined {
  if (!/^(?:\/|setting:|page:|value:|updates$)/.test(id)) return undefined;
  if (act.kind !== 'go') return id.startsWith('setting:') ? 'settings' : undefined;
  const url = new URL(act.path, window.location.origin);
  const page = pageAt(url.pathname);
  const category = page && pageCategories[page]?.current(url);
  return category ? `${page}.${category}` : page;
}

function SearchWindow() {
  const [params, setParams] = useSearchParams();
  const ask = useAsk({ open: useWindowVisible(), scope: 'all', onLeave: stay });
  const { text, write } = ask;
  const navigate = useNavigate();
  const arrangement = usePageArrangement('search');
  const names = useWindowNames();
  const places = usePlaceRows();
  const id = useId();
  const field = useRef<HTMLInputElement>(null);
  const nowhere = useRef<HTMLButtonElement>(null);
  const [marked, mark] = useState(0);

  const first = useRef(params.get('for'));
  // biome-ignore lint/correctness/useExhaustiveDependencies: The address only fills the line of a window that opens.
  useEffect(() => {
    if (first.current) write(first.current);
    first.current = null;
  }, []);
  const typed = text.trim();
  // A window that is loaded again shows the same results.
  useEffect(() => {
    if (first.current) return;
    const timer = window.setTimeout(() => setParams(typed ? { for: typed } : {}, { replace: true, preventScrollReset: true }), 400);
    return () => window.clearTimeout(timer);
  }, [typed, setParams]);
  useEffect(() => {
    const focus = () => {
      field.current?.focus({ preventScroll: true });
      field.current?.select();
    };
    focus();
    window.addEventListener(commandSearchEvent, focus);
    return () => window.removeEventListener(commandSearchEvent, focus);
  }, []);

  const draw = (name: string) => arrangement?.picture?.(name, '', []);
  const picture = (place: string) => draw(place.includes('.') ? place : `page.${place}`);
  const toOrbis = (detail?: string): Found => ({
    key: 'ask',
    label: typed ? `Ask Orbis: ${typed}` : 'Ask Orbis',
    detail,
    picture: picture('assistant') ?? <OrbisLogo size={21} plain />,
    run: () => openAssistant(typed, { now: Boolean(typed) }),
  });
  const rows = ask.rows.map((row, at): Found & { place?: string | undefined } => {
    const { act, control } = row;
    if (act.kind === 'ask') return toOrbis();
    const place = placeOfRow(row);
    return {
      key: row.id,
      place: row.id.startsWith('/') ? place : undefined,
      label: place && row.id.startsWith('/') ? placeName(names, place, row.label) : row.label,
      detail: [row.detail, control && (control.kind === 'switch' ? (control.on ? 'On' : 'Off') : control.on ? 'In use' : '')]
        .filter(Boolean)
        .join('. '),
      picture: (place && picture(place)) ?? row.icon,
      on: control?.on,
      run: act.kind === 'earlier' ? () => openAssistant() : () => ask.run(at),
    };
  });
  const wanted = typed.toLocaleLowerCase();
  // What only the theme calls so.
  const named = wanted
    ? places.flatMap(({ id: page, title, orbis, detail }): Found[] => {
        const place = String(page).slice(5);
        if (!orbis || !String(title).toLocaleLowerCase().includes(wanted) || rows.some((row) => row.place === place)) return [];
        return [
          {
            key: `named:${place}`,
            label: String(title),
            detail: detail ? String(detail) : 'Page',
            picture: picture(place),
            run: () => void navigate(pageAddress(place)),
          },
        ];
      })
    : [];
  const asksFirst = typed && ask.rows[0]?.act.kind === 'ask';
  const found: Found[] = [
    ...(asksFirst ? [...rows.slice(0, 1), ...named, ...rows.slice(1)] : [...named, ...rows]),
    ...(typed && ask.couldAsk ? [toOrbis('Set up an AI tool first')] : []),
  ];
  const at = Math.min(marked, Math.max(0, found.length - 1));

  const { doing } = ask;
  const call = usePageFrame()?.callFor;
  const ended = doing !== undefined && doing.stage !== 'asking' && doing.stage !== 'working';
  useEffect(() => {
    if (ended) call?.();
  }, [ended, call]);
  const keys = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isComposingInput(event.nativeEvent)) return;
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (step && found.length) mark((at + step + found.length) % found.length);
    else if (event.key === 'Enter') {
      // The words are not handed to an AI while something of this server may still fit them.
      if (!(ask.pending && found[at]?.key === 'ask' && !marked)) found[at]?.run();
    } else if (event.key === 'Escape' && text) {
      event.stopPropagation();
      write('');
    } else return;
    event.preventDefault();
  };
  const render: Record<(typeof searchSections)[number]['id'], () => ReactNode> = {
    question: () => (
      <input
        ref={field}
        type="search"
        part="search.field"
        className="form-control"
        role="combobox"
        aria-label="Search apps, pages and settings"
        aria-expanded={found.length > 0}
        aria-controls={`${id}-list`}
        aria-activedescendant={found.length ? `${id}-${at}` : undefined}
        aria-autocomplete="list"
        autoComplete="off"
        spellCheck={false}
        maxLength={200}
        value={text}
        onChange={({ target }) => {
          write(target.value);
          mark(0);
        }}
        onKeyDown={keys}
      />
    ),
    results: () => (
      <div className="ask-room">
        {doing && doing.stage !== 'asking' ? (
          <output part="notice" className="ask-done" data-level={doing.stage === 'failed' ? 'error' : doing.stage === 'unsure' ? 'warning' : 'info'}>
            <strong part="notice.title">{doing.label}</strong>
            <span part="notice.text">{doing.detail}</span>
          </output>
        ) : null}
        <div id={`${id}-list`} role="listbox" aria-label="Results" className="ask-found">
          {found.map(({ key, label, detail, picture: drawn, run }, index) => (
            <button
              key={key}
              id={`${id}-${index}`}
              type="button"
              role="option"
              part="list.item"
              tabIndex={-1}
              aria-selected={index === at}
              onClick={() => {
                mark(index);
                run();
              }}
            >
              <span part="list.item.icon" aria-hidden="true">
                {drawn}
              </span>
              <span part="list.item.label">{label}</span>
              {detail ? <span part="list.item.detail">{detail}</span> : null}
            </button>
          ))}
        </div>
        {found.length ? null : (
          <p part="empty" className="ask-hint">
            {ask.empty}
          </p>
        )}
      </div>
    ),
  };
  const modules = searchSections.map(({ id: name, label }): PageModule => ({ id: name, label, headed: true, available: true, render: render[name] }));
  const asking = (
    <>
      <ConfirmDialog
        title={doing?.label ?? ''}
        submitLabel={doing?.yes ?? ''}
        intent="primary"
        size="sm"
        isOpen={doing?.stage === 'asking'}
        onClose={ask.no}
        onConfirm={ask.yes}
      >
        {doing?.detail}
      </ConfirmDialog>
      {ask.removing ? <UninstallDialog anchor={nowhere} menuItem={nowhere} info={ask.removing} isOpen onClose={ask.removed} /> : null}
    </>
  );
  if (arrangement)
    return (
      <>
        <arrangement.View modules={modules} values={{ 'search.text': typed || undefined, 'search.count': found.length }} />
        {asking}
      </>
    );
  return (
    <Whole>
      {render.results()}
      {render.question()}
      {asking}
    </Whole>
  );
}
