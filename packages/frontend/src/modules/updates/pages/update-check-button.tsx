import { IconRefresh } from '@tabler/icons-react';

export function UpdateCheckButton({ checking, disabled, onCheck }: { checking: boolean; disabled: boolean; onCheck: () => void }) {
  return (
    <button
      part="button"
      type="button"
      className="desktop-update-action secondary desktop-update-check"
      aria-disabled={disabled || checking}
      aria-busy={checking}
      onClick={() => {
        if (!disabled && !checking) onCheck();
      }}
    >
      <IconRefresh part="button.icon" size={18} aria-hidden="true" />
      <span part="button.label" className="orbis-control-label">
        Check for updates
      </span>
    </button>
  );
}
