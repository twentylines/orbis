import { cleanup, render, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useRef } from 'react';
import { useDockBackHost } from '@/desktop/dock-back';
import { useDockSectionMenu } from '@/desktop/dock-sections';
import { settingsSections, type SettingsSection } from '../helpers/settings-catalogue';
import { SettingsWorkspace } from './settings-workspace';

beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(390);
  document.documentElement.style.fontSize = '16px';
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.documentElement.removeAttribute('style');
});

let offered: string[] = [];
function Bar() {
  const nav = useRef<HTMLElement>(null);
  useDockBackHost(nav, true);
  const { sections } = useDockSectionMenu(nav, '/settings', false);
  offered = sections?.items.filter(({ disabled }) => !disabled).map(({ id }) => id) ?? [];
  return <nav ref={nav} />;
}
function Settings({ targeted = false }: { targeted?: boolean }) {
  const [section, setSection] = useState<SettingsSection | null>(null);
  return (
    <div className="desktop-window-content">
      <SettingsWorkspace
        current={section ?? 'general'}
        browsing={!section}
        targeted={targeted}
        access={{ operator: true }}
        onBrowse={() => setSection(null)}
        onSection={setSection}
        onSetting={() => undefined}
        panels={Object.fromEntries(settingsSections.map(({ id }) => [id, <input key={id} aria-label={`Draft ${id}`} />])) as never}
      />
      <Bar />
    </div>
  );
}
const card = (view: ReturnType<typeof render>, label: string) =>
  within(view.container.querySelector('.settings-index') as HTMLElement)
    .getByText(label)
    .closest('button') as HTMLButtonElement;

test('opening a category on a phone moves the keyboard into it', () => {
  const view = render(<Settings />);
  const updates = card(view, 'Updates');
  updates.focus();
  updates.click();
  return vi.waitFor(() => {
    expect(document.activeElement?.id).toBe('settings-panel-updates');
    expect(document.activeElement?.getAttribute('aria-label')).toBe('Updates');
  });
});

test('a searched setting keeps the focus for its own field', async () => {
  const view = render(<Settings targeted />);
  card(view, 'Updates').click();
  await vi.waitFor(() => expect(view.getByLabelText('Draft updates')).toBeTruthy());
  expect(document.activeElement?.id).not.toBe('settings-panel-updates');
});

test('the bar never offers a category that cannot be opened', async () => {
  const view = render(<Settings />);
  expect(card(view, 'Time Machine').disabled).toBe(true);
  card(view, 'Updates').click();
  await vi.waitFor(() => expect(offered).toContain('updates'));
  expect(offered).not.toContain('time-machine');
});
