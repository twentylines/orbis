import { useFieldArray } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { ConfigTable, InputCell, trimmed, type ServiceConfigProps } from './config-fields';

export const EnvironmentConfig = ({ errors, serviceIndex, control, register }: ServiceConfigProps) => {
  const { t } = useTranslation();
  const name = `services.${serviceIndex}.environment` as const;
  const { fields, append, remove } = useFieldArray({ control, name });
  const rowErrors = errors?.services?.[serviceIndex]?.environment;

  return (
    <ConfigTable
      title={t('MULTI_SERVICE_ENVIRONMENT_TITLE')}
      hint={t('MULTI_SERVICE_ENVIRONMENT_TITLE_TOOLTIP')}
      anchor="my-env-vars"
      addLabel={t('MULTI_SERVICE_ENVIRONMENT_ADD_VARIABLE')}
      emptyLabel={t('MULTI_SERVICE_ENVIRONMENT_NO_VARIABLES')}
      columns={[t('MULTI_SERVICE_ENVIRONMENT_KEY'), t('MULTI_SERVICE_ENVIRONMENT_VALUE')]}
      rows={fields}
      onAdd={() => append({ key: '', value: '' })}
      onRemove={remove}
    >
      {(index) => (
        <>
          <InputCell
            {...register(`${name}.${index}.key`, trimmed)}
            scope="row"
            width="w-50"
            aria-label={`${t('MULTI_SERVICE_ENVIRONMENT_KEY')} ${index + 1}`}
            error={t(rowErrors?.[index]?.key?.message as string)}
            placeholder="KEY"
          />
          <InputCell
            {...register(`${name}.${index}.value`, trimmed)}
            width="w-50"
            aria-label={`${t('MULTI_SERVICE_ENVIRONMENT_VALUE')} ${index + 1}`}
            error={t(rowErrors?.[index]?.value?.message as string)}
            placeholder="value"
          />
        </>
      )}
    </ConfigTable>
  );
};
