/* biome-ignore-all lint/a11y/noNoninteractiveTabindex: The named log scrolls independently and must support keyboard scrolling. */
import { IconDownload } from '@tabler/icons-react';
import { Button } from '@/components/ui/Button';
import { downloadLog } from '@/components/logs-terminal/download-log';
import { useLayoutEffect, useRef, useState } from 'react';
import { Follow } from '@/desktop/ask-follow';
import './update-terminal.css';

type Output = { text: string; bytes: number; truncated: boolean; updatedAt: number | null };

export function UpdateTerminal({ output, state }: { output?: Output; state: string }) {
  const terminal = useRef<HTMLPreElement>(null);
  const [end] = useState(() => new Follow());
  const [following, setFollowing] = useState(true);
  const live = state === 'queued' || state === 'running';
  const text = output?.text ?? '';
  useLayoutEffect(() => {
    if (text && terminal.current) end.toEnd(terminal.current);
  }, [text, end]);
  return (
    <section part="section" className="desktop-update-terminal" aria-label="System update output" data-state={state} data-dock-scroll-ignore>
      <header>
        <div>
          <span className="desktop-terminal-status" aria-hidden="true" />
          <strong part="section.title">{live ? 'Live output' : 'Update output'}</strong>
        </div>
        <div className="desktop-terminal-tools">
          <span>{output?.updatedAt ? new Date(output.updatedAt * 1000).toLocaleTimeString() : live && !text ? 'Waiting for output' : ''}</span>
          <Button type="button" variant="outline" disabled={!text} onClick={() => downloadLog('orbis-system-update.log', text)}>
            <IconDownload size={18} aria-hidden="true" />
            Download logs
          </Button>
        </div>
      </header>
      <pre
        part="log"
        ref={terminal}
        role="log"
        data-dock-scroll-ignore
        aria-label="System package output"
        aria-live="off"
        tabIndex={0}
        onScroll={(event) => {
          end.moved(event.currentTarget);
          setFollowing(end.on);
        }}
      >
        {text || (live ? 'Waiting for package output…' : 'No package output was recorded.')}
      </pre>
      <footer>
        <span>
          {output?.truncated
            ? 'Showing the latest output'
            : state === 'complete'
              ? 'Update completed'
              : state === 'failed' || state === 'interrupted'
                ? 'Update needs attention'
                : 'Updates continue when this page is closed'}
        </span>
        {following ? null : (
          <button
            part="button"
            type="button"
            onClick={() => {
              end.on = true;
              setFollowing(true);
              if (terminal.current) end.toEnd(terminal.current);
            }}
          >
            Follow output
          </button>
        )}
      </footer>
    </section>
  );
}
