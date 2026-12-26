import { useEffect, useId, useRef, useState } from 'react';
import { DisclosureIndicator } from '@/components/ui/DisclosureIndicator/DisclosureIndicator';
import { copyText } from '@/lib/clipboard';
import { plainLine } from './plain-line';
import './error-details.css';

type Props = {
  error: string;
  /** Said instead of the plain start of the error. */
  summary?: string;
  /** The longest text that is said whole. */
  room?: number;
  /** The name themes know the plain line by. */
  part?: string;
};

const reveal = (element: HTMLElement | null) => element?.scrollIntoView?.({ block: 'nearest' });

export function ErrorDetails({ error, summary, room, part }: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [said, setSaid] = useState<{ error: string; copied: boolean }>();
  const fold = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) reveal(fold.current);
  }, [open]);
  const { line, more } = summary ? { line: summary, more: error.trim() !== '' && error.trim() !== summary.trim() } : plainLine(error, room);
  const answer = said?.error === error ? said : undefined;
  return (
    <div className="error-details">
      <p part={part}>
        {line}
        {more ? (
          <>
            {' '}
            <button type="button" className="error-details-toggle" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
              Details
              <DisclosureIndicator size={14} />
            </button>
          </>
        ) : null}
      </p>
      {more ? (
        <div
          ref={fold}
          id={id}
          className="error-details-fold"
          data-open={open || undefined}
          inert={!open}
          onTransitionEnd={() => {
            if (open) reveal(fold.current);
          }}
        >
          <div className="error-details-text">
            <button
              type="button"
              aria-live="polite"
              className="error-details-copy"
              onClick={async () => setSaid({ error, copied: await copyText(error) })}
            >
              {answer ? (answer.copied ? 'Copied' : 'Select the text to copy') : 'Copy'}
            </button>
            <pre>{error}</pre>
          </div>
        </div>
      ) : null}
    </div>
  );
}
