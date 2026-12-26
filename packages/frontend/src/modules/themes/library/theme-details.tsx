import { IconArrowLeft } from '@tabler/icons-react';
import { useLayoutEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router';
import { useDockBack } from '@/desktop/dock-back';
import { DelayedRouteLoading } from '@/desktop/route-loading';
import { formatBytes } from '@/lib/format-bytes';
import { useStorePreview } from '@/modules/app/pages/store-preview-context';
import { storeReturnPath } from '@/modules/app/pages/store-preview-navigation';
import '@/modules/app/containers/app-workspace/app-workspace.css';
import { inStore, ThemeButtons, useThemeActions } from './theme-actions';
import { ThemePicture } from './theme-picture';
import './themes.css';

/** The page of one theme, laid out like the page of an app. */
export function ThemeDetails({ id }: { id: string }) {
  const navigate = useNavigate();
  const preview = useStorePreview();
  const location = useLocation();
  const back = preview?.closePath ?? storeReturnPath(location.state, location.search);
  const close = () => (preview ? preview.close() : void navigate(back));
  const docked = useDockBack(preview?.split ? null : 'Back to Store', close);
  const page = useRef<HTMLDivElement>(null);
  const split = preview?.split;
  useLayoutEffect(() => {
    if (split) return;
    for (let pane = page.current?.parentElement; pane; pane = pane.parentElement) pane.scrollTop = 0;
  }, [split]);
  const actions = useThemeActions();
  const { installed, store } = actions;
  const theme = installed.data?.themes.find((one) => one.id === id) ?? store.data?.themes.find((one) => one.id === id);
  const stored = theme && inStore(theme);
  const newest = stored ? theme.newest : null;
  const bytes = stored ? newest?.bytes : theme?.bytes;
  const needs = [newest?.orbis && `Orbis ${newest.orbis}`, newest?.engine && `Theme engine ${newest.engine}`].filter(Boolean).join(', ');
  const update = stored ? null : theme?.update;
  const notes = stored ? newest?.notes : update?.notes;
  const facts = theme
    ? [
        ['Version', stored ? newest?.version : theme.version],
        ['Author', typeof theme.author === 'string' ? theme.author : theme.author?.name],
        ['Size', bytes && formatBytes(bytes)],
        ['Needs', needs],
        ['Licence', theme.licence],
      ].filter(([, value]) => value)
    : [];
  const notice = theme && actions.noticeFor(theme);
  return (
    <div ref={page} className="app-workspace theme-details">
      {docked ? null : (
        <Link
          className="app-workspace-back"
          to={back}
          onClick={(event) => {
            if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            event.preventDefault();
            close();
          }}
        >
          <IconArrowLeft size={16} aria-hidden="true" />
          <span className="orbis-control-label">Store</span>
        </Link>
      )}
      {theme ? (
        <>
          <header className="app-workspace-identity">
            <h2>{theme.name}</h2>
            {theme.description ? <p>{theme.description}</p> : null}
            <div className="app-workspace-state">{actions.shown?.id === id ? 'In use' : stored ? 'Not installed' : 'Not in use'}</div>
          </header>
          <ThemeButtons theme={theme} actions={actions} lead />
          {actions.said}
          <output className="theme-packs-message" aria-live="polite">
            {actions.message}
          </output>
          {notice ? <p className="theme-details-text">{notice}</p> : null}
          {theme.screenshots?.length ? <Pictures key={id} name={theme.name} urls={theme.screenshots} /> : null}
          <dl className="app-workspace-facts">
            {facts.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {notes ? (
            <section className="theme-details-text">
              <h3>What’s new in {(newest ?? update)?.version}</h3>
              <p>{notes}</p>
            </section>
          ) : null}
          {actions.question}
        </>
      ) : installed.isPending || store.isLoading ? (
        <DelayedRouteLoading label="Loading theme…" />
      ) : (
        <p part="empty">This theme is not available. Go back to the Store to see the others.</p>
      )}
    </div>
  );
}

function Pictures({ name, urls }: { name: string; urls: string[] }) {
  const strip = useRef<HTMLElement>(null);
  const [current, setCurrent] = useState(0);
  const show = (index: number) => {
    setCurrent(index);
    if (strip.current) strip.current.scrollLeft = index * strip.current.clientWidth;
  };
  return (
    <div className="theme-gallery">
      <section
        ref={strip}
        className="theme-gallery-strip"
        aria-label={`Pictures of ${name}`}
        onScrollEnd={({ currentTarget: { scrollLeft, clientWidth } }) => clientWidth && setCurrent(Math.round(scrollLeft / clientWidth))}
      >
        {urls.map((url) => (
          <ThemePicture key={url} url={url} />
        ))}
      </section>
      {urls.length > 1 ? (
        <div className="theme-gallery-choices">
          {urls.map((url, index) => (
            <button key={url} type="button" aria-label={`Picture ${index + 1}`} aria-pressed={index === current} onClick={() => show(index)}>
              <ThemePicture url={url} />
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}
