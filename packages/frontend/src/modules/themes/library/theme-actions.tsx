import { formatMessage } from '@runtipi/common/schemas/theme/messages';
import type { ThemeIssue } from '@runtipi/common/schemas/theme/publishing';
import { IconDots } from '@tabler/icons-react';
import { Suspense, useRef, useState, type RefObject } from 'react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { useWindowVisible } from '@/desktop/window-visibility';
import { createLazy, useOpenedOnce } from '@/lib/lazy-component';
import {
  themeRequests,
  usable,
  useInstalledThemes,
  useShownTheme,
  useStoreThemes,
  useThemeChanges,
  useThemePublishing,
  type InstalledTheme,
  type StoreTheme,
} from './themes-api';

const publishDialog = createLazy(
  () => import('./theme-publish'),
  ({ PublishTheme }) => PublishTheme,
);
/** What opens a question says so, because the menu then stays open under it. */
export type Choice = [label: string, run: () => void, asks?: 'asks'];
export type AnyTheme = InstalledTheme | StoreTheme;
export const inStore = (theme: AnyTheme): theme is StoreTheme => 'newest' in theme;

const waits: Record<ThemeIssue['status'], (version: string) => string> = {
  waiting: (version) => `Version ${version} waits for the theme store.`,
  ready: (version) => `Version ${version} was checked and goes public soon.`,
  'needs-changes': (version) => `The theme store asks for changes in version ${version}.`,
  closed: (version) => `The theme store did not take version ${version}.`,
};

/** What can be done with a theme, for its card and for its page. */
export function useThemeActions() {
  const visible = useWindowVisible();
  const shown = useShownTheme();
  const installed = useInstalledThemes();
  const store = useStoreThemes();
  const { busy, problem, run, use, install, copy, update } = useThemeChanges();
  const [message, setMessage] = useState('');
  const [removal, setRemoval] = useState<{ theme: InstalledTheme; open: boolean } | null>(null);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const manage = installed.data?.manage === true;
  const publishing = useThemePublishing(manage).data;
  const [sharing, setSharing] = useState<{ id: string; name: string; way: 'publish' | 'withdraw'; open: boolean } | null>(null);
  const shared = useOpenedOnce(sharing !== null);
  const isPublic = (id: string) => publishing?.themes.some((one) => one.id === id && one.versions.some(({ withdrawn }) => !withdrawn));
  const share = ({ id, name }: AnyTheme, way: 'publish' | 'withdraw') => {
    setMessage('');
    setSharing({ id, name, way, open: true });
  };
  const close = () => setRemoval((current) => current && { ...current, open: false });
  const change = async (name: string, action: () => Promise<unknown>, done: string) => {
    setMessage('');
    if (await run(name, action)) setMessage(done);
  };
  const mainFor = (theme: AnyTheme): Choice | undefined => {
    const using = shown?.id === theme.id;
    const get = (offer: StoreTheme['newest'] | InstalledTheme['update']): Choice => [
      busy === `install ${theme.id}` ? 'Installing…' : 'Install',
      () => {
        setMessage('');
        void install(theme, offer);
      },
    ];
    if (inStore(theme)) return theme.newest ? get(theme.newest) : undefined;
    if (theme.withdrawn && manage)
      return ['Allow again', () => void change(`allow ${theme.id}`, () => themeRequests.allow(theme.id), `${theme.name} can be used again.`)];
    if (!using && usable(theme)) return get(manage ? theme.update : null);
    if (!theme.update || !manage) return undefined;
    return [
      busy === `update ${theme.id}` ? 'Updating…' : 'Update',
      () => void update(theme, using).then((done) => done && setMessage(`${theme.name} was updated.`)),
    ];
  };
  const review = (theme: AnyTheme): Choice[] => {
    const url = publishing?.sent.find(({ id, issue }) => id === theme.id && issue)?.issue?.url;
    return url ? [['View on GitHub', () => void window.open(url, '_blank', 'noopener,noreferrer')]] : [];
  };
  const withdrawal = (theme: AnyTheme): Choice[] => (isPublic(theme.id) ? [['Withdraw', () => share(theme, 'withdraw'), 'asks']] : []);
  const restFor = (theme: AnyTheme, menu: RefObject<HTMLButtonElement | null>): Choice[] =>
    manage
      ? inStore(theme)
        ? [...review(theme), ...withdrawal(theme)]
        : [
            ...(usable(theme)
              ? [
                  [
                    'Make an editable copy',
                    () => {
                      setMessage('');
                      void copy(theme, shown?.id === theme.id ? shown.scheme : null).then(
                        (done) => done && setMessage('Change its colours in Settings, under Customisation.'),
                      );
                    },
                  ] as Choice,
                ]
              : []),
            ...(theme.source === 'file' && publishing?.available ? [['Publish', () => share(theme, 'publish'), 'asks'] as Choice] : []),
            ...review(theme),
            ...withdrawal(theme),
            ...(theme.source === 'file' ? [['Download', () => void run('download', () => themeRequests.download(theme))] as Choice] : []),
            [
              'Remove',
              () => {
                anchor.current = menu.current;
                setMessage('');
                setRemoval({ theme, open: true });
              },
              'asks',
            ],
          ]
      : [];
  /** Why a theme cannot be used, or that a newer version waits. */
  const noticeFor = (theme: AnyTheme) => {
    if (inStore(theme)) return theme.problem;
    if (theme.withdrawn)
      return shown?.id === theme.id ? `Withdrawn. ${theme.withdrawn} Select “Use Default” to switch now.` : `Switched off: ${theme.withdrawn}`;
    if (theme.problem) return theme.problem;
    const asked = publishing?.waiting.find(({ id }) => id === theme.id);
    if (asked) return `${asked.by} asks to publish it.`;
    const sent = publishing?.sent.find(({ id, action }) => id === theme.id && action === 'publish');
    if (sent) return waits[sent.issue?.status ?? 'waiting'](sent.versions[0] ?? '');
    return theme.update && shown?.id === theme.id ? `Version ${theme.update.version} is ready.` : null;
  };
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
  const question = (
    <>
      <Dialog open={visible && removal?.open === true} onOpenChange={(open) => (open ? undefined : close())}>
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
      {shared && sharing ? (
        <Suspense>
          <publishDialog.Component
            {...sharing}
            open={visible && sharing.open}
            key={`${sharing.way} ${sharing.id}`}
            publishing={publishing}
            onClose={(done) => {
              if (done) setMessage(done);
              setSharing((current) => current && { ...current, open: false });
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
  return { installed, store, shown, manage, busy, run, use, change, problem, said, message, setMessage, mainFor, restFor, noticeFor, question };
}
export type ThemeActions = ReturnType<typeof useThemeActions>;

/** What helps most is a button, and the rest waits behind it. */
export function ThemeButtons({ theme, actions, lead = false }: { theme: AnyTheme; actions: ThemeActions; lead?: boolean }) {
  const menu = useRef<HTMLButtonElement>(null);
  const disabled = actions.busy !== null;
  const main = actions.mainFor(theme);
  const rest = actions.restFor(theme, menu);
  return main || rest.length ? (
    <div className="theme-pack-actions">
      {main ? (
        <Button type="button" intent={lead ? 'primary' : 'default'} disabled={disabled} onClick={main[1]}>
          {main[0]}
        </Button>
      ) : null}
      <More name={theme.name} button={menu} disabled={disabled} choices={rest} />
    </div>
  ) : null;
}

export function More({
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
        {choices.map(([label, run, asks]) => (
          <DropdownMenuItem asks={asks !== undefined} key={label} onSelect={run}>
            {label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;
}
