import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { desktopNavigation } from '@/desktop/navigation';
import { useDesktopPreferences, useDesktopDisplay } from '@/desktop/preferences';
import { useReducedMotion } from '@/desktop/motion-preferences';
import type { FrameworkNode, ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import type { FrameworkSettingValue } from '@runtipi/common/schemas/theme-framework-preferences';
import type { FrameworkActionId } from '@runtipi/common/schemas/theme-framework-registry';
import { useCallback, useLayoutEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import toast from 'react-hot-toast';
import { FrameworkCoreMount } from './framework-core-slots';
import { FrameworkRenderer } from './framework-renderer';
import { frameworkDefaultRequested, type FrameworkShellPalette } from './framework-shell-palette';
import { useFrameworkAppearance, type WorkspaceTheme } from './framework-workspace-appearance';
import { useLiveThemeSound } from './use-live-theme-sound';
import './framework-workspace.css';
import './framework-native-chrome.css';
import './framework-overlay-placement.css';

const placements = ['shell.system-bar', 'shell.navigation', 'shell.workspace'] as const;
const routes: Partial<Record<FrameworkActionId, string>> = {
  'navigation.home': '/dashboard',
  'navigation.apps': '/apps',
  'navigation.store': '/app-store',
  'navigation.monitor': '/monitor',
  'navigation.updates': '/updates',
  'navigation.settings': '/settings',
};

function workspaceLayout(document: ThemeFrameworkDocument): ThemeFrameworkDocument {
  return {
    ...document,
    layouts: document.layouts.map((layout) => {
      const nodes = layout.nodes;
      const missing = (id: string) => !nodes.some((node) => node.id === id);
      if (!missing('shell.system-bar') && !missing('shell.workspace')) return layout;
      const hostNode = (component: 'shell.system-bar' | 'shell.workspace'): FrameworkNode => ({
        kind: 'core',
        id: component,
        component,
        slot: component === 'shell.system-bar' ? 'shell.header' : 'shell.primary',
        placement: { kind: 'host' },
        anchor: 'viewport.safe',
        parent: null,
        order: 0,
      });
      const roots = [
        ...(missing('shell.system-bar') ? [hostNode('shell.system-bar')] : []),
        ...nodes.filter(({ parent }) => parent === null).sort((a, b) => a.order - b.order),
        ...(missing('shell.workspace') ? [hostNode('shell.workspace')] : []),
      ];
      return { ...layout, nodes: [...roots.map((node, order) => ({ ...node, order })), ...nodes.filter(({ parent }) => parent !== null)] };
    }),
  };
}

function measureWorkspaceCore(component: string, width: number, scale: number) {
  const name = component === 'shell.system-bar' ? '.desktop-system-bar' : component === 'shell.navigation' ? '.desktop-dock' : null;
  if (name) {
    const current = window.document.querySelector<HTMLElement>(name);
    const height = current?.offsetHeight || Math.max(64, 44 * scale);
    return { minWidth: 44, height };
  }
  const height = component === 'shell.workspace' ? Math.max(220, window.innerHeight * 0.67) : Math.max(46, 44 * scale);
  return { minWidth: Math.min(width, 44 * scale), height };
}

type Props = {
  theme: WorkspaceTheme;
  pending: boolean;
  onDefault: () => Promise<unknown>;
  onLogout: () => Promise<unknown>;
  onSetting: (key: string, value: FrameworkSettingValue) => void;
  onReady?: () => void;
  onPresentation: (palette: FrameworkShellPalette | null) => void;
};

export default function FrameworkWorkspace({
  accountId,
  onLogout,
  onReady,
}: {
  accountId: number;
  onLogout: Props['onLogout'];
  onReady?: () => void;
}) {
  const framework = useFrameworkAppearance(accountId, true);
  const { setFrameworkAppearance } = useDesktopPreferences();
  const theme = framework.appearance;
  const present = useCallback(
    (palette: FrameworkShellPalette | null) => setFrameworkAppearance(palette ? { mode: 'framework', palette } : { mode: 'default' }),
    [setFrameworkAppearance],
  );
  const mode = theme?.mode;
  useLayoutEffect(() => {
    if (framework.loading || mode === 'framework') return;
    setFrameworkAppearance(mode ? { mode } : null);
    onReady?.();
  }, [framework.loading, mode, onReady, setFrameworkAppearance]);
  useLayoutEffect(() => () => setFrameworkAppearance(null), [setFrameworkAppearance]);
  if (theme?.mode !== 'framework') return null;
  return (
    <AppliedWorkspace
      key={accountId}
      theme={theme}
      accountId={accountId}
      pending={framework.pending}
      onReady={onReady}
      onPresentation={present}
      onDefault={() => framework.change({ expectedRevision: theme.revision, selection: { kind: 'default' } })}
      onLogout={onLogout}
      onSetting={(key, value) => {
        if (!framework.pending) void framework.edit({ current: theme, key, value }).catch(() => toast.error('Theme setting could not be saved.'));
      }}
    />
  );
}

function AppliedWorkspace({ theme, accountId, pending, onDefault, onLogout, onSetting, onReady, onPresentation }: Props & { accountId: number }) {
  const { preferences, resolvedMode } = useDesktopDisplay();
  const reduced = useReducedMotion();
  const navigate = useNavigate();
  const [panel, setPanel] = useState<'navigation' | 'session' | 'recovery' | 'logout' | null>(null);
  const [status, setStatus] = useState('');
  const document = useMemo(() => workspaceLayout(theme.document), [theme.document]);
  const [presented, setPresented] = useState<ThemeFrameworkDocument | null>(null);
  const present = useCallback(
    (palette: FrameworkShellPalette | null) => {
      setPresented(palette ? theme.document : null);
      onPresentation(palette);
    },
    [onPresentation, theme.document],
  );
  useLiveThemeSound(theme.document, presented === theme.document, accountId);

  const open = useCallback((next: typeof panel) => {
    setStatus('');
    setPanel(next);
  }, []);
  useLayoutEffect(() => {
    const requestDefault = () => open('recovery');
    window.addEventListener(frameworkDefaultRequested, requestDefault);
    return () => window.removeEventListener(frameworkDefaultRequested, requestDefault);
  }, [open]);
  const onAction = useCallback(
    (action: FrameworkActionId) => {
      const path = routes[action];
      if (path) {
        open(null);
        void navigate(path);
      } else if (action === 'navigation.open') open('navigation');
      else if (action === 'session.open') open('session');
      else if (action === 'theme.recover') open('recovery');
    },
    [navigate, open],
  );

  const bindings = useMemo(
    () => ({
      scopes: {} as const,
      onAction,
      onSetting,
      renderCore: (node: { component: string }, variant: string) => {
        switch (node.component) {
          case 'shell.system-bar':
            return <FrameworkCoreMount surface="system-bar" />;
          case 'shell.navigation':
            return <FrameworkCoreMount surface="navigation" />;
          case 'shell.workspace':
            return <FrameworkCoreMount surface="workspace" />;
          case 'shell.session':
            return (
              <button type="button" className="framework-workspace-control" data-variant={variant} onClick={() => open('session')}>
                Account
              </button>
            );
          case 'settings.recovery':
            return (
              <button type="button" className="framework-workspace-control" onClick={() => open('recovery')}>
                Use Default
              </button>
            );
          default:
            return null;
        }
      },
    }),
    [onAction, onSetting, open],
  );

  return (
    <>
      <FrameworkRenderer
        document={document}
        values={theme.values}
        mode={resolvedMode === 'dark' && preferences.appearance.oledDark ? 'oled' : resolvedMode}
        textScale={preferences.appearance.textScale / 100}
        reducedMotion={Boolean(reduced)}
        measureCore={measureWorkspaceCore}
        requiredCore={placements}
        deferImages
        onReady={onReady}
        onPresentation={present}
        bindings={bindings}
        className="framework-workspace-projection"
        pending={null}
        fallback={
          <button className="framework-workspace-fallback" type="button" onClick={() => open('recovery')}>
            Use Default theme
          </button>
        }
      />
      <Dialog
        open={panel !== null}
        onOpenChange={(visible) => {
          if (!visible && !pending) open(null);
        }}
      >
        {panel ? (
          <DialogContent size="sm" presentation={panel === 'recovery' || panel === 'logout' ? 'confirmation' : 'dialog'} closeDisabled={pending}>
            <DialogHeader>
              <DialogTitle>
                {panel === 'navigation' ? 'Navigation' : panel === 'session' ? 'Account' : panel === 'logout' ? 'Sign out?' : 'Use Default theme?'}
              </DialogTitle>
            </DialogHeader>
            {panel === 'navigation' ? (
              <nav className="framework-workspace-navigation" aria-label="Navigation">
                {desktopNavigation.map(({ path, label }) => (
                  <Button
                    key={path}
                    onClick={() => {
                      open(null);
                      void navigate(path);
                    }}
                  >
                    {label}
                  </Button>
                ))}
              </nav>
            ) : null}
            {panel === 'session' ? (
              <DialogFooter>
                <Button onClick={() => open('logout')}>Sign out</Button>
              </DialogFooter>
            ) : null}
            {panel === 'recovery' || panel === 'logout' ? (
              <>
                <DialogDescription>{panel === 'recovery' ? 'Restore the built-in Orbis layout.' : 'End this Orbis session.'}</DialogDescription>
                {status ? <output>{status}</output> : null}
                <DialogFooter>
                  <Button type="button" disabled={pending} onClick={() => open(null)}>
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    intent="primary"
                    loading={pending}
                    onClick={() => {
                      setStatus('');
                      void (panel === 'recovery' ? onDefault() : onLogout()).catch((error: unknown) => {
                        setStatus(error instanceof Error ? error.message : 'The change could not be completed.');
                      });
                    }}
                  >
                    {panel === 'recovery' ? 'Use Default' : 'Sign out'}
                  </Button>
                </DialogFooter>
              </>
            ) : null}
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}
