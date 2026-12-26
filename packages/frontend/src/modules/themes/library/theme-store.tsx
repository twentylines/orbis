import { formatMessage } from '@runtipi/common/schemas/theme/messages';
import { starterId, starterTheme } from '@runtipi/common/schemas/theme/starter';
import { IconDots } from '@tabler/icons-react';
import { useEffect, useId, useRef, useState, type RefObject } from 'react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { choosesFolders, focusQuietly, OwnTheme, themeGuide } from './own-theme';
import { ThemePicture } from './theme-picture';
import { ThemePreview } from './theme-preview';
import {
  filesOfFolder,
  followNow,
  themeRequests,
  ThemeRefused,
  usable,
  useInstalledThemes,
  useShownTheme,
  useStoreThemes,
  useThemeChanges,
  type InstalledTheme,
  type Replacement,
  type SentTheme,
  type StoreTheme,
} from './themes-api';
import './themes.css';

type Author = string | InstalledTheme['author'];
const nameOf = (author: Author) => (typeof author === 'string' ? author : author?.name);
type Removal = { theme: InstalledTheme; open: boolean };
type Choice = [label: string, run: () => void];
type Exchange = { theme: SentTheme; installed: Replacement; open: boolean };

export function ThemeStore({ search = '' }: { search?: string }) {
  const id = useId();
  const { user } = useAppContext();
  const visible = useWindowVisible();
  const shown = useShownTheme();
  const installed = useInstalledThemes();
  const store = useStoreThemes();
  const { busy, problem, run, use, clear } = useThemeChanges();
  const [message, setMessage] = useState('');
  const [removal, setRemoval] = useState<Removal | null>(null);
  const [exchange, setExchange] = useState<Exchange | null>(null);
  /** Copies that came from here: the next version of a folder follows without a question. */
  const own = useRef(new Set<string>());
  const [making, setMaking] = useState(false);
  const [preview, setPreview] = useState<{ id: string; open: boolean } | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const mainButton = useRef<HTMLButtonElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const manage = user.operator && installed.data?.manage === true;
  const wanted = search.trim().toLowerCase();
  const matches = ({ name, author, description }: { name: string; author?: Author; description?: string }) =>
    [name, nameOf(author), description].some((text) => text?.toLowerCase().includes(wanted));
  const here = (installed.data?.themes ?? []).filter(matches);
  const there = (store.data?.themes ?? []).filter((theme) => !theme.installed && matches(theme));
  const change = async (name: string, action: () => Promise<unknown>, done: string) => {
    setMessage('');
    if (await run(name, action)) setMessage(done);
  };
  /** The buttons can be a long way below what they have to say. */
  const news = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (problem || message) news.current?.scrollIntoView({ block: 'nearest' });
  }, [problem, message]);
  const close = () => setRemoval((current) => current && { ...current, open: false });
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
    ...(manage && shown ? [['Create your own', () => startOwn(menuButton)] as Choice] : []),
    ...(manage ? [['Add from a file', () => picker.current?.click()] as Choice] : []),
    ...(manage && choosesFolders ? [['Add a folder', () => folder.current?.click()] as Choice] : []),
    ...(user.operator ? [['Refresh', refresh] as Choice] : []),
    ['How themes work', () => window.open(themeGuide, '_blank', 'noopener,noreferrer')],
  ];
  const keep = () => setExchange((current) => current && { ...current, open: false });
  const choicesFor =
    (theme: InstalledTheme, using: boolean) =>
    (menu: RefObject<HTMLButtonElement | null>): Choice[] => [
      ...(usable(theme) && !using
        ? [
            [
              busy === theme.id ? 'Loading…' : 'Use',
              () => {
                void use(theme).then((done) => done && closePreview());
              },
            ] as Choice,
          ]
        : []),
      ...(theme.update && manage
        ? [
            [
              busy === `update ${theme.id}` ? 'Updating…' : 'Update',
              () =>
                void change(
                  `update ${theme.id}`,
                  async () => {
                    await themeRequests.install(theme.id, theme.update);
                    if (using) await followNow();
                  },
                  `${theme.name} was updated.`,
                ),
            ] as Choice,
          ]
        : []),
      ...(theme.withdrawn && manage
        ? [['Allow again', () => void change(`allow ${theme.id}`, () => themeRequests.allow(theme.id), `${theme.name} can be used again.`)] as Choice]
        : []),
      ...(manage && theme.source === 'file' ? [['Download', () => void run('download', () => themeRequests.download(theme))] as Choice] : []),
      ...(manage
        ? [
            [
              'Remove',
              () => {
                anchor.current = menu.current;
                setMessage('');
                setRemoval({ theme, open: true });
              },
            ] as Choice,
          ]
        : []),
    ];
  const closePreview = () => setPreview((current) => current && { ...current, open: false });
  const show = (id: string, from: HTMLElement) => {
    opener.current = from;
    setMessage('');
    clear();
    setPreview({ id, open: true });
  };
  const install = (theme: StoreTheme) =>
    theme.newest ? (
      <Button
        type="button"
        intent="primary"
        disabled={busy !== null}
        onClick={() => void change(`install ${theme.id}`, () => themeRequests.install(theme.id, theme.newest), `${theme.name} was installed.`)}
      >
        {busy === `install ${theme.id}` ? 'Installing…' : 'Install'}
      </Button>
    ) : null;
  const previewed = installed.data?.themes.find(({ id }) => id === preview?.id) ?? store.data?.themes.find(({ id }) => id === preview?.id);
  const said = problem ? (
    <InlineFeedback>
      {problem.message}
      {problem.messages.length > 1 ? (
        <details className="theme-problems">
          <summary>All {problem.messages.length} findings</summary>
          <pre>{problem.messages.map(formatMessage).join('\n')}</pre>
        </details>
      ) : null}
    </InlineFeedback>
  ) : null;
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
          {preview?.open ? null : said}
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
            {here.map((theme) => {
              const using = shown?.id === theme.id;
              const reason = theme.withdrawn
                ? using
                  ? `Withdrawn. ${theme.withdrawn} Select “Use Default” to switch now.`
                  : `Switched off: ${theme.withdrawn}`
                : theme.problem;
              return (
                <Card key={theme.id} theme={theme} state={using ? 'In use' : usable(theme) ? 'Installed' : 'Off'} onOpen={show}>
                  {theme.update ? <p>{`Version ${theme.update.version} is ready.`}</p> : null}
                  {reason ? <p>{reason}</p> : null}
                  <ThemeActions choices={choicesFor(theme, using)} name={theme.name} disabled={busy !== null} />
                </Card>
              );
            })}
            {there.map((theme) => (
              <Card key={theme.id} theme={theme} onOpen={show}>
                {theme.problem ? <p>{theme.problem}</p> : null}
                {theme.newest ? <div className="theme-pack-actions">{install(theme)}</div> : null}
              </Card>
            ))}
          </div>
        ) : installed.isPending || (user.operator && store.isPending) || failed ? null : (
          <p className="theme-packs-empty">
            {wanted ? 'No themes match your search.' : store.data?.available ? 'No themes in the store yet.' : 'No themes are installed.'}
          </p>
        )}
      </div>
      {previewed && preview ? (
        <ThemePreview
          theme={previewed}
          open={visible && preview.open}
          onClose={closePreview}
          opener={opener}
          problem={said}
          action={
            'newest' in previewed ? (
              install(previewed)
            ) : (
              <MainAction choice={leads(choicesFor(previewed, shown?.id === previewed.id)(menuButton))} disabled={busy !== null} />
            )
          }
        />
      ) : null}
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
      <Dialog modal={false} open={visible && removal?.open === true} onOpenChange={(open) => (open ? undefined : close())}>
        {removal ? (
          <AnchoredDialogContent action anchor={anchor} size="sm" data-action-tint="warning">
            <DialogHeader>
              <DialogTitle>Remove {removal.theme.name}?</DialogTitle>
            </DialogHeader>
            <DialogDescription>Everybody who uses it gets the Default look.</DialogDescription>
            <ActionConfirmationChoices
              confirmLabel="Remove"
              cancelLabel="Cancel"
              onCancel={close}
              onConfirm={() => {
                close();
                const { theme } = removal;
                void change(
                  `remove ${theme.id}`,
                  async () => {
                    if (shown?.id === theme.id) {
                      const { returnToOrbis } = await import('../loader/theme-loader');
                      if (!(await returnToOrbis())) throw new Error('Nothing was removed.');
                    }
                    await themeRequests.remove(theme.id);
                  },
                  `${theme.name} was removed.`,
                );
              }}
            />
          </AnchoredDialogContent>
        ) : null}
      </Dialog>
    </section>
  );
}

