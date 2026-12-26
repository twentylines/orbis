import { useId, useState } from 'react';
import { DisclosureIndicator } from '@/components/ui/DisclosureIndicator/DisclosureIndicator';
import { copyText } from '@/lib/clipboard';
import { plainLine } from './plain-line';
import './error-details.css';

type Props = {
  error: string;
  /** Said instead of the plain start of the error. */
  summary?: string;
  /** The name themes know the plain line by. */
  part?: string;
};

export function ErrorDetails({ error, summary, part }: Props) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [said, setSaid] = useState<{ error: string; copied: boolean }>();
  const { line, more } = summary ? { line: summary, more: error.trim() !== '' && error.trim() !== summary.trim() } : plainLine(error);
  const answer = said?.error === error ? said : undefined;
  return (
    <div className="error-details">
      <p part={part}>{line}</p>
      {more ? (
        <>
          <div className="error-details-row">
            <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)}>
              Details
              <DisclosureIndicator size={14} />
            </button>
            {open ? (
              <button type="button" onClick={async () => setSaid({ error, copied: await copyText(error) })}>
                <span aria-live="polite">{answer ? (answer.copied ? 'Copied' : 'Select the text to copy') : 'Copy'}</span>
              </button>
            ) : null}
          </div>
          <div id={id} className="error-details-fold" data-open={open || undefined} inert={!open}>
            <pre>{error}</pre>
          </div>
        </>
      ) : null}
    </div>
  );
}
