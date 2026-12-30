import { IconCheck, IconX } from '@tabler/icons-react';
import { useUpdateAllQuestion } from '@/modules/app/components/update-all-button/update-all-button';

/** The question of the tile of Updates, with its answers where the button was. */
export function DockUpdateAll({ asks, count, close }: { asks: boolean; count: number; close: () => void }) {
  const { places, confirm, pending } = useUpdateAllQuestion({ isOpen: asks, onClose: close });
  return (
    <>
      <span className="desktop-dock-ask-text">
        {places ? `Update apps on ${places}?` : count === 1 ? 'Update 1 app?' : `Update ${count} apps?`}
        <small> They may restart.</small>
      </span>
      <span className="desktop-dock-ask-answers">
        <button type="button" aria-label="Cancel" onClick={close}>
          <IconX size={19} stroke={2.1} aria-hidden="true" />
        </button>
        <button type="button" data-yes aria-label="Update all" disabled={pending} onClick={confirm}>
          <IconCheck size={19} stroke={2.4} aria-hidden="true" />
        </button>
      </span>
    </>
  );
}
