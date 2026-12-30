import { IconAlertTriangle, IconArchive, IconDownload, IconFile, IconFileText, IconPhoto, IconPlus, IconX, type Icon } from '@tabler/icons-react';
import type { AssistantDownload, AssistantFile } from '@runtipi/common/schemas/assistant';
import { useMutation } from '@tanstack/react-query';
import { type ClipboardEvent, type DragEvent, type ReactNode, useRef, useState } from 'react';
import { AppLogo } from '@/components/app-logo/app-logo';
import { ErrorDetails } from '@/components/error-details/error-details';
import { Grow } from '@/components/ui/Grow/Grow';
import { requestJson } from '@/lib/dashboard-json';
import { useKeptFile } from '@/lib/private-files';
import { useRefusal } from '@/lib/use-refusal';
import { AskSpinner } from './ask-doing';
import { type PickedFile, pictureOf, sizeWords } from './use-ask-files';
import './ask-files.css';

const glyphs: Record<AssistantFile['kind'], Icon> = {
  image: IconPhoto,
  text: IconFileText,
  document: IconFileText,
  archive: IconArchive,
  other: IconFile,
};
const kindOf = (name: string): AssistantFile['kind'] =>
  /\.(?:zip|jar|tar|t?gz|7z|rar|xz|bz2|mrpack)$/i.test(name)
    ? 'archive'
    : /\.(?:txt|md|log|json|ya?ml|toml|ini|conf|csv|xml|pdf|docx?)$/i.test(name)
      ? 'text'
      : 'other';

/** A long name loses its middle, so its ending can always be read. */
function Name({ name }: { name: string }) {
  const at = Math.max(0, name.length - Math.max(7, name.length - name.lastIndexOf('.') + 2));
  return (
    <span className="ask-file-name" part="list.item.label">
      <span>{name.slice(0, at)}</span>
      <span>{name.slice(at)}</span>
    </span>
  );
}

function FileFace({ name, kind, detail, isBad }: { name: string; kind: AssistantFile['kind']; detail: ReactNode; isBad?: boolean }) {
  const Glyph = isBad ? IconAlertTriangle : glyphs[kind];
  return (
    <>
      <span className="ask-icon" part="list.item.icon">
        <Glyph size={20} aria-hidden="true" />
      </span>
      <span className="ask-file-text">
        <Name name={name} />
        <small part="list.item.detail">{detail}</small>
      </span>
    </>
  );
}

const percent = (share: number) => `${Math.floor(share * 100)} %`;

