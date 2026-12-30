import './sheet-rows.css';
import clsx from 'clsx';
import { type ReactNode, type Ref, useId } from 'react';
import { useSheetPage } from '@/desktop/sheet-pages';
import type { RowProps, SettingOption } from './setting-rows';

/** Settings inside of a theme are a property sheet: tabs, frames with their title on the line, and the plain controls of a system. */
export function SheetCard({
  id,
  heading,
  title,
  tab,
  about,
  action,
  children,
}: {
  id?: string | undefined;
  heading: string;
  title: string;
  tab: string;
  about?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}) {
  const { alone, ...page } = useSheetPage(tab);
  return (
    <section part={alone ? undefined : 'group.box'} id={id} className="sheet-card" aria-labelledby={heading} {...page}>
      <h2 part={alone ? undefined : 'group.box.title'} className={alone ? 'visually-hidden' : undefined} id={heading} tabIndex={-1}>
        {title}
      </h2>
      <div className="sheet-list">
        {about ? <p className="sheet-about">{about}</p> : null}
        {children}
        {action ? <div className="sheet-actions">{action}</div> : null}
      </div>
    </section>
  );
}

export function SheetRow({ id, className, label, detail, labelId, htmlFor, field, check, beside, problem, children }: RowProps) {
  const words = (
    <span part="form.label" id={labelId}>
      {label}
    </span>
  );
  return (
    <div part="form.row" id={id} className={clsx('sheet-row', className)} data-kind={check ? 'check' : field ? 'field' : children ? 'line' : 'text'}>
      {htmlFor ? (
        <label className="sheet-words" htmlFor={htmlFor}>
          {words}
        </label>
      ) : (
        <span className="sheet-words">{words}</span>
      )}
      {children ? <div className="sheet-control">{children}</div> : null}
      {beside ? <div className="sheet-beside">{beside}</div> : null}
      {detail ? <small id={`${labelId}-detail`}>{detail}</small> : null}
      {problem ? <div className="sheet-problem">{problem}</div> : null}
    </div>
  );
}

export function SheetChoices({
  name,
  described,
  value,
  options,
  disabled,
  busy,
  onChange,
}: {
  name: string;
  described: boolean;
  value: string | undefined;
  options: readonly SettingOption<string>[];
  disabled: boolean;
  busy: boolean | undefined;
  onChange: (value: string) => void;
}) {
  const group = useId();
  return (
    <div
      role="radiogroup"
      className="sheet-choices"
      aria-labelledby={name}
      aria-describedby={described ? `${name}-detail` : undefined}
      aria-busy={busy || undefined}
    >
      {options.map((option) => (
        <label key={option.value} className="sheet-choice">
          <input
            part="radio"
            type="radio"
            name={group}
            value={option.value}
            data-setting-value={option.value}
            checked={value === option.value}
            disabled={disabled || option.disabled}
            onChange={() => onChange(option.value)}
          />
          <span>{option.label}</span>
        </label>
      ))}
    </div>
  );
}

export function SheetFold({
  id,
  label,
  detail,
  summary,
  children,
}: {
  id: string | undefined;
  label: string;
  detail?: ReactNode;
  summary?: Ref<HTMLElement> | undefined;
  children: ReactNode;
}) {
  return (
    <details id={id} className="sheet-fold">
      <summary ref={summary}>
        <span className="sheet-words">
          <span part="form.label">{label}</span>
          {detail ? <small>{detail}</small> : null}
        </span>
        <span part="button" className="sheet-more" aria-hidden="true" />
      </summary>
      <div className="sheet-fold-body">{children}</div>
    </details>
  );
}

/** Names on the left, what the server says on the right. */
export function SheetFacts({ facts, label }: { facts: readonly (readonly [string, ReactNode])[]; label?: string }) {
  return (
    <dl part="facts" className="sheet-facts" aria-label={label}>
      {facts.map(([name, value]) => (
        <div key={name}>
          <dt part="facts.name">{name}</dt>
          <dd part="facts.value">{value}</dd>
        </div>
      ))}
    </dl>
  );
}
