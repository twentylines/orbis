import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { sounds } from '@runtipi/common/schemas/theme/registry';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { SoundList, soundLabels } from './sound-settings';

const { sent, state } = vi.hoisted(() => ({
  sent: [] as [string, string | undefined][],
  state: { own: {} as object, refuse: '' },
}));
vi.mock('@/lib/dashboard-session-transport', () => ({
  dashboardFetch: async (url: string, init?: RequestInit) => {
    if (!init?.method) return Response.json({ sounds: state.own });
    sent.push([url, init.method]);
    return state.refuse ? Response.json({ message: state.refuse }, { status: 422 }) : Response.json({});
  },
}));
afterEach(() => {
  cleanup();
  sent.length = 0;
  state.own = {};
  state.refuse = '';
});
const show = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SoundList accountId={1} theme={{ name: 'Hills', sounds: { 'session.startup': '/startup' } }} />
    </QueryClientProvider>,
  );

test('every sound of the contract has a name', () => {
  expect(Object.keys(soundLabels).sort()).toEqual(Object.keys(sounds).sort());
  expect(new Set(Object.values(soundLabels)).size).toBe(Object.keys(sounds).length);
});

test('a file replaces the sound of the theme, and Reset brings it back', async () => {
  state.own = { 'session.startup': { name: 'tada.wav', seconds: 1, url: '/mine' } };
  show();
  await screen.findByText('tada.wav');
  fireEvent.click(screen.getByLabelText('Reset Startup'));
  expect(document.activeElement).toBe(screen.getByLabelText('Play Startup'));
  await waitFor(() => expect(sent).toEqual([['/api/themes/sounds/session.startup', 'DELETE']]));
  await waitFor(() => expect(screen.getByLabelText('Choose a file for Startup')).toHaveProperty('disabled', false));
  fireEvent.click(screen.getByLabelText('Choose a file for Startup'));
  fireEvent.change(screen.getByLabelText('Sound file'), { target: { files: [new File(['x'], 'new.mp3')] } });
  await waitFor(() => expect(sent.at(-1)).toEqual(['/api/themes/sounds/session.startup', 'PUT']));
});

test('a file the server refuses gives its reason', async () => {
  state.refuse = 'This sound is longer than 10 seconds.';
  show();
  await screen.findByText('Hills');
  expect(screen.queryByLabelText('Reset Startup')).toBeNull();
  await waitFor(() => expect(screen.getByLabelText('Choose a file for Startup')).toHaveProperty('disabled', false));
  fireEvent.click(screen.getByLabelText('Choose a file for Startup'));
  fireEvent.change(screen.getByLabelText('Sound file'), { target: { files: [new File(['x'], 'long.mp3')] } });
  await screen.findByText('This sound is longer than 10 seconds.');
});
