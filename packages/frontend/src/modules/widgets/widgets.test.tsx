import { resolveTemplate } from '@runtipi/common/schemas/template-view';
import { checkFolder } from '@runtipi/common/schemas/theme/check';
import type { WidgetReading } from '@runtipi/common/schemas/widgets';
import { widgetTypes } from '@runtipi/common/schemas/widget-preview';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WindowVisibilityContext } from '@/desktop/window-visibility';
import { dateSpot } from './blocks';
import { homeOrder } from './home-cards';
import { TemplateView } from './template-view';
import { cachedPlaces, combineReadings, useWidgetPlace } from './widget-data';
import { decode, readFolder, starter } from './widget-files';
import { WidgetDraftPreview } from './widget-draft-preview';
import { WidgetLibrary } from './widget-library';
import { sharedFields, sourceSentence, WidgetReview } from './widget-review';
import { Widget, widgetStyle } from './widget-view';

vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 1, username: 'Alex', operator: true }, userSettings: {} }) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopPreferences: () => ({ preferences: { appearance: { timeFormat: '24h' } } }) }));
vi.mock('@/modules/themes/theme-frame', () => ({
  ThemeFrame: ({ name, children }: { name: string; children: ReactNode }) => <section aria-label={`In ${name}`}>{children}</section>,
}));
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
  engine: '1.0',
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
  approval: 'one',
  css: '',
  assets: [],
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
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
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
  expect(combineReadings([refused('Only operators can see this.', 403, reading())])).toMatchObject({ state: 'unavailable', values: {} });
  expect(combineReadings([refused('This widget is no longer there.', 404, reading())])).toMatchObject({ state: 'failed', values: {} });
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
  const text = [{ key: '0', type: 'text' as const, text: '<b>bold</b>' }];
  const { container } = render(
    <TemplateView
      nodes={[
        { key: '0', type: 'element', tag: 'p', classes: [], children: text },
        { key: '1', type: 'part', name: 'button', classes: [], children: text, press: { action: 'open-page', target: 'store' } },
        { key: '2', type: 'part', name: 'button', classes: [], children: text, press: { action: 'move-window' } },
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
  expect(sourceSentence({ address: 'https://api.example.com/rate', every: 60, secret: { label: 'API key', header: 'X-Key' } })).toBe(
    'While somebody looks at it, Orbis reads https://api.example.com/rate at most every minute and sends your API key there in the header "X-Key".',
  );
  expect(sourceSentence({ app: 'demo', path: '/price', every: 7200 }, { name: 'Demo', port: 8096 })).toBe(
    'While somebody looks at it, Orbis reads /price of Demo on port 8096 at most every 2 hours.',
  );
  // A letter that only looks like an "a" does not pass for one, and a key in the address is said to be there.
  const odd = sourceSentence({ address: 'https://\u0430pi.example.com', every: 60, secret: { label: 'Key', query: 'appid' } });
  expect(odd).toContain('https://xn--');
  expect(odd).toContain('as "appid" in the address. The service can write addresses into its logs.');
});

test('the approval names what leaves the answer by its real place, not by the name an author gave it', () => {
  expect(
    sharedFields({
      values: { harmless: { type: 'text', from: 'account.email' } },
      lists: { rows: { from: '', limit: 5, fields: { a: { type: 'number', from: 'price' }, b: { type: 'flag', from: 'paid' } } } },
    }),
  ).toEqual(['account.email (text)', 'Up to 5 entries of the answer, and of each price (a number), paid (yes or no)']);
});

const draft = (digest: string, address: string) => ({
  ok: true,
  messages: [],
  digest,
  from: 'ai',
  content: null,
  source: {
    address,
    every: 60,
    secret: { label: 'API key', header: 'X-Key' },
    values: { price: { type: 'number', from: 'data.price' } },
    lists: {},
    changed: true,
    secretKept: false,
  },
});
test('only the version somebody looked at can be approved, and a change meanwhile takes the secret out of the field', async () => {
  let current = draft('a'.repeat(64), 'https://one.example.com');
  const approved: unknown[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith('/approve')) return Response.json(current);
    approved.push(JSON.parse(String(init?.body)));
    return Response.json({ message: 'This draft was changed. Look at it again.' }, { status: 409 });
  });
  render(page(true, <WidgetReview id="load" onEdit={() => undefined} onDone={() => undefined} />, new QueryClient()));
  await pass(50);
  fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'my-secret' } });
  current = draft('b'.repeat(64), 'https://two.example.com');
  fireEvent.submit(document.querySelector('form') as HTMLFormElement);
  await pass(50);
  expect(approved).toEqual([{ digest: 'a'.repeat(64), secret: 'my-secret' }]);
  expect(screen.getByText(/reads https:\/\/one\.example\.com/)).toBeTruthy();
  expect(screen.getByText(/changed after you opened it\. What you entered was removed\./)).toBeTruthy();
  expect(screen.queryByLabelText('API key')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Use this widget' })).toBeNull();
  fireEvent.submit(document.querySelector('form') as HTMLFormElement);
  await pass(50);
  expect(approved).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Show new version' }));
  await pass(50);
  expect(screen.getByText(/reads https:\/\/two\.example\.com/)).toBeTruthy();
  expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('');
});

