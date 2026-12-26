import type { ReactNode } from 'react';
import { ErrorDetails } from '@/components/error-details/error-details';
import { plainLine } from '@/components/error-details/plain-line';

/** What a card says. An error that is only a long text shows its plain start. */
export function noticeText(kind: string, message: ReactNode): { message: ReactNode; named?: { part: string } } {
  if (typeof message !== 'string') return { message };
  if (kind === 'error' && plainLine(message).more) return { message: <ErrorDetails error={message} part="notification.text" /> };
  return { message, named: { part: 'notification.text' } };
}
