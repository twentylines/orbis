import type { AssistantDownload, AssistantFile } from '@runtipi/common/schemas/assistant';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Download, SentFiles, useFileDrop } from './ask-files';
import { pictureOf, useAskFiles } from './use-ask-files';

type Upload = { url: string; body: File; signal: AbortSignal; onProgress: (event: { loaded: number; total: number }) => void };
const net = vi.hoisted(() => ({
  uploads: [] as { ask: Upload; done: (answer: { status: number; text: string }) => void; fail: (error: Error) => void }[],
  request: vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(),
}));
vi.mock('@/lib/dashboard-upload', () => ({
  sendUpload: (ask: Upload) =>
    new Promise((done, fail) => {
      net.uploads.push({ ask, done, fail });
      ask.signal.addEventListener('abort', () => fail(new Error('aborted')));
    }),
}));
vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: net.request }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/context/user-context', () => ({ useUserContext: () => ({ sessionAbortSignal: new AbortController().signal }) }));

const file = (name: string, size = 3, type = 'text/plain') => {
  const made = new File(['abc'], name, { type });
  Object.defineProperty(made, 'size', { value: size });
  return made;
};
const stored = (id: string, over: Partial<AssistantFile> = {}): AssistantFile => ({ id, name: `${id}.txt`, size: 3, kind: 'text', ...over });
const answer = (at: number, id: string, over?: Partial<AssistantFile>) =>
  act(async () => net.uploads[at]?.done({ status: 201, text: JSON.stringify(stored(id, over)) }));
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

beforeEach(() => {
  net.uploads.length = 0;
  net.request.mockReset().mockImplementation(async () => Response.json({}));
  URL.createObjectURL = vi.fn(() => 'blob:local');
  URL.revokeObjectURL = vi.fn();
});
afterEach(cleanup);

it('uploads at once, tells how far it is, and a question waits for what is still on its way', async () => {
  const { result } = renderHook(useAskFiles);
  act(() => void result.current.add([file('a b.txt'), file('b.txt')]));
  expect(net.uploads.map(({ ask }) => ask.url)).toEqual(['/api/assistant/files?name=a%20b.txt', '/api/assistant/files?name=b.txt']);
  act(() => net.uploads[0]?.ask.onProgress({ loaded: 1, total: 4 }));
  expect(result.current.list[0]?.progress).toBe(0.25);
  await answer(0, 'one');
  expect(result.current.list[0]).toMatchObject({ file: { id: 'one' }, progress: undefined });
  const taken = result.current.take();
  await act(async () => undefined);
  expect(result.current.list).toEqual([]);
  const ids = vi.fn();
  void taken.ids().then(ids);
  await act(async () => undefined);
  expect(ids).not.toHaveBeenCalled();
  await answer(1, 'two');
  expect(ids).toHaveBeenCalledWith(['one', 'two']);
  act(() => taken.giveBack());
  expect(result.current.list.map((one) => one.file?.id)).toEqual(['one', 'two']);
});

it('says why a file cannot go along, and never uploads one that is too large', async () => {
  const { result } = renderHook(useAskFiles);
  act(() => void result.current.add([file('film.mkv', 101 * 1024 * 1024), file('empty.txt', 0), file('full.txt')]));
  expect(result.current.list.map(({ problem }) => problem)).toEqual(['Over 100 MB', 'Empty', undefined]);
  expect(net.uploads).toHaveLength(1);
  await act(async () => net.uploads[0]?.done({ status: 507, text: JSON.stringify({ message: 'The disk of this server is full.' }) }));
  expect(result.current.list[2]?.problem).toBe('The disk of this server is full.');
  expect(result.current.isBroken).toBe(true);
});

it('takes ten files at most, and deletes from the server what was taken away again', async () => {
  const { result } = renderHook(useAskFiles);
  act(() => void result.current.add(Array.from({ length: 12 }, (_, at) => file(`${at}.txt`))));
  expect(result.current.list).toHaveLength(10);
  expect(result.current.isFull).toBe(true);
  await answer(0, 'one');
  act(() => void result.current.remove(result.current.list[0]?.key ?? ''));
  await waitFor(() => expect(net.request).toHaveBeenCalledWith('/api/assistant/files/one', expect.objectContaining({ method: 'DELETE' })));
  act(() => void result.current.remove(result.current.list[0]?.key ?? ''));
  expect(net.uploads[1]?.ask.signal.aborted).toBe(true);
  expect(net.request).toHaveBeenCalledOnce();
});

it('brings the files of a question back that was taken back', () => {
  const { result } = renderHook(useAskFiles);
  act(() => result.current.putBack([stored('one')]));
  expect(result.current.list).toMatchObject([{ name: 'one.txt', file: { id: 'one' } }]);
  expect(net.uploads).toHaveLength(0);
});

