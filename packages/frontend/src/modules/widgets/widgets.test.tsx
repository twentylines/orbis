import { resolveTemplate } from '@runtipi/common/schemas/template-view';
import { checkFolder } from '@runtipi/common/schemas/theme/check';
import type { WidgetReading } from '@runtipi/common/schemas/widgets';
import { widgetTypes } from '@runtipi/common/schemas/widget-preview';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WindowVisibilityContext } from '@/desktop/window-visibility';
import { homeOrder } from './home-cards';
import { TemplateView } from './template-view';
import { combineReadings } from './widget-data';
import { readFolder } from './widget-files';
import { sourceSentence } from './widget-review';
import { Widget, widgetStyle } from './widget-view';

vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, username: 'Alex', operator: true }, userSettings: {} }) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { appearance: { timeFormat: '24h' } } }) }));
vi.mock('./template-actions', () => ({ useTemplateActions: () => ({ press: () => undefined, question: null }) }));

const reading = (change: Partial<WidgetReading> = {}): WidgetReading => ({
  state: 'ready',
  at: 1000,
  every: 5,
  values: { 'cpu.percent': 12 },
  lists: {},
  ...change,
});
const answered = (data: WidgetReading | null) => ({ data, error: null, isPending: false });
const waiting = { data: undefined, error: null, isPending: true };
const refused = (message: string, status: number, data?: WidgetReading) => ({
  data,
  error: Object.assign(new Error(message), { status }),
  isPending: false,
});

const manifest = {
  api: 1 as const,
  id: 'load',
  name: 'Load',
  version: '1.0.0',
  sizes: ['small' as const],
  data: ['cpu.percent' as const],
  screenshots: [],
  changes: [],
};
const content = {
  manifest,
  digest: 'a',
  css: '',
  types: widgetTypes(manifest),
  nodes: [{ type: 'element', tag: 'p', children: [{ type: 'text', text: ['Processor ', { value: 'cpu.percent' }] }] }],
};
let answer: () => Response;
const asked: string[] = [];
const times = (part: string) => asked.filter((url) => url.includes(part)).length;

