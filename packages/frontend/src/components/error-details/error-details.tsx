import { plainLine } from './plain-line';
import { RawError } from './raw-error';
import './error-details.css';

type Props = {
  error: string;
  /** Said instead of the plain start of the error. */
  summary?: string;
};

export function ErrorDetails({ error, summary }: Props) {
  const { line, more } = summary ? { line: summary, more: error.trim() !== '' && error.trim() !== summary.trim() } : plainLine(error);
  return (
    <div className="error-details">
      <p>{line}</p>
      {more ? <RawError error={error} /> : null}
    </div>
  );
}