test('a secret that was typed for one app never goes to another one', async () => {
  const app = (urn: string, place: string) => ({ app: urn, name: 'Demo', place, port: 80 });
  const source = { ...draft('a', '').source, address: undefined, app: 'demo', path: '/x', apps: [app('demo:one', 'first')] };
  let current: object = { ...draft('a'.repeat(64), ''), source };
  const approved: unknown[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith('/approve')) return Response.json(current);
    approved.push(JSON.parse(String(init?.body)));
    return Response.json({ approved: true });
  });
  render(page(true, <WidgetReview id="load" onEdit={() => undefined} onDone={() => undefined} />, new QueryClient()));
  await pass(50);
  const type = () => fireEvent.change(screen.getByLabelText('API key'), { target: { value: 'my-secret' } });
  type();
  current = { ...current, source: { ...source, apps: [app('demo:two', 'second')] } };
  await pass(15_050);
  expect(screen.queryByLabelText('API key')).toBeNull();
  expect(screen.getByText(/This draft or its app was changed after you opened it\. What you entered was removed\./)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Show new version' }));
  await pass(50);
  expect((screen.getByLabelText('API key') as HTMLInputElement).value).toBe('');
  type();
  fireEvent.submit(document.querySelector('form') as HTMLFormElement);
  await pass(50);
  expect(approved).toEqual([{ digest: 'a'.repeat(64), app: 'demo:two', place: 'second', secret: 'my-secret' }]);
});

test('new readings never stand under the words of an older approval', async () => {
  const version = (approval: string, label: string) => ({
    ...content,
    approval,
    manifest: { ...manifest, data: [], source: { every: 60, values: {}, lists: {} } },
    types: { values: { 'own.price': 'number' }, lists: {} },
    nodes: [{ type: 'element', tag: 'p', children: [{ type: 'text', text: [label, { value: 'own.price' }] }] }],
  });
  let now = version('one', 'Euro ');
  let price = 1;
  const seen: string[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(String(input), 'http://orbis');
    if (!url.pathname.endsWith('/data')) return Response.json(now);
    if (url.searchParams.get('approval') !== now.approval) return Response.json({ message: 'This widget was changed.' }, { status: 409 });
    return Response.json({ reading: reading({ every: 60, values: { 'own.price': price } }) });
  });
  const { container } = render(page(true, <Widget id="load" size="small" />, new QueryClient()));
  const watch = new MutationObserver(() => seen.push(container.textContent ?? ''));
  watch.observe(container, { childList: true, characterData: true, subtree: true });
  await pass(50);
  expect(container.textContent).toContain('Euro 1');
  now = version('two', 'Cent ');
  price = 100;
  await pass(60_100);
  expect(container.textContent).toContain('Cent 100');
  expect(seen.join()).not.toMatch(/Euro 100|Cent 1(?!00)/);
  watch.disconnect();
});

