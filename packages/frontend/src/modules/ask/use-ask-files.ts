import { assistantUploads, type AssistantFile } from '@runtipi/common/schemas/assistant';
import { useEffect, useRef, useState } from 'react';
import { refusal, sendJson } from '@/lib/dashboard-json';
import { sendUpload } from '@/lib/dashboard-upload';
import { formatBytes } from '@/lib/format-bytes';
import { keepAs, keptFile } from '@/lib/private-files';

const root = '/api/assistant/files';
export const pictureOf = (id: string) => `${root}/${encodeURIComponent(id)}/picture`;

export type PickedFile = {
  key: string;
  name: string;
  size: number;
  /** A picture the browser can show already. */
  preview?: string;
  /** From 0 to 1, and missing once the server has it. */
  progress?: number;
  problem?: string;
  file?: AssistantFile;
};
type Held = { shown: PickedFile; done: Promise<AssistantFile>; stop: AbortController };

export const sizeWords = (bytes: number) => formatBytes(bytes).replace('.0 ', ' ');
const drawable = /^image\/(?:png|jpe?g|gif|webp|avif|bmp)$/;
const picture = /^image\/(?!svg)/;
const readable = /^image\/(?:png|jpe?g|gif|webp)$/;
/** The AI programs look at these four formats only, and at nothing over 5 MiB in Base64. */
const needsFitting = ({ type, size }: File) => picture.test(type) && (!readable.test(type) || size > 3_900_000);
const longestSide = 2400;
let last = 0;

async function fitted(file: File) {
  try {
    const drawn = await createImageBitmap(file);
    const scale = Math.min(1, longestSide / Math.max(drawn.width, drawn.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(drawn.width * scale);
    canvas.height = Math.round(drawn.height * scale);
    const pen = canvas.getContext('2d');
    if (!pen) return file;
    pen.fillStyle = '#fff';
    pen.fillRect(0, 0, canvas.width, canvas.height);
    pen.drawImage(drawn, 0, 0, canvas.width, canvas.height);
    drawn.close();
    const made = await new Promise<Blob | null>((done) => canvas.toBlob(done, 'image/jpeg', 0.9));
    return made ? new File([made], `${file.name.replace(/\.[^.]*$/, '') || 'Picture'}.jpg`, { type: 'image/jpeg' }) : file;
  } catch {
    return file;
  }
}

async function upload(file: File, signal: AbortSignal, onProgress: (share: number) => void) {
  const { status, text } = await sendUpload({
    method: 'POST',
    url: `${root}?name=${encodeURIComponent(file.name)}`,
    body: file,
    signal,
    onProgress: ({ loaded, total }) => onProgress(total ? loaded / total : 0),
    responseLimit: 16_384,
  });
  if (status < 200 || status >= 300) throw await refusal(new Response(text, { status: status || 502 }), 'Not uploaded');
  return JSON.parse(text) as AssistantFile;
}

/** Deletes an upload that nobody sent. What stays behind is deleted by the server a day later. */
const forget = ({ shown, stop, done }: Held) => {
  stop.abort();
  if (shown.preview && !shown.file) URL.revokeObjectURL(shown.preview);
  void done.then(({ id }) => sendJson(`${root}/${encodeURIComponent(id)}`, { method: 'DELETE' })).catch(() => undefined);
};

/** The files that go with the next question. Each one is uploaded as soon as it was picked. */
export function useAskFiles() {
  const [held, setHeld] = useState<Held[]>([]);
  const all = useRef(held);
  const put = (next: Held[]) => {
    all.current = next;
    setHeld(next);
  };
  /** What became of files that already went with a question, in case they come back. */
  const away = useRef<Held[]>([]);
  const change = (key: string, now: Partial<PickedFile>) => {
    const changed = (one: Held) => (one.shown.key === key ? { ...one, shown: { ...one.shown, ...now } } : one);
    away.current = away.current.map(changed);
    if (all.current.some(({ shown }) => shown.key === key)) put(all.current.map(changed));
  };
  useEffect(
    () => () => {
      for (const one of all.current) forget(one);
      all.current = [];
    },
    [],
  );

  const add = (files: Iterable<File>) => {
    const room = assistantUploads.most - all.current.length;
    const fresh = [...files].slice(0, Math.max(0, room)).map((file): Held => {
      const key = `file-${++last}`;
      const stop = new AbortController();
      const shown: PickedFile = {
        key,
        name: file.name || 'Picture.png',
        size: file.size,
        ...(drawable.test(file.type) && { preview: URL.createObjectURL(file) }),
      };
      const problem = file.size > assistantUploads.bytes ? `Over ${sizeWords(assistantUploads.bytes)}` : file.size ? undefined : 'Empty';
      if (problem) {
        const done = Promise.reject<AssistantFile>(new Error(problem));
        done.catch(() => undefined);
        return { shown: { ...shown, problem }, done, stop };
      }
      let { preview } = shown;
      const send = (one: File) => upload(one, stop.signal, (progress) => change(key, { progress }));
      const fit = async () => {
        const one = await fitted(file);
        if (one !== file && !stop.signal.aborted) {
          preview ??= URL.createObjectURL(one);
          change(key, { name: one.name, size: one.size, preview });
        }
        stop.signal.throwIfAborted();
        return send(one);
      };
      const done = needsFitting(file) ? fit() : send(file);
      done.then(
        (stored) => {
          if (preview) keepAs(pictureOf(stored.id), preview);
          change(key, { file: stored, progress: undefined });
        },
        (error: unknown) =>
          change(key, { problem: error instanceof Error && /\s/.test(error.message) ? error.message : 'Not uploaded', progress: undefined }),
      );
      return { shown: { ...shown, progress: 0 }, done, stop };
    });
    if (fresh.length) put([...all.current, ...fresh]);
    return fresh.length > 0;
  };
  return {
    list: held.map(({ shown }) => shown),
    isFull: held.length >= assistantUploads.most,
    isBroken: held.some(({ shown }) => shown.problem),
    add,
    /** Files of a question that was taken back. The server has them already. */
    putBack: (stored: readonly AssistantFile[]) =>
      put([
        ...all.current,
        ...stored.map((file) => ({
          shown: { key: file.id, name: file.name, size: file.size, file, ...(file.kind === 'image' && { preview: keptFile(pictureOf(file.id)) }) },
          done: Promise.resolve(file),
          stop: new AbortController(),
        })),
      ]),
    remove(key: string) {
      const gone = all.current.find(({ shown }) => shown.key === key);
      if (gone) forget(gone);
      put(all.current.filter((one) => one !== gone));
      return all.current.length;
    },
    /** Hands the files to a question. `ids` waits for the ones that are still on their way. */
    take() {
      const taken = all.current;
      away.current = taken;
      if (taken.length) put([]);
      return {
        shown: taken.map(({ shown }) => shown),
        ids: () => Promise.all(taken.map(({ done }) => done.then(({ id }) => id))),
        giveBack() {
          if (away.current.length) put([...away.current, ...all.current]);
          away.current = [];
        },
      };
    },
    clear() {
      for (const one of all.current) forget(one);
      if (all.current.length) put([]);
    },
  };
}
export type AskFiles = ReturnType<typeof useAskFiles>;
export type TakenFiles = ReturnType<AskFiles['take']>;
