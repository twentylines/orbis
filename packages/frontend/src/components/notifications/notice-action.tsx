import type { ReactNode } from 'react';

/** The one button of a message, as every theme draws it. */
export const NoticeAction = ({ children, onClick }: { children: ReactNode; onClick: () => void }) => (
  <div part="notification.actions" className="orbis-notification-actions">
    <button part="button" type="button" className="orbis-notification-action" onClick={onClick}>
      <span part="button.label">{children}</span>
    </button>
  </div>
);