test('the library keeps drafts apart from widgets in use, and leaves out those of Orbis', async () => {
  const version = { manifest: { ...manifest, name: 'Price' }, digest: 'a', ok: true };
  const library = async (widgets: unknown[]) => {
    answer = () => Response.json({ widgets, manage: true });
    render(page(true, <WidgetLibrary open onClose={() => undefined} />, new QueryClient()));
    await pass(50);
  };
  const builtin = { id: 'ai-usage', builtin: true, active: { ...version, manifest: { ...manifest, name: 'AI usage' } } };
  await library([builtin, { id: 'own', active: version }, { id: 'price', draft: { ...version, from: 'person', at: 1 } }]);
  expect(screen.getByRole('dialog', { name: 'Widgets' })).toBeTruthy();
  expect(screen.getAllByRole('heading', { level: 3 }).map(({ textContent }) => textContent)).toEqual(['Drafts', 'Widgets']);
  expect(within(screen.getByRole('region', { name: 'Widgets' })).getByRole('button', { name: 'Edit Price' })).toBeTruthy();
  expect(screen.queryByText('AI usage')).toBeNull();
  cleanup();
  await library([builtin]);
  expect(screen.getByText('There are no widgets of your own yet.')).toBeTruthy();
});

test('damaged entries in the storage of the browser are left out', () => {
  const store = (value: unknown) => localStorage.setItem('orbis-widget-places-v1:1', typeof value === 'string' ? value : JSON.stringify(value));
  const good = { key: 'one', widget: 'clock', size: 'small' };
  store({
    home: { widgets: [null, 4, { key: 'two' }, { ...good, size: 'huge' }, good], order: ['w:one', 3] },
    bar: { widgets: 'x' },
    attic: { widgets: [good] },
  });
  expect(cachedPlaces(1)).toEqual({ home: { widgets: [good] } });
  for (const broken of ['{', 'null', '[]', '7', { home: null }]) {
    store(broken);
    expect(Object.keys(cachedPlaces(1) ?? {})).toEqual([]);
  }
  localStorage.clear();
});

const place = (client: QueryClient) =>
  renderHook(() => useWidgetPlace('bar'), { wrapper: ({ children }: { children: ReactNode }) => page(true, children, client) });
const inBar = (...keys: string[]) => ({ widgets: keys.map((key) => ({ key, widget: 'load', size: 'bar' as const })) });

test('two windows do not overwrite each other, and changes that waited behind a refused one are refused too', async () => {
  let server = { content: inBar('a'), revision: 'r1' };
  const sent: { match: string | null; keys: string[] }[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== 'PUT')
      return String(input).endsWith('/places')
        ? Response.json({ places: { bar: server.content }, revisions: { bar: server.revision } })
        : Response.json(content);
    const match = new Headers(init.headers).get('If-Match');
    const body = JSON.parse(String(init.body));
    sent.push({ match, keys: body.widgets.map(({ key }: { key: string }) => key) });
    if (match !== `"${server.revision}"`) return Response.json({ message: 'Changed.' }, { status: 412 });
    server = { content: body, revision: `${server.revision}+` };
    return Response.json(server);
  });
  const { result } = place(new QueryClient());
  expect(result.current.ready).toBe(false);
  await pass(50);
  expect(result.current.ready).toBe(true);
  act(() => result.current.save.mutate(inBar('a', 'b')));
  act(() => result.current.save.mutate(inBar('a', 'b', 'c')));
  await pass(50);
  expect(sent.map(({ match }) => match)).toEqual(['"r1"', '"r1+"']);
  server = { content: inBar('x'), revision: 'other' };
  act(() => result.current.save.mutate(inBar('a', 'b')));
  act(() => result.current.save.mutate(inBar('a')));
  await pass(50);
  expect(sent).toHaveLength(3);
  expect(server.content).toEqual(inBar('x'));
  expect(result.current.content).toEqual(inBar('x'));
  expect(result.current.save.error?.message).toContain('changed in another window');
  act(() => result.current.save.mutate(inBar('x', 'y')));
  await pass(50);
  expect(server.content).toEqual(inBar('x', 'y'));
  expect(result.current.save.isError).toBe(false);
  localStorage.clear();
});

