import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import { Switch } from '@/components/ui/Switch';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { ThemeSoundEngine, createBrowserSoundTransport, type BrowserDecodedSound } from '@/modules/interface-theme/theme-sound-engine';
import type { ThemeFrameworkDocument } from '@runtipi/common/schemas/theme-framework-contract';
import type { FrameworkSettingValue, FrameworkSettingValues } from '@runtipi/common/schemas/theme-framework-preferences';
import type { FrameworkActionId } from '@runtipi/common/schemas/theme-framework-registry';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { frameworkAssetUrl } from './framework-layout-view';
import { FrameworkRenderer } from './framework-renderer';

const destinations = [
  { action: 'navigation.home', title: 'Home' },
  { action: 'navigation.apps', title: 'Apps' },
  { action: 'navigation.store', title: 'Store' },
  { action: 'navigation.monitor', title: 'Monitor' },
  { action: 'navigation.updates', title: 'Updates' },
  { action: 'navigation.settings', title: 'Settings' },
] as const;

function usePreviewSound(document: ThemeFrameworkDocument, audible: boolean) {
  const engine = useRef<ThemeSoundEngine<BrowserDecodedSound> | null>(null);
  const audibleSetting = useRef(audible);
  useEffect(() => {
    audibleSetting.current = audible;
    engine.current?.setPreferences(!audible, 0.25);
  }, [audible]);
  useEffect(() => {
    if (!document.sounds.some(({ asset, gain }) => asset && gain > 0)) return;
    const sound = new ThemeSoundEngine(async (asset, signal) => {
      const response = await fetch(frameworkAssetUrl(document, asset.id), {
        credentials: 'same-origin',
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });
      if (!response.ok || response.headers.get('Content-Type') !== asset.mime || response.headers.get('Content-Length') !== String(asset.bytes))
        throw new Error('Theme audio is unavailable');
      return response.arrayBuffer();
    }, createBrowserSoundTransport);
    sound.setTheme(document);
    sound.setPreferences(!audibleSetting.current, 0.25);
    engine.current = sound;
    const sync = () => {
      void sound.setVisible(!window.document.hidden);
    };
    sync();
    window.document.addEventListener('visibilitychange', sync);
    return () => {
      window.document.removeEventListener('visibilitychange', sync);
      sound.dispose();
      engine.current = null;
    };
  }, [document]);
  return engine;
}

const measurePreviewCore = (component: string, width: number, scale: number) => {
  const rows = component === 'shell.navigation' ? Math.ceil(destinations.length / Math.max(1, Math.floor((width + 6) / (88 * scale + 6)))) : 1;
  return { minWidth: Math.min(width, 44 * scale), height: rows * (Math.max(44, 22 * scale + 18) + 6) };
};