/** The files that go with the next question. */
export function AskFileStrip({ files, onRemove }: { files: readonly PickedFile[]; onRemove: (key: string) => void }) {
  return (
    <ul className="ask-strip" aria-label="Files for this question">
      {files.map(({ key, name, size, preview, progress, problem, file }) => {
        const goes = progress !== undefined;
        const isPicture = preview && !problem;
        return (
          <li key={key} part="list.item" data-picture={isPicture ? '' : undefined} data-bad={problem ? '' : undefined} data-goes={goes || undefined}>
            {isPicture ? (
              <>
                <img src={preview} alt={name} draggable={false} />
                {goes ? <span className="ask-strip-share">{percent(progress)}</span> : null}
              </>
            ) : (
              <FileFace
                name={name}
                kind={file?.kind ?? kindOf(name)}
                detail={problem ?? (goes ? percent(progress) : sizeWords(size))}
                isBad={Boolean(problem)}
              />
            )}
            <button type="button" aria-label={`Remove ${name}`} onMouseDown={(event) => event.preventDefault()} onClick={() => onRemove(key)}>
              <IconX size={14} stroke={2.6} aria-hidden="true" />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/** Opens the file picker of the browser. The look of the button is up to the place it stands in. */
export function useFilePicker(add: (files: Iterable<File>) => unknown) {
  const input = useRef<HTMLInputElement>(null);
  return {
    open: () => input.current?.click(),
    field: (
      <input
        ref={input}
        type="file"
        multiple
        hidden
        tabIndex={-1}
        onChange={({ currentTarget }) => {
          add(currentTarget.files ?? []);
          // The same file can be picked again.
          currentTarget.value = '';
        }}
      />
    ),
  };
}
export const AttachGlyph = IconPlus;

/** Takes files that are dropped or pasted, and leaves everything else to the browser. */
export function useFileDrop(add: (files: Iterable<File>) => unknown, isOn: boolean) {
  const [over, setOver] = useState(false);
  const holds = ({ dataTransfer }: DragEvent) => isOn && dataTransfer.types.includes('Files');
  return {
    over,
    drop: {
      onDragEnter: (event: DragEvent) => holds(event) && setOver(true),
      onDragOver: (event: DragEvent) => {
        if (!holds(event)) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
      },
      onDragLeave: (event: DragEvent) => {
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) setOver(false);
      },
      onDrop: (event: DragEvent) => {
        setOver(false);
        if (!holds(event)) return;
        event.preventDefault();
        add(event.dataTransfer.files);
      },
    },
    onPaste: (event: ClipboardEvent) => {
      const { files } = event.clipboardData;
      // Text from an office program brings a picture of itself along.
      if (!isOn || !files.length || event.clipboardData.getData('text/plain')) return;
      event.preventDefault();
      add(files);
    },
  };
}

function Picture({ source, name }: { source: string | undefined; name: string }) {
  const [large, setLarge] = useState(false);
  return (
    <button type="button" className="ask-picture" aria-label={name} aria-expanded={large} onClick={() => setLarge(!large)}>
      {source ? <img src={source} alt="" draggable={false} /> : null}
    </button>
  );
}
function StoredPicture({ id, name }: { id: string; name: string }) {
  return <Picture source={useKeptFile(pictureOf(id))} name={name} />;
}

type Sent = PickedFile | AssistantFile;
/** What went along with a question. */
export function SentFiles({ files, waits }: { files: readonly Sent[]; waits?: boolean }) {
  if (!files.length) return null;
  return (
    <div className="ask-with" data-waits={waits ? '' : undefined}>
      {files.map((file) => {
        if ('key' in file && file.preview) return <Picture key={file.key} source={file.preview} name={file.name} />;
        if ('id' in file && file.kind === 'image') return <StoredPicture key={file.id} id={file.id} name={file.name} />;
        return (
          <div key={'id' in file ? file.id : file.key} part="list.item" className="ask-with-file">
            <FileFace name={file.name} kind={'id' in file ? file.kind : kindOf(file.name)} detail={sizeWords(file.size)} />
          </div>
        );
      })}
    </div>
  );
}

/** The address holds for a few minutes and one person, so it is fetched when it is needed. */
function useDownload({ id, name }: AssistantDownload) {
  const refused = useRefusal();
  return useMutation({
    meta: { invalidates: false },
    mutationFn: async () => {
      const { url } = (await requestJson(`/api/assistant/files/${encodeURIComponent(id)}/open`, { method: 'POST', timeout: 20_000, refused })) as {
        url: string;
      };
      const address = new URL(url, window.location.origin);
      if (address.origin !== window.location.origin) throw new Error('This file could not be opened.');
      const link = document.createElement('a');
      link.href = address.href;
      link.download = name;
      link.click();
    },
  });
}

/** A file the assistant made. Its card changes in place until the file is there. */
export function Download({ part }: { part: AssistantDownload }) {
  const { id, name, size, kind, state, files, progress, subject, server, problem } = part;
  const open = useDownload(part);
  const from = [subject?.name, server?.name].filter(Boolean).join(' on ');
  const facts = [files && files > 1 ? `${files} files` : '', size ? sizeWords(size) : '', from].filter(Boolean).join(' · ');
  const error = open.error?.message ?? (state === 'failed' ? (problem ?? 'This file could not be made.') : undefined);
  return (
    <section className="ask-download" part="list.item" aria-label={name} data-state={state}>
      <Grow step="">
        {kind === 'image' && state === 'ready' ? <StoredPicture id={id} name={name} /> : null}
        <div className="ask-download-line">
          {subject?.app && !server ? (
            <span className="ask-icon" part="list.item.icon">
              <AppLogo urn={subject.app} size={36} alt="" />
            </span>
          ) : null}
          {subject?.app && !server ? (
            <span className="ask-file-text">
              <Name name={name} />
              <small part="list.item.detail">{facts}</small>
            </span>
          ) : (
            <FileFace name={name} kind={kind} detail={facts} />
          )}
          {state === 'making' ? (
            <output className="ask-outcome" data-state="running">
              <AskSpinner size={18} />
              <span>{progress === undefined ? 'Packing' : percent(progress)}</span>
            </output>
          ) : state === 'ready' ? (
            <button
              type="button"
              part="button"
              className="ask-download-go"
              disabled={open.isPending}
              aria-label={`Download ${name}`}
              onClick={() => open.mutate()}
            >
              <IconDownload size={18} aria-hidden="true" />
              Download
            </button>
          ) : (
            <span className="ask-outcome" data-state={state === 'gone' ? 'expired' : 'failed'}>
              {state === 'gone' ? 'Deleted' : 'Failed'}
            </span>
          )}
        </div>
        {error ? (
          <div className="ask-reason">
            <ErrorDetails error={error} />
          </div>
        ) : null}
      </Grow>
    </section>
  );
}