test('a change that waits behind a slow one never overwrites what another window saved meanwhile', async () => {
  let server = { content: inBar('a'), revision: 'r1' };
  let stall = true;
  const client = new QueryClient();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== 'PUT')
      return String(input).endsWith('/places')
        ? Response.json({ places: { bar: server.content }, revisions: { bar: server.revision } })
        : Response.json(content);
    if (stall) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      stall = false;
      return Response.json({ message: 'No answer in time.' }, { status: 504 });
    }
    if (new Headers(init.headers).get('If-Match') !== `"${server.revision}"`) return Response.json({ message: 'Changed.' }, { status: 412 });
    server = { content: JSON.parse(String(init.body)), revision: 'mine' };
    return Response.json(server);
  });
  const { result } = place(client);
  await pass(50);
  act(() => result.current.save.mutate(inBar('a', 'b')));
  act(() => result.current.save.mutate(inBar('a', 'b', 'c')));
  server = { content: inBar('x'), revision: 'other' };
  await act(() => client.invalidateQueries({ queryKey: ['widgets'] }));
  await pass(2000);
  expect(server.content).toEqual(inBar('x'));
  expect(result.current.content).toEqual(inBar('x'));
  expect(result.current.save.error?.message).toContain('changed in another window');
  localStorage.clear();
});

test('a widget that is folded away still says that it needs somebody, but never from old or refused numbers', async () => {
  const watched = {
    ...content,
    manifest: {
      ...manifest,
      attention: [
        {
          level: 'warn' as const,
          data: 'cpu.percent',
          test: 'above' as const,
          than: '90',
          not: false,
          text: ['Processor ', { value: 'cpu.percent' }],
        },
      ],
    },
  };
  let source = () => Response.json(reading({ values: { 'cpu.percent': 95 } }));
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith('/places')) return Response.json({ places: { bar: inBar('a') }, revisions: {} });
    return url.includes('/widgets/own/') ? Response.json(watched) : source();
  });
  const { result } = place(new QueryClient());
  const attention = () => result.current.placed[0]?.attention;
  await pass(50);
  expect(result.current.placed).toEqual([
    { key: 'a', widget: 'load', size: 'bar', name: 'Load', sizes: ['small'], attention: { level: 'warn', text: 'Processor 95%' } },
  ]);
  source = () => Response.json({ message: 'The server is busy.' }, { status: 503 });
  await pass(5_000);
  expect(attention()).toEqual({ level: 'none' });
  source = () => Response.json(reading({ values: { 'cpu.percent': 99 } }));
  await pass(5_000);
  expect(attention()).toEqual({ level: 'warn', text: 'Processor 99%' });
  source = () => Response.json(reading({ state: 'stale', reason: 'No answer.', values: { 'cpu.percent': 99 } }));
  await pass(5_000);
  expect(attention()).toEqual({ level: 'none' });
  localStorage.clear();
});

test('pictures are read with the sign-in of the dashboard and shown from memory', async () => {
  const pictures: RequestInit[] = [];
  const made = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:picture');
  const gone = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/files/a/assets/deep/one%20.png')) {
      pictures.push(init ?? {});
      return new Response('x');
    }
    if (!url.includes('/widgets/own/')) return answer();
    const picture = { type: 'element', tag: 'img', src: 'assets/deep/one .png', alt: ['One'], children: [] };
    return Response.json({ ...content, assets: ['assets/deep/one .png'], nodes: [...content.nodes, picture] });
  });
  const view = render(page(true, <Widget id="load" size="small" />, new QueryClient()));
  await pass(50);
  expect(pictures).toHaveLength(1);
  expect(made).toHaveBeenCalled();
  expect(view.container.querySelector('img')?.getAttribute('src')).toBe('blob:picture');
  view.unmount();
  expect(gone).toHaveBeenCalledWith('blob:picture');
});

