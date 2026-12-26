import clsx from 'clsx';
import type * as React from 'react';
import { Fragment, useId } from 'react';
import './input.css';

interface IProps extends React.InputHTMLAttributes<HTMLInputElement> {
  error?: string;
  label?: string | React.ReactNode;
  isInvalid?: boolean;
  groupPrefix?: string | React.ReactNode;
  groupSuffix?: string | React.ReactNode;
  groupClassName?: string;
  ref?: React.Ref<HTMLInputElement>;
}

const TextAffix = ({ text }: { text: string }) => (
  <span className="input-group-text">
    {[...text.matchAll(/[^./:-]+[./:-]*|[./:-]+/g)].map((part) => (
      <Fragment key={part.index}>
        {part[0]}
        <wbr />
      </Fragment>
    ))}
  </span>
);

export const InputGroup = ({
  name,
  id: providedId,
  label,
  error,
  type = 'text',
  className,
  isInvalid,
  groupPrefix,
  groupSuffix,
  groupClassName,
  ...rest
}: IProps) => {
  const generatedId = useId();
  const controlId = providedId ?? name ?? generatedId;
  const errorId = error ? `${controlId}-error` : undefined;
  let prefix = groupPrefix;
  if (typeof groupPrefix === 'string') {
    prefix = <TextAffix text={groupPrefix} />;
  }
  let suffix = groupSuffix;
  if (typeof groupSuffix === 'string') {
    suffix = <TextAffix text={groupSuffix} />;
  }

  return (
    <div
      {...(label ? { part: 'form.row' } : undefined)}
      data-invalid={(Boolean(label) && Boolean(error || isInvalid)) || undefined}
      data-disabled={(Boolean(label) && rest.disabled) || undefined}
      className={clsx('orbis-input-field', className)}
    >
      {label && (
        <label part="form.label" htmlFor={controlId} className="form-label">
          {label}
        </label>
      )}
      <div part={groupClassName && 'field.box'} className={groupClassName ?? 'input-group orbis-input-group'}>
        {prefix}
        <input
          part="field"
          suppressHydrationWarning
          aria-label={label ? undefined : name}
          aria-invalid={Boolean(error || isInvalid)}
          aria-describedby={errorId}
          type={type}
          name={name}
          id={controlId}
          className={clsx('form-control', { 'is-invalid is-invalid-lite': error || isInvalid })}
          {...rest}
        />
        {suffix}
      </div>
      {error && (
        <div part="form.problem" id={errorId} className="invalid-feedback d-block">
          {error}
        </div>
      )}
    </div>
  );
};
