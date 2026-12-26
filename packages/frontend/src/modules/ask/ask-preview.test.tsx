import type { AssistantAction, AssistantApproval } from '@runtipi/common/schemas/assistant';
import { builtInPalettes, palettesFrom } from '@runtipi/common/schemas/colour-palette';
import type { LookChange, WallpaperView } from '@runtipi/common/schemas/look-change';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { AskChat } from './ask-chat';

vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, operator: true }, userSettings: {} }) }));
vi.mock('@/modules/widgets/template-actions', () => ({ useTemplateActions: () => ({ press: () => undefined, question: null }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
afterEach(cleanup);

const colours: NonNullable<LookChange['colours']> = {
  before: { name: 'Graphite', modes: builtInPalettes('graphite') },
  after: { name: 'Purple', modes: palettesFrom('#7c3aed') },
};
const wallpaper = (picture: string): WallpaperView => ({ picture, fit: 'cover', x: 50, y: 0, dim: 0, blur: 0 });
const show = (
  look: LookChange | undefined,
  over: Partial<AssistantAction> = {},
  changes: AssistantApproval['changes'] = [{ label: 'Colours', before: null, after: 'Purple', drawn: true }],
) => {
  const action = {
    type: 'action',
    id: 'a1',
    title: 'Change the look',
    details: [],
    destructive: false,
    state: 'waiting',
    at: 0,
    approval: {
      tool: 'change_colours',
      changes,
      access: { network: [], folders: [], addresses: [], complete: true },
      effects: { warnings: [] },
      look,
    },
    ...over,
  } as unknown as AssistantAction;
  render(
    <AskChat
      messages={[{ id: 'm1', role: 'assistant', at: 0, parts: [action], state: 'done' }]}
      queued={[]}
      running={false}
      onSend={vi.fn()}
      onReply={vi.fn()}
      onTakeBack={vi.fn()}
      from={99}
      deciding={new Set()}
      problem={undefined}
      nameOf={() => undefined}
      openerOf={() => undefined}
      onPage={vi.fn()}
      onDecide={vi.fn()}
      onClaim={vi.fn()}
      onAnswer={vi.fn()}
      reveal={vi.fn()}
    />,
  );
  return screen.getByRole('region', { name: 'Change the look' });
};

it('shows both palettes before and after instead of their values', () => {
  const card = show({ colours });
  expect(card.querySelectorAll('.look-tile')).toHaveLength(2);
  expect(card.querySelectorAll('.ask-change')).toHaveLength(14);
  expect(card.querySelector('.ask-diff')).toBeNull();
  expect(card.textContent).not.toContain('#');
  expect(screen.getByRole('button', { name: 'Apply: Change the look' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Cancel: Change the look' })).toBeTruthy();
});

it('draws the wallpaper that comes with new colours, and the greeting only without one', async () => {
  const [before, after] = [colours.before, colours.after];
  const pictures = (card: HTMLElement) => Array.from(card.querySelectorAll('.look-tile image'), (one) => one.getAttribute('href'));
  const card = show({ colours: { before, after: { ...after, wallpaper: { name: 'Pink', url: '/pink.webp' } } } });
  expect(pictures(card)).toEqual([]);
  await waitFor(() => expect(pictures(card)).toEqual(['/pink.webp', '/pink.webp']));
  expect(card.textContent).not.toContain('Good evening');
  cleanup();
  const plain = show({ colours: { before: { ...before, wallpaper: { name: 'Standard', url: '/sky.webp' } }, after } });
  expect(pictures(plain)).toEqual(['/sky.webp', '/sky.webp']);
  await waitFor(() => expect(pictures(plain)).toEqual([]));
  expect(plain.textContent).toContain('Good evening');
});

it('leaves out the mode that stays as it is', () => {
  const now = builtInPalettes('graphite');
  const card = show({
    colours: {
      before: { name: 'Graphite', modes: now },
      after: { name: 'Graphite (edited)', modes: { ...now, dark: { ...now.dark, accent: '#a78bfa' } } },
    },
  });
  expect(card.querySelector('.ask-palette')?.getAttribute('data-modes')).toBe('1');
  expect(card.querySelector('figcaption')?.textContent).toContain('Dark');
});

it('folds into one strip for each mode once it is applied', () => {
  const card = show({ colours }, { state: 'done' });
  expect(card.querySelector('.look-tile')).toBeNull();
  expect(screen.getAllByRole('img').map((one) => one.getAttribute('aria-label'))).toEqual(['Light', 'Dark']);
});

it('draws where a window goes, and says the rest in words', () => {
  const place = (x: number) => [{ app: 'jellyfin:store', name: 'Jellyfin', opens: 'window' as const, bounds: { x, y: 0, width: 960, height: 1080 } }];
  const card = show({ windows: { screen: { width: 1920, height: 1080 }, before: place(0), after: place(960) } }, {}, [
    { label: 'Jellyfin', before: null, after: 'Right', drawn: true },
    { label: 'Density', before: 'Compact', after: 'Comfortable' } as never,
  ]);
  expect(card.querySelector<HTMLElement>('[data-window="before"]')?.style.left).toBe('0%');
  expect(card.querySelector('.ask-beside')?.textContent).toMatch(/Left\s+to Right/);
  expect(card.querySelector('.ask-diff')?.textContent).toBe('DensityCompact to Comfortable');
});

it('shows the wallpaper of now and the new one', () => {
  const card = show({ wallpaper: { before: wallpaper('graphite'), after: wallpaper('ocean') } });
  expect(card.textContent).toContain('NowGraphite');
  expect(card.textContent).toContain('NewOcean');
});

it('keeps words and its own answers when nothing can be drawn', () => {
  const card = show(undefined, {}, [{ label: 'Colours', before: null, after: 'Purple', drawn: true }]);
  expect(card.textContent).toContain('Purple');
  expect(screen.getByRole('button', { name: 'Decline: Change the look' })).toBeTruthy();
});

it('folds the names of what a clean-up removes under its sentence', () => {
  const after = 'Removes 2 leftover parts of an earlier install. Your data stays.';
  const names = ['music_store-player-1', 'music_store-config-1'];
  const card = show(undefined, {}, [{ label: 'Clean-up', before: null, after, names }]);
  expect(card.textContent).not.toContain('music_store');
  const line = screen.getByRole('button', { name: after, expanded: false });
  fireEvent.click(line);
  expect(line.getAttribute('aria-expanded')).toBe('true');
  for (const name of names) expect(card.textContent).toContain(name);
  fireEvent.click(line);
  expect(card.textContent).not.toContain('music_store');
});

it('keeps sensitive access in sight and folds only the ordinary mappings', () => {
  const own = '${APP_DATA_DIR}/config:/config';
  const outside = '/srv/private:/data:ro';
  const escapedPath = '${APP_DATA_DIR}/../other:/escapedPath';
  const socket = '/var/run/docker.sock:/var/run/docker.sock';
  const access = {
    network: ['53:53', '53:53/udp', 'host', '127.0.0.1:8080:80'],
    folders: [own, outside, escapedPath, socket],
    addresses: [],
    complete: false,
    privileged: true,
  };
  const card = show(undefined, {
    approval: {
      changes: [],
      access,
      effects: { warnings: ['Orbis could not verify all network and folder access.'] },
    } as unknown as AssistantApproval,
  });
  const warnings = card.querySelector('.ask-access')?.querySelectorAll('strong') ?? [];
  const visible = Array.from(warnings)
    .map((element) => element.textContent)
    .join(' ');
  for (const risk of ['Host network', 'Privileged container', 'Docker socket', outside, escapedPath, socket]) expect(visible).toContain(risk);
  expect(card.textContent).toContain('Orbis could not verify');
  expect(card.textContent).toContain('Port 8080 on 127.0.0.1');
  expect(card.textContent).not.toContain(own);
  expect(card.textContent).not.toContain('53:53');
  fireEvent.click(screen.getByRole('button', { name: 'Port 53, for DNS', expanded: false }));
  expect(card.textContent).toContain('53:53/udp');
  fireEvent.click(screen.getByRole('button', { name: 'Its own app folder', expanded: false }));
  expect(card.textContent).toContain(own);
});

it('shows the reviewed local picture and its source beside the palettes', () => {
  const image = 'a'.repeat(64);
  const source = 'https://commons.wikimedia.org/wiki/Special:Redirect/page/42';
  const card = show({ colours, photo: { id: 'web-1', title: 'Autumn hills', author: 'Ada', licence: 'CC BY 4.0', source, image } });
  expect(card.querySelectorAll('.look-tile')).toHaveLength(2);
  expect(screen.getByAltText('Autumn hills').getAttribute('src')).toBe(`/api/desktop-preferences/wallpaper?version=${image}&refresh=0`);
  expect(card.textContent).toContain('Ada');
  expect(card.textContent).toContain('CC BY 4.0');
  expect(screen.getByRole('link', { name: 'Wikimedia Commons' }).getAttribute('href')).toBe(source);
});