beforeEach(() => {
  asked.length = 0;
  answer = () => Response.json(reading());
  vi.useFakeTimers({ shouldAdvanceTime: false });
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    asked.push(url);
    return url.includes('/widgets/own/') ? Response.json(content) : answer();
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pass = (milliseconds: number) => act(() => vi.advanceTimersByTimeAsync(milliseconds));
const page = (visible: boolean, children: ReactNode, client: QueryClient) => (
  <QueryClientProvider client={client}>
    <WindowVisibilityContext.Provider value={visible}>{children}</WindowVisibilityContext.Provider>
  </QueryClientProvider>
);
const two = (
  <>
    <Widget id="load" size="small" />
    <Widget id="load" size="small" />
  </>
);

test('widgets share one request per turn, and nothing is asked while nobody looks', async () => {
  const client = new QueryClient();
  const view = render(page(true, two, client));
  await pass(50);
  expect(screen.getAllByText('Processor 12%')).toHaveLength(2);
  expect(times('/sources/system')).toBe(1);
  await pass(15_000);
  expect(times('/sources/system')).toBe(4);
  view.rerender(page(false, two, client));
  await pass(600_000);
  expect(times('/sources/system')).toBe(4);
  view.rerender(page(true, two, client));
  await pass(50);
  expect(times('/sources/system')).toBe(5);
  view.unmount();
  await pass(600_000);
  expect(times('/sources/system')).toBe(5);
});

test('a widget keeps its last values and says why they are old', async () => {
  render(page(true, <Widget id="load" size="small" />, new QueryClient()));
  await pass(50);
  answer = () => Response.json({ message: 'The server is busy. Try again.' }, { status: 503 });
  await pass(5_000);
  expect(screen.getByText('Processor 12%')).toBeTruthy();
  expect(screen.getByText(/The server is busy\. Try again\.$/)).toBeTruthy();
});

test('a widget without any answer names itself and the reason', async () => {
  answer = () => Response.json(reading({ state: 'unavailable', values: {}, reason: 'Claude Code and Codex are not installed here.' }));
  render(page(true, <Widget id="load" size="small" />, new QueryClient()));
  await pass(50);
  expect(screen.getByRole('heading', { name: 'Load' })).toBeTruthy();
  expect(screen.getByText('Claude Code and Codex are not installed here.')).toBeTruthy();
});

test('several sources are as good as the worst one that matters', () => {
  const failed = reading({ state: 'failed', values: {}, reason: 'No answer.' });
  const absent = reading({ state: 'unavailable', values: {}, reason: 'Not here.' });
  expect(combineReadings([])).toMatchObject({ state: 'ready' });
  expect(combineReadings([waiting])).toMatchObject({ state: 'loading' });
  expect(combineReadings([answered(null)])).toMatchObject({ state: 'ready' });
  expect(combineReadings([answered(reading()), waiting])).toMatchObject({ state: 'ready', values: { 'cpu.percent': 12 } });
  expect(combineReadings([answered(failed)])).toMatchObject({ state: 'failed', reason: 'No answer.' });
  expect(combineReadings([answered(reading()), answered(failed)])).toMatchObject({ state: 'stale', reason: 'No answer.' });
  expect(combineReadings([answered(reading()), answered(absent)])).toMatchObject({ state: 'ready' });
  expect(combineReadings([answered(absent)])).toMatchObject({ state: 'unavailable', reason: 'Not here.' });
  expect(combineReadings([refused('Only operators can see this.', 403)])).toMatchObject({ state: 'unavailable' });
  expect(combineReadings([refused('No answer.', 502, reading())])).toMatchObject({ state: 'stale', at: 1000, values: { 'cpu.percent': 12 } });
});

test('cards that older versions know keep their own order around the widgets', () => {
  const placed = ['one', 'two'].map((key) => ({ key, widget: 'clock', size: 'small' as const }));
  expect(homeOrder(['activity', 'storage'], placed)).toEqual(['activity', 'storage', 'w:one', 'w:two']);
  expect(homeOrder(['activity', 'storage'], placed, ['w:two', 'activity', 'w:gone', 'w:one', 'storage'])).toEqual([
    'w:two',
    'activity',
    'w:one',
    'storage',
  ]);
  expect(homeOrder(['storage', 'activity'], placed, ['w:two', 'activity', 'w:one', 'storage'])).toEqual(['w:two', 'storage', 'w:one', 'activity']);
});

test('a draft wears its own styles and pictures, not those of the widget in use', () => {
  const css =
    '[data-widget="load"] .a{background:url("orbis-asset:assets/a.png")}[data-widget="load"] .b{background:url("orbis-asset:assets/no.png")}';
  const style = widgetStyle({ css, manifest }, 'load:draft', (path) => (path === 'assets/a.png' ? 'blob:a' : undefined));
  expect(style).toBe('[data-widget="load:draft"] .a{background:url("blob:a")}[data-widget="load:draft"] .b{background:url("")}');
});

test('the styles the checker writes meet the classes the renderer writes', () => {
  const folder = {
    'widget.json': JSON.stringify(manifest),
    'template.html': '<p class="big">x</p>',
    'widget.css': '.big { color: var(--theme-ink); }',
  };
  const { css, templates } = checkFolder(new Map(Object.entries(folder).map(([name, text]) => [name, new TextEncoder().encode(text)])));
  const nodes = resolveTemplate(templates.widget ?? [], { values: {}, lists: {}, types: { values: {}, lists: {} } }, String);
  const { container } = render(
    <div data-widget="load">
      <TemplateView nodes={nodes} host={{ asset: () => undefined, press: () => undefined }} />
    </div>,
  );
  const selector = css.split('{')[0] ?? '';
  expect(container.ownerDocument.querySelector(selector)?.textContent).toBe('x');
});

test('text stays text, and a button that cannot do anything is not drawn', () => {
  const text = [{ type: 'text' as const, text: '<b>bold</b>' }];
  const { container } = render(
    <TemplateView
      nodes={[
        { type: 'element', tag: 'p', classes: [], children: text },
        { type: 'part', name: 'button', classes: [], children: text, press: { action: 'open-page', target: 'store' } },
        { type: 'part', name: 'button', classes: [], children: text, press: { action: 'move-window' } },
      ]}
      host={{ asset: () => undefined, press: ({ action }) => (action === 'open-page' ? () => undefined : undefined) }}
    />,
  );
  expect(container.querySelector('b')).toBeNull();
  expect(screen.getAllByRole('button')).toHaveLength(1);
});

const file = (path: string, text = 'x') =>
  Object.defineProperty(new File([text], path.split('/').at(-1) ?? ''), 'webkitRelativePath', { value: path });
test('a folder is read without its own name and without files of the system', async () => {
  const files = await readFolder([file('mine/widget.json', '{}'), file('mine/assets/a.png'), file('mine/.DS_Store'), file('mine/assets/Thumbs.db')]);
  expect([...files.keys()]).toEqual(['widget.json', 'assets/a.png']);
  await expect(readFolder([file('mine/template.html')])).rejects.toThrow('This folder has no widget.json. Choose the folder that holds it.');
  await expect(readFolder([file('mine/widget.json'), file('mine/assets/a.png', 'x'.repeat(4 * 1024 * 1024 + 1))])).rejects.toThrow(
    'larger than 4 MB',
  );
});

test('the approval says where Orbis will ask and what it sends', () => {
  const shared = { changed: true, secretKept: false };
  expect(sourceSentence({ ...shared, address: 'https://api.example.com/rate', every: 60, secret: { label: 'API key', header: 'X-Key' } })).toBe(
    'While somebody looks at it, Orbis reads https://api.example.com/rate at most every minute and sends your API key there.',
  );
  expect(sourceSentence({ ...shared, app: 'demo', path: '/price', every: 7200 }, 'Demo')).toBe(
    'While somebody looks at it, Orbis reads /price of Demo at most every 2 hours.',
  );
});