test('moves the hands of the clock every second, and only while somebody looks', () => {
  vi.useFakeTimers({ now: new Date(2026, 11, 25, 10, 8, 36) });
  const nodes = resolveTemplate(
    [{ type: 'part', name: 'clock', children: [], block: { kind: 'dial' } }],
    { values: {}, lists: {}, types: { values: {}, lists: {} } },
    String,
  );
  const clock = (visible: boolean) => (
    <WindowVisibilityContext value={visible}>
      <TemplateView nodes={nodes} host={{ asset: () => undefined, press: () => () => undefined }} />
    </WindowVisibilityContext>
  );
  const { rerender } = render(clock(true));
  const hand = (name: string) => screen.getByRole('img', { name: /10:0/ }).style.getPropertyValue(`--orbis-${name}`);
  expect([hand('hour'), hand('minute'), hand('second')]).toEqual(['304', '48', '216']);
  act(() => vi.advanceTimersByTime(1100));
  expect(hand('second')).toBe('222');
  rerender(clock(false));
  act(() => vi.advanceTimersByTime(5000));
  expect(hand('second')).toBe('222');
  vi.useRealTimers();
});

const xp = { id: 'daymoon', name: 'Orbis XP', withdrawn: null, look: { id: 'daymoon', url: '/look' } };
const shown = { ok: true, messages: [], from: 'ai', digest: 'a'.repeat(64), content };
const answers = (review: object) =>
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    asked.push(String(input));
    return Response.json(
      String(input).endsWith('/api/themes') ? { manage: true, problem: null, themes: [xp, { ...xp, id: 'gone', look: null }] } : review,
    );
  });

test('a review shows the widget in every theme that can be used, without asking for data', async () => {
  answers(shown);
  render(page(true, <WidgetReview id="load" onEdit={() => undefined} onDone={() => undefined} />, new QueryClient()));
  await pass(50);
  expect(screen.getAllByRole('region', { name: /^In / }).map((frame) => frame.getAttribute('aria-label'))).toEqual(['In Orbis XP']);
  expect(screen.getAllByText('Processor 23%')).toHaveLength(2);
  expect(screen.getByText('The values are examples.')).toBeTruthy();
  expect(times('/widgets/sources')).toBe(0);
});

test('a draft in a conversation is shown only as the version that was meant', async () => {
  answers(shown);
  const client = new QueryClient();
  const preview = (props: object = {}) => page(true, <WidgetDraftPreview id="load" digest={'a'.repeat(64)} {...props} />, client);
  const view = render(preview());
  expect(screen.getByLabelText('Loading the preview')).toBeTruthy();
  await pass(50);
  expect(screen.getByText('Processor 23%')).toBeTruthy();
  expect(screen.queryByRole('region', { name: /^In / })).toBeNull();
  view.rerender(preview({ theme: 'daymoon' }));
  expect(screen.getByRole('region', { name: 'In Orbis XP' })).toBeTruthy();
  view.rerender(preview({ theme: 'gone' }));
  expect(screen.getByText('This theme is no longer installed.')).toBeTruthy();
  view.rerender(preview({ digest: 'b'.repeat(64) }));
  await pass(50);
  expect(screen.queryByText('Processor 23%')).toBeNull();
  expect(screen.getByText(/This draft was changed since/)).toBeTruthy();
});

test('a new widget starts without a mistake', () => {
  expect(checkFolder(starter())).toMatchObject({ ok: true, messages: [] });
  expect(decode(starter().get('template.html'))).toContain('widget.header');
});

test('writes the date of the clock where no hand is', () => {
  const spots = new Map([
    ['below', 180],
    ['above', 0],
    ['right', 90],
    ['left', 270],
  ]);
  const near = (spot: string, hand: number) => Math.abs(((hand - (spots.get(spot) ?? Number.NaN) + 540) % 360) - 180);
  for (let time = 0; time < 720; time++) {
    const [hour, minute] = [time / 2, (time % 60) * 6];
    const spot = dateSpot(hour, minute);
    expect(Math.min(near(spot, hour), near(spot, minute))).toBeGreaterThanOrEqual(45);
  }
  expect(dateSpot(239, 348)).toBe('below');
});