function More({
  name,
  button,
  disabled,
  choices,
}: {
  name: string;
  button: RefObject<HTMLButtonElement | null>;
  disabled: boolean;
  choices: Choice[];
}) {
  return choices.length ? (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button ref={button} type="button" size="icon" className="more-button" aria-label={`More for ${name}`} disabled={disabled}>
          <IconDots size={16} />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {choices.map(([label, run]) => (
          <DropdownMenuItem key={label} onSelect={run}>
            {label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;
}

const leading = ['Use', 'Loading…', 'Update', 'Updating…', 'Allow again'];
const leads = ([first]: Choice[]) => (first && leading.includes(first[0]) ? first : undefined);
const MainAction = ({ choice, disabled }: { choice?: Choice; disabled: boolean }) =>
  choice ? (
    <Button type="button" intent="primary" disabled={disabled} onClick={choice[1]}>
      {choice[0]}
    </Button>
  ) : null;
/** What helps most is a button, and the rest waits behind it. */
function ThemeActions({
  choices,
  name,
  disabled,
}: {
  choices: (menu: RefObject<HTMLButtonElement | null>) => Choice[];
  name: string;
  disabled: boolean;
}) {
  const menu = useRef<HTMLButtonElement>(null);
  const all = choices(menu);
  const main = leads(all);
  return all.length ? (
    <div className="theme-pack-actions">
      <MainAction choice={main} disabled={disabled} />
      <More name={name} button={menu} disabled={disabled} choices={main ? all.slice(1) : all} />
    </div>
  ) : null;
}

function Card({
  theme,
  state,
  onOpen,
  children,
}: {
  theme: { id: string; name: string; description?: string; screenshots?: string[] };
  state?: string;
  onOpen: (id: string, from: HTMLElement) => void;
  children: React.ReactNode;
}) {
  const id = useId();
  const [picture] = theme.screenshots ?? [];
  return (
    <article className="theme-pack-card" aria-labelledby={id}>
      {picture ? <ThemePicture url={picture} /> : null}
      <div className="theme-pack-body">
        <div className="theme-pack-heading">
          <h3 id={id}>
            <button type="button" className="theme-pack-open" aria-haspopup="dialog" onClick={(event) => onOpen(theme.id, event.currentTarget)}>
              {theme.name}
            </button>
          </h3>
          {state ? <span>{state}</span> : null}
        </div>
        {theme.description ? <p>{theme.description}</p> : null}
        {children}
      </div>
    </article>
  );
}
