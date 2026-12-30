import { starterId, starterTheme } from '@runtipi/common/schemas/theme/starter';
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { Link, useLocation } from 'react-router';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { useStorePreview } from '@/modules/app/pages/store-preview-context';
import { themePreviewLinkProps, themeUrn } from '@/modules/app/pages/store-preview-navigation';
import { choosesFolders, focusQuietly, OwnTheme, themeGuide } from './own-theme';
import { More, ThemeButtons, useThemeActions, type AnyTheme, type Choice, type ThemeActions } from './theme-actions';
import { ThemePicture } from './theme-picture';
import { filesOfFolder, followNow, themeRequests, ThemeRefused, type Replacement, type SentTheme } from './themes-api';
import './themes.css';

const nameOf = (author: AnyTheme['author']) => (typeof author === 'string' ? author : author?.name);
type Exchange = { theme: SentTheme; installed: Replacement; open: boolean };

export function ThemeStore({ search = '' }: { search?: string }) {
  const id = useId();
  const { user } = useAppContext();
  const visible = useWindowVisible();
  const actions = useThemeActions();
  const { installed, store, shown, manage, busy, problem, run, use, change, said, message, setMessage, question } = actions;
  const [exchange, setExchange] = useState<Exchange | null>(null);
  /** Copies that came from here: the next version of a folder follows without a question. */
  const own = useRef(new Set<string>());
  const [making, setMaking] = useState(false);
  const mainButton = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const wanted = search.trim().toLowerCase();
  const matches = ({ name, author, description }: AnyTheme) =>
    [name, nameOf(author), description].some((text) => text?.toLowerCase().includes(wanted));
  const here = (installed.data?.themes ?? []).filter(matches);
  const there = (store.data?.themes ?? []).filter((theme) => !theme.installed && matches(theme));
  /** The buttons can be a long way below what they have to say. */
  const news = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (problem || message) news.current?.scrollIntoView({ block: 'nearest' });
  }, [problem, message]);
  const add = (read: () => SentTheme, replace?: string) => {
    setMessage('');
    void run('add', async () => {
      const sent = read();
      const answer = await themeRequests.add(sent, replace).catch((error) => {
        if (!(error instanceof ThemeRefused && error.installed)) throw error;
        if (own.current.has(error.installed.digest)) return themeRequests.add(sent, error.installed.digest);
        setExchange({ theme: sent, installed: error.installed, open: true });
      });
      if (!answer) return;
      const { theme, withdrawn } = answer;
      own.current.add(theme.digest);
      if (shown?.id === theme.id) await followNow();
      setMessage(`${theme.name} ${theme.version} was added.${withdrawn ? ` It stays off: ${withdrawn}` : ''}`);
    });
  };
  const create = (name: string) => {
    const taken = [...(installed.data?.themes ?? []), ...(store.data?.themes ?? [])].map((theme) => theme.id);
    const made = starterId(name, taken);
    add(() => starterTheme(made, name));
  };
  const startOwn = (from: RefObject<HTMLButtonElement | null>) => {
    anchor.current = from.current;
    setMessage('');
    setMaking(true);
  };
  const refresh = () =>
    void store.refresh().then(({ isError }) => {
      if (isError) void installed.refetch();
    });
  const rest: Choice[] = [
    ...(manage && shown ? [['Create your own', () => startOwn(menuButton), 'asks'] as Choice] : []),
    ...(manage ? [['Add from a file', () => picker.current?.click()] as Choice] : []),
    ...(manage && choosesFolders ? [['Add a folder', () => folder.current?.click()] as Choice] : []),
    ...(user.operator ? [['Refresh', refresh] as Choice] : []),
    ['How themes work', () => window.open(themeGuide, '_blank', 'noopener,noreferrer')],
  ];
  const keep = () => setExchange((current) => current && { ...current, open: false });
  const failed =
    installed.data?.problem ??
    (installed.error ? 'The installed themes could not be read. Try again.' : null) ??
    store.data?.problem ??
    (store.error ? 'The theme store could not be read. Try again.' : null);

  return (
    <section className="theme-packs-section theme-packs-store" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`} className="visually-hidden">
        Themes
      </h2>
      <div className="theme-packs-content" aria-busy={busy !== null || installed.isPending || undefined}>
        <div className="theme-packs-toolbar">
          <span>{shown ? `Using ${shown.name}.` : 'Using Default.'}</span>
          {shown ? (
            <Button ref={mainButton} type="button" disabled={busy !== null} onClick={() => void use(null)}>
              Use Default
            </Button>
          ) : manage ? (
            <Button ref={mainButton} type="button" disabled={busy !== null} onClick={() => startOwn(mainButton)}>
              Create your own
            </Button>
          ) : null}
          <More name="themes" button={menuButton} disabled={busy !== null} choices={rest} />
          <input
            ref={picker}
            type="file"
            accept=".orbis,.zip"
            aria-label="Theme file"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = '';
              anchor.current = menuButton.current;
              if (file) add(() => file);
            }}
          />
          <input
            ref={folder}
            type="file"
            aria-label="Theme folder"
            hidden
            {...{ webkitdirectory: '' }}
            onChange={(event) => {
              const files = [...(event.target.files ?? [])];
              event.target.value = '';
              anchor.current = menuButton.current;
              if (files.length) add(() => filesOfFolder(files));
            }}
          />
        </div>
        <div ref={news} className="theme-packs-news">
          {said}
          <output className="theme-packs-message" aria-live="polite">
            {message}
          </output>
        </div>
        {failed ? (
          <InlineFeedback variant="warning" role="status">
            {failed}
            {installed.data?.problem && manage ? (
              <Button
                type="button"
                disabled={busy !== null}
                onClick={() => void change('repair', themeRequests.repair, 'The list of themes was repaired.')}
              >
                Repair
              </Button>
            ) : null}
          </InlineFeedback>
        ) : null}
        {here.length || there.length ? (
          <div className="theme-packs-grid">
            {[...here, ...there].map((theme) => (
              <Card key={theme.id} theme={theme} actions={actions} />
            ))}
          </div>
        ) : installed.isPending || (user.operator && store.isPending) || failed ? null : (
          <p className="theme-packs-empty">
            {wanted ? 'No themes match your search.' : store.data?.available ? 'No themes in the store yet.' : 'No themes are installed.'}
          </p>
        )}
      </div>
      <OwnTheme open={visible && making} setOpen={setMaking} anchor={anchor} onCreate={create} />
      <Dialog open={visible && exchange?.open === true} onOpenChange={(open) => (open ? undefined : keep())}>
        {exchange ? (
          <AnchoredDialogContent action anchor={anchor} size="sm" data-action-tint="warning" onCloseAutoFocus={focusQuietly(anchor)}>
            <DialogHeader>
              <DialogTitle>Replace {exchange.installed.name}?</DialogTitle>
            </DialogHeader>
            <DialogDescription>{`Version ${exchange.installed.version} is installed. Its files are replaced with yours.`}</DialogDescription>
            <ActionConfirmationChoices
              confirmLabel="Replace"
              cancelLabel="Cancel"
              onCancel={keep}
              onConfirm={() => {
                keep();
                add(() => exchange.theme, exchange.installed.digest);
              }}
            />
          </AnchoredDialogContent>
        ) : null}
      </Dialog>
      {question}
    </section>
  );
}

function Card({ theme, actions }: { theme: AnyTheme; actions: ThemeActions }) {
  const id = useId();
  const location = useLocation();
  const preview = useStorePreview();
  const visible = useWindowVisible();
  const [picture] = theme.screenshots ?? [];
  const notice = actions.noticeFor(theme);
  const selected = preview?.selectedUrn === themeUrn(theme.id);
  return (
    <article className="theme-pack-card" aria-labelledby={id}>
      <Link
        className="theme-pack-open"
        aria-labelledby={id}
        ref={visible ? preview?.onCardMount : undefined}
        {...themePreviewLinkProps(location, theme.id)}
        preventScrollReset
        data-store-app={visible ? themeUrn(theme.id) : undefined}
        aria-controls={preview?.split ? preview.previewId : undefined}
        aria-expanded={preview?.split ? selected : undefined}
      >
        {picture ? <ThemePicture url={picture} /> : null}
        <span className="theme-pack-body">
          <span className="theme-pack-heading">
            <h3 id={id}>{theme.name}</h3>
            {actions.shown?.id === theme.id ? <span>In use</span> : null}
          </span>
          {theme.description ? <p>{theme.description}</p> : null}
          {notice ? <p>{notice}</p> : null}
        </span>
      </Link>
      <ThemeButtons theme={theme} actions={actions} />
    </article>
  );
}
