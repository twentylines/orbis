import { IconCheck, IconCornerDownLeft, IconTrash } from '@tabler/icons-react';
import type { CSSProperties } from 'react';
import type { AskRow } from './ask-row';

const keep = (event: { preventDefault: () => void }) => event.preventDefault();

function Best({ row, id, selected, onRun, onAct }: { row: AskRow; id: string; selected: boolean; onRun: () => void; onAct: (row: AskRow) => void }) {
  const opens = row.act.kind === 'launch';
  const actions = row.actions?.filter(({ act }) => opens || act.kind !== 'go' || row.act.kind !== 'go' || act.path !== row.act.path) ?? [];
  return (
    <div className="ask-best ask-item">
      <div>
        <span className="ask-best-icon">{row.icon}</span>
        <span className="ask-best-text">
          <b>{row.label}</b>
          <small>
            <span className="ask-best-state">{row.short}</span>
            <span className="ask-best-detail">{row.detail}</span>
          </small>
        </span>
        <button
          id={id}
          type="button"
          role="option"
          tabIndex={-1}
          className="ask-best-open"
          aria-selected={selected}
          aria-label={[`${opens ? 'Open' : 'Manage'} ${row.label}`, row.detail].filter(Boolean).join(', ')}
          onMouseDown={keep}
          onClick={onRun}
        >
          {opens ? 'Open' : 'Manage'}
          <IconCornerDownLeft size={16} aria-hidden="true" />
        </button>
      </div>
      {actions.length ? (
        <div className="ask-best-actions">
          {actions.map((action) => (
            <button key={action.id} type="button" aria-label={action.label} onMouseDown={keep} onClick={() => onAct(action)}>
              {action.icon}
              <span>{action.short}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** The results in the card: the best one large, the others in single lines, those of paired servers by the name of the server. */
export function AskResults({
  id,
  label,
  rows,
  selected,
  hasBest,
  heading,
  owns,
  onRun,
  onAct,
}: {
  id: string;
  label: string;
  rows: readonly AskRow[];
  selected: number;
  hasBest: boolean;
  heading?: string;
  /** A row that is drawn elsewhere. */
  owns?: string;
  onRun: (index: number) => void;
  onAct: (row: AskRow) => void;
}) {
  const [first] = rows;
  const best = hasBest && first?.actions && !first.place ? first : undefined;
  const elsewhere = rows.findIndex(({ place }, index) => place && !(best && index === 0));
  return (
    <div id={id} role="listbox" aria-label={label} aria-owns={owns} className="ask-results">
      {heading ? <span className="ask-label ask-item">{heading}</span> : null}
      {rows.map((row, index) => {
        const { id: key, label: name, detail, short, place, icon, meter, control, side } = row;
        // The server says enough about an app that has the name of the best result.
        const isSame = place !== undefined && name === best?.label;
        const style = { '--item': Math.min(index, 8) } as CSSProperties;
        if (row === best)
          return <Best key={key} row={row} id={`${id}-${index}`} selected={index === selected} onRun={() => onRun(index)} onAct={onAct} />;
        return (
          <div key={key} className="ask-line ask-item" style={style}>
            {index === elsewhere ? <span className="ask-label">On other servers</span> : null}
            <button
              id={`${id}-${index}`}
              type="button"
              role="option"
              tabIndex={-1}
              className="ask-result"
              data-side={side ? '' : undefined}
              aria-selected={index === selected}
              aria-label={[
                name,
                place,
                short ?? detail,
                control && (control.kind === 'switch' ? (control.on ? 'On' : 'Off') : control.on ? 'In use' : ''),
              ]
                .filter(Boolean)
                .join(', ')}
              onMouseDown={keep}
              onClick={() => onRun(index)}
            >
              <span className="ask-icon">{icon}</span>
              <b>{isSame ? place : name}</b>
              <small>{place && !isSame ? [place, short].filter(Boolean).join(', ') : (short ?? detail)}</small>
              {meter === undefined ? null : (
                <span className="ask-meter">
                  <i style={{ width: `${meter}%` }} />
                </span>
              )}
              {control?.kind === 'switch' ? (
                <span className="ask-switch" data-on={control.on || undefined} data-busy={control.busy || undefined} />
              ) : null}
              {control?.kind === 'choice' && control.on ? <IconCheck className="ask-tick" size={20} aria-hidden="true" /> : null}
            </button>
            {side ? (
              <button type="button" className="ask-result-side" aria-label={side.label} onMouseDown={keep} onClick={side.act}>
                {side.icon ?? <IconTrash size={20} aria-hidden="true" />}
              </button>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
