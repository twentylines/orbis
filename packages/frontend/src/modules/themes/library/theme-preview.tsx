import { useRef, useState, type ReactNode, type RefObject } from 'react';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogSection, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { formatBytes } from '@/lib/format-bytes';
import { ThemePicture } from './theme-picture';
import type { InstalledTheme, StoreTheme } from './themes-api';

export function ThemePreview({
  theme,
  open,
  onClose,
  opener,
  problem,
  action,
}: {
  theme: InstalledTheme | StoreTheme;
  open: boolean;
  onClose: () => void;
  opener: RefObject<HTMLElement | null>;
  problem: ReactNode;
  action: ReactNode;
}) {
  const stored = 'newest' in theme;
  const newest = stored ? theme.newest : null;
  const author = typeof theme.author === 'string' ? theme.author : theme.author?.name;
  const bytes = stored ? newest?.bytes : theme.bytes;
  const notes = stored ? newest?.notes : theme.update?.notes;
  const facts = [
    ['Made by', author],
    ['Version', stored ? newest?.version : theme.version],
    ['Size', bytes && formatBytes(bytes)],
    ['Needs', newest && [newest.orbis && `Orbis ${newest.orbis}`, newest.engine && `theme engine ${newest.engine}`].filter(Boolean).join(', ')],
    ['Licence', theme.licence],
  ].filter(([, value]) => value);
  return (
    <Dialog open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogContent className="theme-preview" restoreFocusTo={opener}>
        <DialogHeader>
          <DialogTitle>{theme.name}</DialogTitle>
          <DialogDescription className={theme.description ? undefined : 'visually-hidden'}>
            {theme.description || 'A theme for Orbis.'}
          </DialogDescription>
        </DialogHeader>
        <DialogSection className="theme-preview-body">
          {theme.screenshots?.length ? <Pictures key={theme.id} name={theme.name} urls={theme.screenshots} /> : null}
          <dl className="theme-preview-facts">
            {facts.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>
          {notes ? (
            <div className="theme-preview-news">
              <h3>{stored ? 'What is new' : `New in ${theme.update?.version}`}</h3>
              <p>{notes}</p>
            </div>
          ) : null}
          {problem}
        </DialogSection>
        {action ? <DialogFooter>{action}</DialogFooter> : null}
      </DialogContent>
    </Dialog>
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
    <div className="theme-preview-pictures">
      <section
        ref={strip}
        className="theme-preview-strip"
        aria-label={`Pictures of ${name}`}
        onScrollEnd={({ currentTarget: { scrollLeft, clientWidth } }) => clientWidth && setCurrent(Math.round(scrollLeft / clientWidth))}
      >
        {urls.map((url) => (
          <ThemePicture key={url} url={url} />
        ))}
      </section>
      {urls.length > 1 ? (
        <div className="theme-preview-choices">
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
