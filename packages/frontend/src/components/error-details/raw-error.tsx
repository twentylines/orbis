import { useRef, useState } from 'react';
import { IconCheck, IconCopy } from '@tabler/icons-react';
import { copyText } from '@/lib/clipboard';
import { useUnfold } from './use-unfold';
import './error-details.css';

/** The whole text of an error, kept quiet: its first lines, and the rest at a press. */
export function RawError({ error }: { error: string }) {
  const { open, press } = useUnfold();
  const [copied, setCopied] = useState<string>();
  const text = useRef<HTMLSpanElement>(null);
  const done = copied === error;
  const copy = async () => {
    if (await copyText(error)) return setCopied(error);
    if (text.current) window.getSelection()?.selectAllChildren(text.current);
  };
  return (
    <section className="raw-error" aria-label="Error">
      <small>Error</small>
      <div>
        <button {...press} className="raw-error-text" data-open={open || undefined}>
          <span ref={text} className="raw-error-lines">
            {error}
          </span>
        </button>
        <button type="button" className="raw-error-copy" aria-label={done ? 'Copied' : 'Copy error'} onClick={copy}>
          {done ? <IconCheck size={16} aria-hidden="true" /> : <IconCopy size={16} aria-hidden="true" />}
        </button>
      </div>
    </section>
  );
}
