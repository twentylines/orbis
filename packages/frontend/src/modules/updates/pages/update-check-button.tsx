import { IconRefresh } from '@tabler/icons-react';

export function UpdateCheckButton({ checking, disabled, onCheck }: { checking: boolean; disabled: boolean; onCheck: () => void }) {
  return (
    <button
      type="button"
      className="desktop-update-action secondary desktop-update-check"
      aria-disabled={disabled || checking}
      aria-busy={checking}
      onClick={() => {
        if (!disabled && !checking) onCheck();
      }}
    >
      <IconRefresh size={18} aria-hidden="true" />
      Check for updates
    </button>
  );
}
