import { formatBytes } from '@/lib/format-bytes';
import { formatMessage } from '@runtipi/common/schemas/theme/messages';
import { useId, useRef, useState, type MouseEvent } from 'react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { confirmationPointer, type ConfirmationPoint } from '@/components/ui/Dialog/anchor-position';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { useAppContext } from '@/context/app-context';
import { useWindowVisible } from '@/desktop/window-visibility';
import { ThemePicture } from './theme-picture';
import {
  followNow,
  themeRequests,
  usable,
  useInstalledThemes,
  useShownTheme,
  useStoreThemes,
  useThemeChanges,
  type InstalledTheme,
} from './themes-api';
import './themes.css';

type Author = string | InstalledTheme['author'];
const nameOf = (author: Author) => (typeof author === 'string' ? author : author?.name);
type Removal = { theme: InstalledTheme; point?: ConfirmationPoint; open: boolean };

export function ThemeStore({ search = '' }: { search?: string }) {
  const id = useId();
  const { user } = useAppContext();
  const visible = useWindowVisible();
  const shown = useShownTheme();
  const installed = useInstalledThemes();
  const store = useStoreThemes();
  const { busy, problem, run, use } = useThemeChanges();
  const [message, setMessage] = useState('');
  const [removal, setRemoval] = useState<Removal | null>(null);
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
  const close = () => setRemoval((current) => current && { ...current, open: false });
  const add = (file?: File) => {
    if (!file) return;
    setMessage('');
    void run('add', async () => {
      const { theme, withdrawn } = await themeRequests.add(file);
      if (shown) await followNow();
      setMessage(`${theme.name} ${theme.version} was added.${withdrawn ? ` It stays off: ${withdrawn}` : ''}`);
    });
  };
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
          {manage ? (
            <Button type="button" disabled={busy !== null} onClick={() => picker.current?.click()}>
              Add from a file
            </Button>
          ) : null}
          {user.operator ? (
            <Button
              type="button"
              disabled={busy !== null || installed.isFetching || store.isFetching}
              onClick={() => {
                void store.refresh().then(({ isError }) => {
                  if (isError) void installed.refetch();
                });
              }}
            >
              Refresh
            </Button>
          ) : null}
          {shown ? (
            <Button type="button" disabled={busy !== null} onClick={() => void use(null)}>
              Use Default
            </Button>
          ) : null}
          <input
            ref={picker}
            type="file"
            accept=".orbis,.zip"
            aria-label="Theme file"
            hidden
            onChange={(event) => {
              add(event.target.files?.[0]);
              event.target.value = '';
            }}
          />
        </div>
        {problem ? (
          <InlineFeedback>
            {problem.message}
            {problem.messages.length > 1 ? (
              <details className="theme-problems">
                <summary>All {problem.messages.length} findings</summary>
                <pre>{problem.messages.map(formatMessage).join('\n')}</pre>
              </details>
            ) : null}
          </InlineFeedback>
        ) : null}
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
        <output className="theme-packs-message" aria-live="polite">
          {message}
        </output>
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
                <Card key={theme.id} theme={theme} state={using ? 'In use' : usable(theme) ? 'Installed' : 'Off'} version={theme.version}>
                  {theme.update ? <p>{`Version ${theme.update.version} is ready. ${theme.update.notes}`.trim()}</p> : null}
                  {reason ? <p>{reason}</p> : null}
                  <div className="theme-pack-actions">
                    {usable(theme) && !using ? (
                      <button type="button" disabled={busy !== null} onClick={() => void use(theme)}>
                        {busy === theme.id ? 'Loading…' : 'Use'}
                      </button>
                    ) : null}
                    {theme.update && manage ? (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() =>
                          void change(
                            `update ${theme.id}`,
                            async () => {
                              await themeRequests.install(theme.id, theme.update);
                              if (using) await followNow();
                            },
                            `${theme.name} was updated.`,
                          )
                        }
                      >
                        {busy === `update ${theme.id}` ? 'Updating…' : 'Update'}
                      </button>
                    ) : null}
                    {theme.withdrawn && manage ? (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={() => void change(`allow ${theme.id}`, () => themeRequests.allow(theme.id), `${theme.name} can be used again.`)}
                      >
                        Allow again
                      </button>
                    ) : null}
                    {manage ? (
                      <button
                        type="button"
                        disabled={busy !== null}
                        onClick={(event: MouseEvent<HTMLButtonElement>) => {
                          anchor.current = event.currentTarget;
                          setMessage('');
                          setRemoval({ theme, open: true, point: confirmationPointer(event, event.currentTarget) });
                        }}
                      >
                        Remove
                      </button>
                    ) : null}
                  </div>
                </Card>
              );
            })}
            {there.map((theme) => (
              <Card key={theme.id} theme={theme} state="In the store" version={theme.newest?.version}>
                {theme.newest ? (
                  <p>
                    {[
                      formatBytes(theme.newest.bytes),
                      `Needs theme engine ${theme.newest.engine}`,
                      theme.newest.orbis && `Orbis ${theme.newest.orbis}`,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                ) : null}
                {theme.problem ? <p>{theme.problem}</p> : null}
                {theme.newest ? (
                  <div className="theme-pack-actions">
                    <button
                      type="button"
                      disabled={busy !== null}
                      onClick={() =>
                        void change(`install ${theme.id}`, () => themeRequests.install(theme.id, theme.newest), `${theme.name} was installed.`)
                      }
                    >
                      {busy === `install ${theme.id}` ? 'Installing…' : 'Install'}
                    </button>
                  </div>
                ) : null}
              </Card>
            ))}
          </div>
        ) : installed.isPending || (user.operator && store.isPending) || failed ? null : (
          <p className="theme-packs-empty">
            {wanted ? 'No themes match your search.' : store.data?.available ? 'No themes in the store yet.' : 'No themes are installed.'}
          </p>
        )}
        <Button asChild>
          <a href="https://github.com/twentylines/orbis-themes#readme" target="_blank" rel="noopener noreferrer">
            Create your own
          </a>
        </Button>
      </div>
      <Dialog modal={false} open={visible && removal?.open === true} onOpenChange={(open) => (open ? undefined : close())}>
        {removal ? (
          <AnchoredDialogContent action anchor={anchor} point={removal.point} size="sm" data-action-tint="warning">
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

function Card({
  theme,
  state,
  version,
  children,
}: {
  theme: { id: string; name: string; author?: Author; description?: string; screenshots?: string[] };
  state: string;
  version?: string;
  children: React.ReactNode;
}) {
  const id = useId();
  const [picture] = theme.screenshots ?? [];
  return (
    <article className="theme-pack-card" aria-labelledby={id}>
      {picture ? <ThemePicture url={picture} /> : null}
      <div className="theme-pack-body">
        <div className="theme-pack-heading">
          <h3 id={id}>{theme.name}</h3>
          <span>{state}</span>
        </div>
        {theme.description ? <p>{theme.description}</p> : null}
        <p className="theme-pack-version">
          {[nameOf(theme.author) && `By ${nameOf(theme.author)}`, version && `Version ${version}`].filter(Boolean).join(' · ')}
        </p>
        {children}
      </div>
    </article>
  );
}
