import './elements.css';
import { Button } from '@/components/ui/Button';
import { Checkbox } from '@/components/ui/Checkbox/Checkbox';
import { Input } from '@/components/ui/Input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/Table/Table';
import type { dynamicComposeSchemaArk } from '@runtipi/common/schemas';
import { IconX } from '@tabler/icons-react';
import clsx from 'clsx';
import type { ComponentProps, ReactNode } from 'react';
import { Controller, type Control, type FieldErrors, type FieldPathByValue, type UseFormRegister } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { Tooltip } from 'react-tooltip';
import { removeTableRow, revealTableAction } from './reveal-table-action';

type ComposeForm = typeof dynamicComposeSchemaArk.infer;

export type ServiceConfigProps = {
  control: Control<ComposeForm>;
  register: UseFormRegister<ComposeForm>;
  serviceIndex: number;
  errors?: FieldErrors<ComposeForm>;
};

export const trimmed = { setValueAs: (value: string) => value.trim() || undefined };

export const HintedLabel = ({ label, hint, anchor }: { label: string; hint: string; anchor: string }) => (
  <>
    <Tooltip className="tooltip" anchorSelect={`.${anchor}`}>
      {hint}
    </Tooltip>
    {label}{' '}
    <span part="form.help" className={`ms-1 form-help ${anchor}`}>
      ?
    </span>
  </>
);

export const InputCell = ({
  width,
  scope,
  className = 'table-row-input',
  ...input
}: ComponentProps<typeof Input> & { width: string; scope?: string }) => (
  <TableCell scope={scope} className={width}>
    <Input {...input} className={className} />
  </TableCell>
);

export const CheckboxCell = ({
  control,
  name,
  defaultValue = false,
  label,
}: {
  control: Control<ComposeForm>;
  name: FieldPathByValue<ComposeForm, boolean | undefined>;
  defaultValue?: boolean;
  label: string;
}) => (
  <TableCell className="w-10 service-config-check-cell">
    <Controller
      control={control}
      name={name}
      defaultValue={defaultValue}
      render={({ field: { value, onChange, ...field } }) => (
        <Checkbox {...field} className="mb-0" checked={value || false} onCheckedChange={onChange} aria-label={label} />
      )}
    />
  </TableCell>
);

export const ConfigTable = ({
  title,
  hint,
  anchor,
  addLabel,
  emptyLabel,
  columns,
  checkColumns = [],
  rows,
  onAdd,
  onRemove,
  children,
}: {
  title: string;
  hint: string;
  anchor: string;
  addLabel: string;
  emptyLabel: string;
  columns: string[];
  checkColumns?: string[];
  rows: { id: string }[];
  onAdd: () => void;
  onRemove: (index: number) => void;
  children: (index: number) => ReactNode;
}) => {
  const { t } = useTranslation();
  return (
    <div className="row g-4">
      <div className="col-12 service-config-group">
        <div className="service-config-toolbar mb-3">
          <div>
            <HintedLabel label={title} hint={hint} anchor={anchor} />
          </div>
          <Button type="button" onClick={onAdd} size="sm">
            {addLabel}
          </Button>
        </div>
        <Table className={clsx('service-config-table border p-1', { 'd-none': rows.length === 0 })}>
          <TableHeader>
            <TableRow>
              {columns.map((column) => (
                <TableHead key={column} className={checkColumns.includes(column) ? 'service-config-check-cell' : undefined}>
                  {column}
                </TableHead>
              ))}
              <TableHead className="service-config-actions-cell" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row, index) => (
              <TableRow key={row.id}>
                {children(index)}
                <TableCell className="service-config-actions-cell">
                  <Button
                    type="button"
                    size="sm"
                    onClick={(event) => removeTableRow(event, () => onRemove(index))}
                    onFocus={revealTableAction}
                    className="btn-action service-config-remove"
                    aria-label={`${t('APP_ACTION_REMOVE')}: ${title} ${index + 1}`}
                  >
                    <IconX size={20} aria-hidden="true" />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {rows.length === 0 && <div className="text-muted small">{emptyLabel}</div>}
      </div>
    </div>
  );
};
