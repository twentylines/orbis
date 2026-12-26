import { IconDownload } from '@tabler/icons-react';
import { Button } from '@/components/ui/Button';
import { downloadLog } from './download-log';
import { useLocalStorage } from '@uidotdev/usehooks';
import clsx from 'clsx';
import DOMPurify from 'dompurify';
import { Fragment, memo, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Follow } from '@/desktop/ask-follow';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import './logs-terminal.css';

type Props = {
  logs: { id: number; text: string }[];
  maxLines: number;
  filename?: string;
  onMaxLinesChange: (lines: number) => void;
};

const LogLine = memo(function LogLine({ text }: { text: string }) {
  // biome-ignore lint/security/noDangerouslySetInnerHtml: each line is sanitized before rendering
  return <span part="log.line" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(text) }} />;
});

export const LogsTerminal = (props: Props) => {
  const { t } = useTranslation();

  const { logs, onMaxLinesChange, maxLines, filename = 'orbis-system.log' } = props;
  const id = useId();
  const [follow, setFollow] = useLocalStorage<boolean>('logs-follow', true);
  const [wrapLines, setWrapLines] = useLocalStorage<boolean>('logs-wraplines', false);
  const [end] = useState(() => new Follow());
  const ref = useRef<HTMLPreElement>(null);

  const lastLogId = logs.length > 0 ? logs.at(-1)?.id : null;

  // biome-ignore lint/correctness/useExhaustiveDependencies: necessary to update the scroll when a new log is added
  useEffect(() => {
    if (ref.current && follow) end.toEnd(ref.current);
  }, [lastLogId, follow, end]);

  const updateMaxLines = (lines: number) => {
    const linesToKeep = Math.min(1000, Math.max(1, Number.isFinite(lines) ? Math.floor(lines) : 300));
    onMaxLinesChange(linesToKeep);
  };

  return (
    <div className="log-terminal-shell" data-dock-scroll-ignore>
      <div className="log-terminal-controls">
        <label part="form.row" className="form-check form-switch log-terminal-toggle" htmlFor={`${id}-follow`}>
          <input
            part="switch"
            id={`${id}-follow`}
            className="form-check-input"
            type="checkbox"
            checked={follow}
            onChange={() => {
              end.on = true;
              setFollow(!follow);
            }}
          />
          <span part="form.label" className="form-check-label">
            <WrapWords text={t('APP_LOGS_TAB_FOLLOW')} />
          </span>
        </label>
        <label part="form.row" className="form-check form-switch log-terminal-toggle" htmlFor={`${id}-wrap`}>
          <input
            part="switch"
            id={`${id}-wrap`}
            className="form-check-input"
            type="checkbox"
            checked={wrapLines}
            onChange={() => setWrapLines(!wrapLines)}
          />
          <span part="form.label" className="form-check-label">
            <WrapWords text={t('APP_LOGS_TAB_WRAP_LINES')} />
          </span>
        </label>
        <label part="form.row" className="log-terminal-limit" htmlFor={`${id}-max-lines`}>
          <span part="form.label">
            <WrapWords text={t('APP_LOGS_TAB_MAX_LINES')} />
          </span>
          <input
            part="field"
            id={`${id}-max-lines`}
            aria-label={t('APP_LOGS_TAB_MAX_LINES')}
            min={1}
            max={1000}
            type="number"
            className="form-control"
            value={maxLines}
            onChange={(e) => updateMaxLines(Number.parseInt(e.target.value, 10))}
          />
        </label>
        <Button
          type="button"
          variant="outline"
          className="log-terminal-download"
          disabled={!logs.length}
          onClick={() => downloadLog(filename, ref.current?.innerText ?? '')}
        >
          <IconDownload size={18} aria-hidden="true" />
          Download logs
        </Button>
      </div>
      <pre
        id="log-terminal"
        part="log"
        className={clsx('mt-2 log-terminal', {
          'wrap-lines': wrapLines,
        })}
        ref={ref}
        onScroll={({ currentTarget }) => end.moved(currentTarget)}
        role="log"
        aria-label="Live log output"
        aria-live="off"
        // biome-ignore lint/a11y/noNoninteractiveTabindex: The log has its own scroll region and supports native keyboard scrolling.
        tabIndex={0}
      >
        {logs.map((log, index) => (
          <Fragment key={log.id}>
            {index > 0 ? <br /> : null}
            <LogLine text={log.text} />
          </Fragment>
        ))}
      </pre>
    </div>
  );
};
