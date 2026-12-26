import { formatMessage } from '@runtipi/common/schemas/theme/messages';
import { IconDots } from '@tabler/icons-react';
import { useRef, useState, type RefObject } from 'react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { useWindowVisible } from '@/desktop/window-visibility';
import {
  followNow,
  themeRequests,
  usable,
  useInstalledThemes,
  useShownTheme,
  useStoreThemes,
  useThemeChanges,
  type InstalledTheme,
  type StoreTheme,
} from './themes-api';

export type Choice = [label: string, run: () => void];
export type AnyTheme = InstalledTheme | StoreTheme;
export const inStore = (theme: AnyTheme): theme is StoreTheme => 'newest' in theme;

/** What can be done with a theme, for its card and for its page. */
export function useThemeActions() {
  const visible = useWindowVisible();
  const shown = useShownTheme();
  const installed = useInstalledThemes();
  const store = useStoreThemes();
  const { busy, problem, run, use, install } = useThemeChanges();
  const [message, setMessage] = useState('');
  const [removal, setRemoval] = useState<{ theme: InstalledTheme; open: boolean } | null>(null);
  const anchor = useRef<HTMLButtonElement | null>(null);
  const manage = installed.data?.manage === true;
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
      () =>
        void change(
          `update ${theme.id}`,
          async () => {
            await themeRequests.install(theme.id, theme.update);
            if (using) await followNow();
          },
          `${theme.name} was updated.`,
        ),
    ];
  };
  const restFor = (theme: AnyTheme, menu: RefObject<HTMLButtonElement | null>): Choice[] =>
    inStore(theme) || !manage
      ? []
      : [
          ...(theme.source === 'file' ? [['Download', () => void run('download', () => themeRequests.download(theme))] as Choice] : []),
          [
            'Remove',
            () => {
              anchor.current = menu.current;
              setMessage('');
              setRemoval({ theme, open: true });
            },
          ],
        ];
  /** Why a theme cannot be used, or that a newer version waits. */
  const noticeFor = (theme: AnyTheme) => {
    if (inStore(theme)) return theme.problem;
    if (theme.withdrawn)
      return shown?.id === theme.id ? `Withdrawn. ${theme.withdrawn} Select “Use Default” to switch now.` : `Switched off: ${theme.withdrawn}`;
    return theme.problem ?? (theme.update && shown?.id === theme.id ? `Version ${theme.update.version} is ready.` : null);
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
        {choices.map(([label, run]) => (
          <DropdownMenuItem key={label} onSelect={run}>
            {label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  ) : null;
}
