import type { ReactNode } from 'react';

/** The button of a message, as every theme draws it, and what else can be done beside it. */
export const NoticeAction = ({ children, onClick, beside }: { children: ReactNode; onClick: () => void; beside?: ReactNode }) => (
  <div part="notification.actions" className="orbis-notification-actions">
    <button part="button" type="button" className="orbis-notification-action" onClick={onClick}>
      <span part="button.label">{children}</span>
    </button>
    {beside}
  </div>
);
