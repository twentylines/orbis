import type { ReactNode } from 'react';
import { AskError, useAssistantReady } from '@/components/error-details/ask-error';
import { NoticeReason } from './notice-reason';

function PlainError({ error, onAsk }: { error: string; onAsk?: () => void }) {
  const ready = useAssistantReady();
  const page = window.location.pathname;
  return (
    <>
      <NoticeReason error={error} />
      {ready ? (
        <div part="notification.actions" className="orbis-notification-actions">
          <AskError className="orbis-notification-action" error={error} context={{ action: 'Something', page }} onAsk={onAsk} />
        </div>
      ) : null}
    </>
  );
}

/** What a card says. An error that is only text can be given to the assistant, and a long one shows its plain start. */
export function noticeText(kind: string, message: ReactNode, onAsk?: () => void): { message: ReactNode; named?: { part: string } } {
  if (typeof message !== 'string') return { message };
  if (kind === 'error') return { message: <PlainError error={message} onAsk={onAsk} /> };
  return { message, named: { part: 'notification.text' } };
}
