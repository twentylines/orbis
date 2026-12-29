import './setting-rows.css';
import { IconChevronDown } from '@tabler/icons-react';
import clsx from 'clsx';
import { type ComponentProps, type CSSProperties, type ReactNode, type Ref, useId } from 'react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { SelectionGroup } from '@/components/ui/SelectionGroup/SelectionGroup';
import { Switch } from '@/components/ui/Switch/Switch';
import type { SettingToggle } from '../../hooks/use-autosaved-toggle';
import { useSettingsPreferenceActivity } from '../../pages/settings-save';

/** One card of a settings page: a title, perhaps one button, and rows. */
export function SettingCard({ id, title, action, children }: { id?: string; title: string; action?: ReactNode; children: ReactNode }) {
  const own = useId();
  const heading = id ?? own;
  return (
    <section part="section" className="settings-group setting-card" aria-labelledby={heading}>
      <header className="setting-card-head">
        <h2 id={heading} tabIndex={-1}>
          {title}
        </h2>
        {action}
      </header>
      <div className="setting-rows">{children}</div>
    </section>
  );
}

type RowProps = {
  id?: string;
  className?: string;
  label: ReactNode;
  detail?: ReactNode;
  /** What names the control. */
  labelId?: string;
  htmlFor?: string;
  icon?: ReactNode;
  /** The control is a field, which takes a row of its own where there is little room. */
  field?: boolean;
  problem?: ReactNode;
  children?: ReactNode;
};
export function SettingRow({ id, className, label, detail, labelId, htmlFor, icon, field, problem, children }: RowProps) {
  const own = useId();
  const words = (
    <>
      <strong id={labelId ?? own}>{label}</strong>
      {detail ? <small id={`${labelId ?? own}-detail`}>{detail}</small> : null}
    </>
  );
  return (
    <div part="form.row" id={id} className={clsx('setting-row', className)} data-field={field || undefined} data-icon={icon ? '' : undefined}>
      {icon}
      {htmlFor ? (
        <label part="form.label" className="setting-row-words" htmlFor={htmlFor}>
          {words}
        </label>
      ) : (
        <div className="setting-row-words">{words}</div>
      )}
      {children ? <div className="setting-row-control">{children}</div> : null}
      {problem}
    </div>
  );
}

export function SettingField({
  id,
  label,
  detail,
  ...input
}: Omit<ComponentProps<typeof Input>, 'label'> & { id: string; label: string; detail?: string }) {
  return (
    <SettingRow label={label} detail={detail} labelId={`${id}-label`} htmlFor={id} field>
      <Input id={id} aria-labelledby={`${id}-label`} aria-describedby={detail ? `${id}-label-detail` : undefined} {...input} />
    </SettingRow>
  );
}

export function SettingToggleRow({
  id,
  toggle,
  label,
  detail,
  children,
}: {
  id: string;
  toggle: SettingToggle;
  label: string;
  detail?: ReactNode;
  children?: ReactNode;
}) {
  useSettingsPreferenceActivity(toggle.pending, toggle.saved, Boolean(toggle.retry));
  return (
    <SettingRow
      label={label}
      detail={detail}
      labelId={`${id}-label`}
      htmlFor={id}
      problem={
        toggle.error ? (
          <p className="setting-row-problem" role="alert">
            {toggle.error}{' '}
            {toggle.retry ? (
              <button part="button" type="button" className="btn btn-outline-primary" onClick={toggle.retry}>
                Try again
              </button>
            ) : null}
          </p>
        ) : null
      }
    >
      {children}
      <Switch
        id={id}
        aria-labelledby={`${id}-label`}
        aria-describedby={detail ? `${id}-label-detail` : undefined}
        checked={toggle.checked}
        disabled={toggle.disabled}
        aria-busy={toggle.pending || undefined}
        onCheckedChange={toggle.setChecked}
      />
    </SettingRow>
  );
}

/** Only the switch of a setting that is kept at once. */
export function SettingSwitchRow({
  id,
  label,
  detail,
  before,
  ...control
}: Omit<ComponentProps<typeof Switch>, 'label' | 'id'> & { id?: string; label: string; detail?: ReactNode; before?: ReactNode }) {
  const own = useId();
  const name = `${id ?? own}-label`;
  return (
    <SettingRow label={label} detail={detail} labelId={name} htmlFor={id ?? own}>
      {before}
      <Switch id={id ?? own} aria-labelledby={name} aria-describedby={detail ? `${name}-detail` : undefined} {...control} />
    </SettingRow>
  );
}

/** Something that could not be read, with the way to ask again. */
export function SettingProblem({ children, onRetry }: { children: ReactNode; onRetry?: (() => void) | undefined }) {
  return (
    <InlineFeedback>
      {children}
      {onRetry ? (
        <Button type="button" variant="outline" onClick={onRetry}>
          Try again
        </Button>
      ) : null}
    </InlineFeedback>
  );
}

export type SettingOption<Value extends string> = { value: Value; label: string; icon?: ReactNode; disabled?: boolean };
/** One of a few. All of them are there to see. */
export function SettingChoiceRow<Value extends string>({
  id,
  label,
  detail,
  value,
  options,
  disabled = false,
  busy,
  onChange,
}: {
  id?: string;
  label: string;
  detail?: ReactNode;
  value: Value | undefined;
  options: readonly SettingOption<Value>[];
  disabled?: boolean;
  busy?: boolean;
  onChange: (value: Value) => void;
}) {
  const name = useId();
  return (
    <SettingRow id={id} label={label} detail={detail} labelId={name} field>
      <SelectionGroup
        as="fieldset"
        className="setting-choice equal-choice"
        style={{ '--choices': options.length } as CSSProperties}
        data-long={options.length * Math.max(...options.map((option) => option.label.length)) > 40 || undefined}
        aria-labelledby={name}
        aria-describedby={detail ? `${name}-detail` : undefined}
        aria-busy={busy || undefined}
      >
        {options.map((option) => (
          <button
            key={option.value}
            part="button"
            type="button"
            aria-pressed={value === option.value}
            data-setting-value={option.value}
            disabled={disabled || option.disabled}
            onClick={() => onChange(option.value)}
          >
            {option.icon}
            <span className="orbis-control-label">{option.label}</span>
          </button>
        ))}
      </SelectionGroup>
    </SettingRow>
  );
}

/** A row that opens to show more. */
export function SettingFold({
  id,
  label,
  detail,
  summary,
  children,
}: {
  id?: string;
  label: string;
  detail?: ReactNode;
  summary?: Ref<HTMLElement>;
  children: ReactNode;
}) {
  return (
    <details id={id} className="setting-fold">
      <summary ref={summary} className="setting-row">
        <span className="setting-row-words">
          <strong>{label}</strong>
          {detail ? <small>{detail}</small> : null}
        </span>
        <IconChevronDown className="setting-fold-mark" size={20} aria-hidden="true" />
      </summary>
      <div className="setting-fold-body">{children}</div>
    </details>
  );
}
