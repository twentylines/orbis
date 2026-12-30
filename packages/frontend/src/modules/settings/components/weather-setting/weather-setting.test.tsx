import type { WeatherPlace } from '@runtipi/common/schemas/weather';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cityOf, WeatherSetting } from './weather-setting';

const berlin = { name: 'Berlin', region: 'Germany', latitude: 52.52, longitude: 13.41, unit: 'celsius' } as const;
const state = vi.hoisted(() => ({ weather: null as WeatherPlace | null, zone: 'Europe/Berlin', commit: vi.fn(async () => undefined) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { weather: state.weather }, commit: state.commit }) }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ userSettings: { timeZone: state.zone } }) }));

const asked: string[] = [];
let answer: () => Response;
beforeEach(() => {
  asked.length = 0;
  state.weather = null;
  state.zone = 'Europe/Berlin';
  state.commit.mockClear();
  answer = () => Response.json([berlin]);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('fetch', async (url: string) => {
    asked.push(url);
    return answer();
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const show = () => {
  const view = render(
    <QueryClientProvider client={new QueryClient()}>
      <WeatherSetting />
    </QueryClientProvider>,
  );
  const fold = view.container.querySelector('details');
  if (fold) fold.open = true;
};

it('offers the city of the time zone and asks nobody before it is pressed', async () => {
  show();
  expect(asked).toEqual([]);
  fireEvent.click(screen.getByRole('button', { name: /Berlin/ }));
  await waitFor(() => expect(state.commit).toHaveBeenCalledWith({ weather: berlin }));
  expect(asked).toEqual(['/api/system/weather/places?name=Berlin&zone=Europe%2FBerlin']);
});

it('says so when places cannot be looked up', async () => {
  answer = () => new Response('', { status: 503 });
  show();
  fireEvent.click(screen.getByRole('button', { name: /Berlin/ }));
  expect(await screen.findByRole('status')).toHaveTextContent('Places cannot be looked up right now');
  expect(state.commit).not.toHaveBeenCalled();
});

it('finds a place by its name and keeps the unit somebody had', async () => {
  state.weather = { ...berlin, name: 'Boston', unit: 'fahrenheit' };
  show();
  fireEvent.change(screen.getByLabelText('City'), { target: { value: 'berl' } });
  fireEvent.click(await screen.findByRole('button', { name: /Germany/ }));
  expect(state.commit).toHaveBeenCalledWith({ weather: { ...berlin, unit: 'fahrenheit' } });
});

it('turns off', () => {
  state.weather = berlin;
  show();
  expect(screen.getByText('Berlin, Germany')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Turn off' }));
  expect(state.commit).toHaveBeenCalledWith({ weather: null });
});

it('knows which time zones are named after a city', () => {
  expect(cityOf('America/Argentina/Buenos_Aires')).toBe('Buenos Aires');
  for (const zone of ['UTC', 'Etc/GMT', 'Etc/UTC', '', undefined]) expect(cityOf(zone)).toBe('');
});
