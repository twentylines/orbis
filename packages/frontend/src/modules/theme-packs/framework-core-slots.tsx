import { createPortal } from 'react-dom';
import { createContext, useCallback, useContext, useState, type ReactNode } from 'react';
import { revealPageFocus } from '@/desktop/window-viewport';
import './framework-core-slots.css';

type Surface = 'system-bar' | 'navigation' | 'workspace';
type Destination = 'default' | 'theme';
type Slot = {
  host: HTMLElement;
  destinations: Record<Destination, HTMLDivElement | null>;
};
type Slots = Record<Surface, Slot>;
type MoveCapable = HTMLElement & { moveBefore?: (child: Node, anchor: Node | null) => void };

const CoreSlots = createContext<Slots | null>(null);

function makeSlots(): Slots | null {
  if (typeof document === 'undefined') return null;
  function makeSlot() {
    const host = document.createElement('div');
    host.className = 'framework-core-host';
    return { host, destinations: { default: null, theme: null } };
  }
  return { 'system-bar': makeSlot(), navigation: makeSlot(), workspace: makeSlot() };
}

function moveCoreHost(slot: Slot) {
  const { host, destinations } = slot;
  const target = (destinations.theme ?? destinations.default) as MoveCapable | null;
  if (!target || host.parentNode === target) return;
  const doc = host.ownerDocument;
  const active = doc.activeElement;
  const focus = active instanceof HTMLElement && host.contains(active) ? active : null;
  const textField = focus instanceof HTMLInputElement || focus instanceof HTMLTextAreaElement ? focus : null;
  const start = textField?.selectionStart;
  const end = textField?.selectionEnd;
  const direction = textField?.selectionDirection ?? undefined;
  if (destinations.theme) host.dataset.frameworkRelocated = 'true';
  // App-window frames live in the AppLauncherProvider portal. Relocating a shell
  // surface leaves those frames and their current documents in place.
  if (target.moveBefore && target.isConnected && host.isConnected) target.moveBefore(host, null);
  else target.append(host);
  if (focus?.isConnected && doc.activeElement !== focus) focus.focus({ preventScroll: true });
  if (textField?.isConnected && typeof start === 'number' && typeof end === 'number') textField.setSelectionRange(start, end, direction);
  if (focus?.isConnected && destinations.theme && focus.closest('#desktop-content')) revealPageFocus(focus);
}

function CoreMount({ surface, destination }: { surface: Surface; destination: Destination }) {
  const slots = useContext(CoreSlots);
  const mount = useCallback(
    (element: HTMLDivElement | null) => {
      if (!slots) return;
      const slot = slots[surface];
      slot.destinations[destination] = element;
      moveCoreHost(slot);
    },
    [slots, surface, destination],
  );
  return <div ref={mount} className="framework-core-mount" data-framework-core-placement={destination} />;
}

export function FrameworkCoreMount({ surface }: { surface: Surface }) {
  return <CoreMount surface={surface} destination="theme" />;
}

export function FrameworkCoreSlots({
  systemBar,
  workspace,
  navigation,
  theme,
}: {
  systemBar: ReactNode;
  workspace: ReactNode;
  navigation: ReactNode;
  theme: ReactNode;
}) {
  const [slots] = useState(makeSlots);
  if (!slots)
    return (
      <>
        {systemBar}
        {workspace}
        {navigation}
      </>
    );
  return (
    <CoreSlots.Provider value={slots}>
      <CoreMount surface="system-bar" destination="default" />
      <CoreMount surface="workspace" destination="default" />
      <CoreMount surface="navigation" destination="default" />
      {createPortal(systemBar, slots['system-bar'].host)}
      {createPortal(workspace, slots.workspace.host)}
      {createPortal(navigation, slots.navigation.host)}
      {theme}
    </CoreSlots.Provider>
  );
}