export default function FrameworkLayoutPreview({
  document,
  values,
  textScale,
  restoreFocusTo,
  onClose,
}: {
  document: ThemeFrameworkDocument;
  values: FrameworkSettingValues;
  textScale: number;
  restoreFocusTo: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
}) {
  const [route, setRoute] = useState('Home');
  const [panel, setPanel] = useState<'navigation' | 'session' | null>(null);
  const [previewMode, setPreviewMode] = useState<'light' | 'dark' | 'oled'>('light');
  const [draft, setDraft] = useState<FrameworkSettingValues>(values);
  const [audible, setAudible] = useState(false);
  const reducedMotion = useReducedMotion();
  const engine = usePreviewSound(document, audible);
  const anySound = document.sounds.some(({ asset, gain }) => asset && gain > 0);

  const action = useCallback(
    (id: FrameworkActionId) => {
      const next = destinations.find(({ action }) => action === id);
      if (next) {
        setRoute(next.title);
        setPanel(null);
        return;
      }
      switch (id) {
        case 'navigation.open':
          setPanel((current) => (current === 'navigation' ? null : 'navigation'));
          break;
        case 'session.open':
          setPanel((current) => (current === 'session' ? null : 'session'));
          break;
        case 'theme.recover':
          onClose();
          break;
      }
    },
    [onClose],
  );

  const bindings = useMemo(
    () => ({
      scopes: {} as const,
      onAction: action,
      onSetting: (key: string, value: FrameworkSettingValue) => {
        setDraft((current) => [...current.filter((item) => item.key !== key), { key, value }]);
      },
      renderCore: (node: { component: string }, variant: string) => {
        switch (node.component) {
          case 'shell.system-bar':
            return <p className="framework-preview-core">Orbis</p>;
          case 'shell.navigation':
            return (
              <nav className="framework-preview-navigation" data-variant={variant} aria-label="Preview navigation">
                {destinations.map((item) => (
                  <button
                    key={item.action}
                    type="button"
                    data-framework-action={item.action}
                    aria-current={route === item.title ? 'page' : undefined}
                    onClick={() => action(item.action)}
                  >
                    {item.title}
                  </button>
                ))}
              </nav>
            );
          case 'shell.session':
            return (
              <button
                type="button"
                className="framework-preview-core-action"
                data-framework-action="session.open"
                onClick={() => action('session.open')}
              >
                Account
              </button>
            );
          case 'shell.workspace':
            return <p className="framework-preview-core">{route}</p>;
          case 'settings.recovery':
            return (
              <button type="button" className="framework-preview-core-action" onClick={() => action('theme.recover')}>
                Exit preview
              </button>
            );
          case 'layer.dialogs':
          case 'layer.notifications':
            return null;
          default:
            return null;
        }
      },
    }),
    [route, action],
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        presentation="scene"
        className="framework-preview-dialog"
        onCloseAutoFocus={(event) => {
          const opener = restoreFocusTo.current;
          if (!opener?.isConnected) return;
          event.preventDefault();
          opener.focus({ preventScroll: true });
        }}
      >
        <DialogHeader>
          <DialogTitle>Theme layout preview</DialogTitle>
        </DialogHeader>
        <div className="framework-preview-bar">
          <label>
            <span>Colour mode</span>
            <select
              className="form-select"
              value={previewMode}
              onChange={(event) => {
                const mode = event.target.value;
                if (mode === 'light' || mode === 'dark' || mode === 'oled') setPreviewMode(mode);
              }}
            >
              <option value="light">Light</option>
              <option value="dark">Dark</option>
              <option value="oled">OLED</option>
            </select>
          </label>
          {anySound ? <Switch label="Preview sounds" checked={audible} onCheckedChange={setAudible} /> : null}
        </div>
        <div
          className="framework-preview-body"
          onClickCapture={(event) => {
            const current = engine.current;
            if (!event.nativeEvent.isTrusted || !current || !audible) return;
            const source = event.target instanceof Element ? event.target.closest('[data-framework-action]') : null;
            const id = source?.getAttribute('data-framework-action');
            if (!id) return;
            const sound = destinations.some(({ action }) => action === id) ? 'navigation.change' : 'control.activate';
            void current.unlock().then((ready) => {
              if (ready) void current.emit(sound);
            });
          }}
        >
          <FrameworkRenderer
            document={document}
            values={draft}
            mode={previewMode}
            textScale={textScale}
            reducedMotion={Boolean(reducedMotion)}
            measureCore={measurePreviewCore}
            bindings={bindings}
            className="framework-preview-workspace"
            pending={<output className="framework-preview-fallback">Preparing theme layout…</output>}
            fallback={
              <div className="framework-preview-fallback">
                <output>Theme layout unavailable.</output>
                <Button type="button" onClick={onClose}>
                  Back to Customise
                </Button>
              </div>
            }
          />
          {panel === 'navigation' ? (
            <nav className="framework-preview-panel" aria-label="Workspace navigation">
              {destinations.map((item) => (
                <Button key={item.action} data-framework-action={item.action} onClick={() => action(item.action)}>
                  {item.title}
                </Button>
              ))}
            </nav>
          ) : panel === 'session' ? (
            <div className="framework-preview-panel">
              <p>Account controls stay available while a theme is active.</p>
              <Button onClick={() => setPanel(null)}>Close</Button>
            </div>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
