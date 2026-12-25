import { IconCheck } from '@tabler/icons-react';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import type { AskRow } from './ask-row';

const apple = typeof navigator !== 'undefined' && /mac|iphone|ipad/i.test(navigator.platform);
export const askKeys = apple ? '⌘ ↵' : 'Ctrl ↵';

/** The rows below a field that keeps the focus. The field points at the marked one. */
export function AskList({
  id,
  label,
  rows,
  selected,
  hint,
  onRun,
}: {
  id: string;
  label: string;
  rows: readonly AskRow[];
  selected: number;
  /** The row that also has a shortcut of its own. */
  hint?: string;
  onRun: (index: number) => void;
}) {
  return (
    <div className="ask-list">
      <SelectionGroup id={id} role="listbox" aria-label={label} className="ask-rows" data-selection-joined="">
        {rows.map(({ id: key, label: name, detail, icon, meter, control, side }, index) => (
          <button
            key={key}
            id={`${id}-${index}`}
            type="button"
            role="option"
            tabIndex={-1}
            className="ask-row"
            data-side={side ? '' : undefined}
            aria-selected={index === selected}
            aria-label={[name, detail, control && (control.kind === 'switch' ? (control.on ? 'On' : 'Off') : control.on ? 'In use' : '')]
              .filter(Boolean)
              .join(', ')}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => onRun(index)}
          >
            <span className="ask-icon" data-fill={key === 'ask' || undefined}>
              {icon}
            </span>
            <span className="ask-row-text">
              <b>{name}</b>
              {detail ? <small>{detail}</small> : null}
            </span>
            {meter === undefined ? null : (
              <span className="ask-meter">
                <i style={{ width: `${meter}%` }} />
              </span>
            )}
            {control?.kind === 'switch' ? (
              <span className="ask-switch" data-on={control.on || undefined} data-busy={control.busy || undefined} />
            ) : null}
            {control?.kind === 'choice' && control.on ? <IconCheck className="ask-tick" size={20} aria-hidden="true" /> : null}
            {side ? null : index === selected ? <kbd>↵</kbd> : key === hint ? <kbd>{askKeys}</kbd> : null}
          </button>
        ))}
      </SelectionGroup>
      {rows.some(({ side }) => side) ? (
        <div className="ask-sides">
          {rows.map(({ id: key, side }) => (
            <span key={key}>
              {side ? (
                <button type="button" aria-label={side.label} onPointerDown={(event) => event.preventDefault()} onClick={side.act}>
                  {side.icon}
                </button>
              ) : null}
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );
}
