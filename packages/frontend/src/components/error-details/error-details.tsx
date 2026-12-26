import { useEffect, useId, useRef, useState } from 'react';
import { DisclosureIndicator } from '@/components/ui/DisclosureIndicator/DisclosureIndicator';
import { copyText } from '@/lib/clipboard';
import { AskError, type ErrorContext } from './ask-error';
import { plainLine } from './plain-line';
import './error-details.css';

type Props = {
  error: string;
  /** Said instead of the plain start of the error. */
  summary?: string;
  /** The name themes know the plain line by. */
  part?: string;
  /** With it the AI of the server can be asked to repair what failed. */
  context?: ErrorContext;
  onAsk?: () => void;
};

const reveal = (element: HTMLElement | null) => element?.scrollIntoView?.({ block: 'nearest' });

export function ErrorDetails({ error, summary, part, context, onAsk }: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [said, setSaid] = useState<{ error: string; copied: boolean }>();
  const fold = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) reveal(fold.current);
  }, [open]);
  const { line, more } = summary ? { line: summary, more: error.trim() !== '' && error.trim() !== summary.trim() } : plainLine(error);
  const answer = said?.error === error ? said : undefined;
  return (
    <div className="error-details">
      <p part={part}>{line}</p>
      {more || context ? (
        <div className="error-details-row">
          {more ? (
            <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
              Details
              <DisclosureIndicator size={14} />
            </button>
          ) : null}
          {context ? <AskError error={error} context={context} onAsk={onAsk} /> : null}
          {more && open ? (
            <button
              type="button"
              aria-live="polite"
              className="error-details-copy"
              onClick={async () => setSaid({ error, copied: await copyText(error) })}
            >
              {answer ? (answer.copied ? 'Copied' : 'Select the text to copy') : 'Copy'}
            </button>
          ) : null}
        </div>
      ) : null}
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
          <pre>{error}</pre>
        </div>
      ) : null}
    </div>
  );
}
