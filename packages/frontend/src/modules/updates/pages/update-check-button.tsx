import { IconRefresh } from '@tabler/icons-react';

export function UpdateCheckButton({ checking, disabled, onCheck }: { checking: boolean; disabled: boolean; onCheck: () => void }) {
  return (
    <div className="desktop-update-check-slot">
      <span className="desktop-update-action desktop-update-check-reserve" aria-hidden="true">
        <IconRefresh size={18} /> <span>Check for updates</span>
      </span>
      <button
        type="button"
        className="desktop-update-action secondary desktop-update-check"
        aria-label="Check for updates"
        aria-disabled={disabled || checking}
        aria-busy={checking}
        onClick={() => {
          if (!disabled && !checking) onCheck();
        }}
      >
        <span className="desktop-update-check-label" aria-hidden="true">
          <IconRefresh size={18} /> <span>Check for updates</span>
        </span>
        <span className="desktop-update-check-spinner" aria-hidden="true" />
      </button>
      <output className="visually-hidden">{checking ? 'Checking for updates' : ''}</output>
    </div>
  );
}
