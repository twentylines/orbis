import { assetTypes } from '@runtipi/common/schemas/theme/registry';
import type { WidgetReview } from '@runtipi/common/schemas/widgets';
import { requestJson } from '@/lib/dashboard-json';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { refusal } from './widget-data';

export type WidgetFiles = Map<string, Uint8Array<ArrayBuffer>>;
export const textFiles = ['template.html', 'widget.css', 'widget.json'] as const;
export type TextFile = (typeof textFiles)[number];
const maximumFiles = 40;
const maximumBytes = 4 * 1024 * 1024;

const encoder = new TextEncoder();
export const encode = (text: string): Uint8Array<ArrayBuffer> => encoder.encode(text);
export const decode = (bytes: Uint8Array | undefined) => (bytes ? new TextDecoder().decode(bytes) : '');

export const starter = (): WidgetFiles =>
  new Map([
    [
      'widget.json',
      encode(`{
  "api": 1,
  "id": "my-widget",
  "name": "My widget",
  "version": "1.0.0",
  "icon": "processor",
  "sizes": ["small"],
  "data": ["cpu.percent"]
}
`),
    ],
    [
      'template.html',
      encode(`<part name="widget.header">My widget</part>
<part name="gauge" kind="ring" value="{cpu.percent}" icon="processor" label="Processor"/>
<part name="widget.foot"><part name="value" value="{cpu.percent}" detail="Processor"/></part>
`),
    ],
    ['widget.css', encode('')],
  ]);

const isPicture = (name: string) => Object.hasOwn(assetTypes, name.split('.').at(-1)?.toLowerCase() ?? '');

/** A chosen folder, without the name of the folder itself. Files chosen one by one have no path, so pictures and fonts go to assets. */
export async function readFolder(chosen: Iterable<File>): Promise<WidgetFiles> {
  const files = [...chosen].flatMap((file) => {
    const path = file.webkitRelativePath.split('/').slice(1).join('/');
    const name = path || (isPicture(file.name) ? `assets/${file.name}` : file.name);
    // Systems put files of their own into every folder.
    return name.split('/').some((step) => step.startsWith('.')) || /(?:^|\/)(?:Thumbs\.db|desktop\.ini)$/i.test(name) ? [] : [{ name, file }];
  });
  if (!files.some(({ name }) => name === 'widget.json')) throw new Error('This folder has no widget.json. Choose the folder that holds it.');
  if (files.length > maximumFiles) throw new Error(`This folder has more than ${maximumFiles} files. Remove what the widget does not use.`);
  if (files.reduce((sum, { file }) => sum + file.size, 0) > maximumBytes)
    throw new Error('This folder is larger than 4 MB. Save pictures smaller, for example as webp.');
  return new Map(await Promise.all(files.map(async ({ name, file }) => [name, new Uint8Array(await file.arrayBuffer())] as const)));
}

const path = (id: string) => encodeURIComponent(id);

export async function loadFiles(id: string, version: 'draft' | 'active'): Promise<WidgetFiles> {
  const { files } = (await requestJson(`/api/widgets/own/${path(id)}/files?version=${version}`, { timeout: 20_000, refused: refusal })) as {
    files: Record<string, string>;
  };
  return new Map(Object.entries(files).map(([name, text]) => [name, Uint8Array.from(atob(text), (char) => char.charCodeAt(0))]));
}

export async function saveDraft(files: WidgetFiles): Promise<string> {
  const form = new FormData();
  for (const [name, bytes] of files) form.append(name, new Blob([bytes]), 'file');
  const response = await dashboardFetch('/api/widgets/drafts', {
    method: 'POST',
    body: form,
    credentials: 'same-origin',
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw await refusal(response);
  const answer = (await response.json()) as { saved: boolean; id?: string };
  if (!answer.id) throw new Error('Give the widget an id in widget.json first. Without one it cannot be saved.');
  return answer.id;
}

export const readReview = (id: string, signal: AbortSignal) =>
  requestJson(`/api/widgets/drafts/${path(id)}`, { signal, timeout: 20_000, refused: refusal }) as Promise<WidgetReview>;
export const approveDraft = (id: string, body: { digest: string; app?: string; place?: string; secret?: string }) =>
  requestJson(`/api/widgets/drafts/${path(id)}/approve`, { body, timeout: 30_000, refused: refusal });
export const discardDraft = (id: string) => requestJson(`/api/widgets/drafts/${path(id)}`, { method: 'DELETE', timeout: 20_000, refused: refusal });
export const removeWidget = (id: string) => requestJson(`/api/widgets/own/${path(id)}`, { method: 'DELETE', timeout: 20_000, refused: refusal });
