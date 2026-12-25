import { IconAlertTriangle, IconCheck, IconX } from '@tabler/icons-react';
import type { Doing } from './use-ask-doing';

export const AskSpinner = ({ size = 20 }: { size?: number }) => (
  <svg className="ask-spin" width={size} height={size} viewBox="0 0 24 24" fill="none" strokeWidth="2.6" strokeLinecap="round" aria-hidden="true">
    <circle cx="12" cy="12" r="8.5" stroke="currentColor" opacity=".25" />
    <path d="M12 3.5a8.5 8.5 0 0 1 8.5 8.5" />
  </svg>
);

/** One action, right in its row: the question, the turning ring, and how it really ended. */
export function AskDoing({ doing, onYes, onNo }: { doing: Doing; onYes: () => void; onNo: () => void }) {
  const { stage, label, detail, icon, yes } = doing;
  return (
    <section className="ask-doing ask-row" data-stage={stage} aria-label={label}>
      <span key={stage} className="ask-icon" data-fill={stage === 'done' || undefined}>
        {stage === 'working' ? (
          <AskSpinner />
        ) : stage === 'done' ? (
          <IconCheck size={20} stroke={2.6} aria-hidden="true" />
        ) : stage === 'asking' && icon ? (
          icon
        ) : (
          <IconAlertTriangle size={20} aria-hidden="true" />
        )}
      </span>
      <span className="ask-row-text">
        <b>{label}</b>
        <small>{detail}</small>
      </span>
      {stage === 'asking' ? (
        <span className="ask-choices">
          <button type="button" aria-label="Cancel" onPointerDown={(event) => event.preventDefault()} onClick={onNo}>
            <IconX size={20} aria-hidden="true" />
          </button>
          <button type="button" data-yes="" aria-label={yes} onPointerDown={(event) => event.preventDefault()} onClick={onYes}>
            <IconCheck size={20} aria-hidden="true" />
          </button>
        </span>
      ) : null}
    </section>
  );
}