it('takes pasted pictures, and leaves pasted text alone', () => {
  const add = vi.fn();
  const { result } = renderHook(() => useFileDrop(add, true));
  const paste = (files: File[], text: string) => {
    const event = { clipboardData: { files, getData: () => text }, preventDefault: vi.fn() };
    result.current.onPaste(event as never);
    return event.preventDefault.mock.calls.length;
  };
  expect(paste([file('image.png')], '')).toBe(1);
  expect(paste([file('image.png')], 'A cell of a table')).toBe(0);
  expect(paste([], 'words')).toBe(0);
  expect(add).toHaveBeenCalledOnce();
});

const download = (over: Partial<AssistantDownload> = {}): AssistantDownload => ({
  type: 'download',
  id: 'd1',
  name: 'Survival mods.zip',
  size: 212 * 1024 * 1024,
  kind: 'archive',
  state: 'ready',
  files: 41,
  subject: { name: 'Crafty', app: 'crafty:store' },
  server: { id: 'h', name: 'Harbor' },
  at: 0,
  ...over,
});

it('offers a finished file with one button, through an address fetched when it is pressed', async () => {
  net.request.mockImplementation(async () => Response.json({ url: '/api/assistant/files/d1/get?ticket=t' }));
  const pressed: { href: string; download: string }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    pressed.push({ href: this.href, download: this.download });
  });
  render(<Download part={download()} />, { wrapper });
  expect(screen.getByText('41 files · 212 MB · Crafty on Harbor')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Download Survival mods.zip' }));
  await waitFor(() =>
    expect(pressed).toEqual([{ href: `${window.location.origin}/api/assistant/files/d1/get?ticket=t`, download: 'Survival mods.zip' }]),
  );
  expect(net.request).toHaveBeenCalledWith('/api/assistant/files/d1/open', expect.objectContaining({ method: 'POST' }));
});

it('never follows an address of another site', async () => {
  net.request.mockImplementation(async () => Response.json({ url: '//evil.test/x' }));
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  click.mockClear();
  render(<Download part={download()} />, { wrapper });
  fireEvent.click(screen.getByRole('button', { name: 'Download Survival mods.zip' }));
  expect(await screen.findByText(/could not be opened/)).toBeVisible();
  expect(click).not.toHaveBeenCalled();
});

it('shows a file that is packed, one that failed and one that is gone without a button to download it', () => {
  const { rerender } = render(<Download part={download({ state: 'making', progress: 0.384 })} />, { wrapper });
  expect(screen.getByRole('status')).toHaveTextContent('38 %');
  rerender(<Download part={download({ state: 'failed', problem: 'The disk of Harbor is full.' })} />);
  expect(screen.getByText('The disk of Harbor is full.')).toBeVisible();
  rerender(<Download part={download({ state: 'gone' })} />);
  expect(screen.getByText('Deleted')).toBeVisible();
  expect(screen.queryByRole('button', { name: /^Download/ })).toBeNull();
});

it('reads a sent picture with the sign-in, and shows other files by name and size', async () => {
  net.request.mockImplementation(async () => new Response('x'));
  render(<SentFiles files={[stored('pic', { name: 'pic.png', kind: 'image' }), stored('log', { name: 'server.log', size: 2048 })]} />, { wrapper });
  await waitFor(() => expect(screen.getByRole('button', { name: 'pic.png' }).querySelector('img')).toHaveAttribute('src', 'blob:local'));
  expect(net.request).toHaveBeenCalledWith(pictureOf('pic'), expect.anything());
  expect(screen.getByText('2 KB')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'pic.png', expanded: false }));
  expect(screen.getByRole('button', { name: 'pic.png' })).toHaveAttribute('aria-expanded', 'true');
});

it('turns a picture the AI cannot look at into one it can', async () => {
  const drawImage = vi.fn();
  vi.stubGlobal('createImageBitmap', async (one: File) => {
    if (one.name.startsWith('broken')) throw new Error('unknown');
    return { width: 4800, height: 2400, close: vi.fn() };
  });
  const context = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ fillRect: vi.fn(), drawImage } as never);
  const toBlob = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((done) => done(new Blob(['jpg'], { type: 'image/jpeg' })));
  const { result } = renderHook(useAskFiles);
  const picked = [file('IMG_1.HEIC', 3, 'image/heic'), file('shot.png', 5_000_000, 'image/png'), file('broken.avif', 3, 'image/avif')];
  act(() => void result.current.add([...picked, file('small.png', 3, 'image/png')]));
  await waitFor(() => expect(net.uploads).toHaveLength(4));
  expect(net.uploads.map(({ ask }) => ask.url.split('=')[1]).sort()).toEqual(['IMG_1.jpg', 'broken.avif', 'shot.jpg', 'small.png']);
  expect(drawImage).toHaveBeenCalledWith(expect.anything(), 0, 0, 2400, 1200);
  expect(result.current.list[0]).toMatchObject({ name: 'IMG_1.jpg', preview: 'blob:local' });
  context.mockRestore();
  toBlob.mockRestore();
  vi.unstubAllGlobals();
});
