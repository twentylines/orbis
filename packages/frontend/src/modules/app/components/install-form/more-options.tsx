import { type ReactNode, useId } from 'react';
import { DisclosureIndicator } from '@/components/ui/DisclosureIndicator/DisclosureIndicator';
import { useThemed } from '@/modules/themes/theme-box';
import './more-options.css';

/** The fields stay in the form while they are closed, because their answers are sent too. */
export function MoreOptions({
  open,
  onOpenChange,
  summary,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  summary?: string;
  children: ReactNode;
}) {
  const id = useId();
  const themed = useThemed();
  return (
    <div className="more-options" data-more-options="">
      <button
        type="button"
        part="button"
        className={themed ? undefined : 'more-options-toggle'}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => onOpenChange(!open)}
      >
        {themed ? (
          `Options ${open ? '<<' : '>>'}`
        ) : (
          <>
            <span>Options</span>
            {summary ? <small>{summary}</small> : null}
            <DisclosureIndicator />
          </>
        )}
      </button>
      <div id={id} className="more-options-fields" data-open={open || undefined} inert={!open}>
        {children}
      </div>
    </div>
  );
}
