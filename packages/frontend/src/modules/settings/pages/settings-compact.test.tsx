import { cleanup, fireEvent, render, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { useRef } from 'react';
import { PageFrameContext } from '@/desktop/page-frame';
import { PageArrangementsContext } from '@/desktop/page-modules';
import { useDockBackHost } from '@/desktop/dock-back';
import { useDockSectionMenu } from '@/desktop/dock-sections';
import { settingsSections, type SettingsSection } from '../helpers/settings-catalogue';
import { SettingsSearch, SettingsWorkspace } from './settings-workspace';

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
  expect(view.queryByText('Time Machine')).toBeNull();
  card(view, 'Updates').click();
  await vi.waitFor(() => expect(offered).toContain('updates'));
  expect(offered).not.toContain('time-machine');
});

test('a theme draws one category in its own window, and its overview is not there with it', () => {
  const draw = (name: string) => ({
    View: ({ modules, about }: { modules: readonly { id: string; render: () => unknown }[]; about?: string }) => (
      <div data-testid={name}>{about ? (modules.find(({ id }) => id === about)?.render() as never) : null}</div>
    ),
    shows: () => false,
  });
  const place = document.createElement('div');
  const frame = { wide: false, categories: 'windows' as const, only: 'security', inUse: () => true, place };
  const drawn = (whole: boolean) => (
    <PageFrameContext.Provider value={frame}>
      <PageArrangementsContext.Provider value={{ settings: draw('overview'), 'settings.security': draw('security') }}>
        <SettingsWorkspace
          current="security"
          whole={whole}
          access={{ operator: true }}
          onSection={() => undefined}
          onSetting={() => undefined}
          panels={Object.fromEntries(settingsSections.map(({ id }) => [id, <input key={id} aria-label={`Draft ${id}`} />])) as never}
        />
      </PageArrangementsContext.Provider>
    </PageFrameContext.Provider>
  );
  const view = render(drawn(false));
  expect(within(view.getByTestId('security')).getByLabelText('Draft security')).toBeTruthy();
  expect(view.getAllByLabelText('Draft security')).toHaveLength(1);
  expect(view.queryByTestId('overview')).toBeNull();
  view.rerender(drawn(true));
  expect(view.queryByTestId('security')).toBeNull();
  expect(view.getByLabelText('Draft security')).toBeTruthy();
});

test('pressing a result keeps the search until the click in a browser that does not focus buttons', () => {
  const chosen = vi.fn();
  const view = render(<SettingsSearch access={{ operator: true }} onSetting={chosen} />);
  const field = view.getByRole('searchbox', { name: 'Find a setting' });
  field.focus();
  fireEvent.change(field, { target: { value: 'server name' } });
  const result = view.getByRole('button', { name: /^Server name/ });
  expect(fireEvent.mouseDown(field)).toBe(true);
  expect(fireEvent.mouseDown(result.querySelector('strong') as HTMLElement)).toBe(false);
  fireEvent.click(result);
  expect(chosen).toHaveBeenCalledOnce();
});
