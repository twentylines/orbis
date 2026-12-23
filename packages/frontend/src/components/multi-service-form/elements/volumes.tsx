import { useFieldArray } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { CheckboxCell, ConfigTable, InputCell, trimmed, type ServiceConfigProps } from './config-fields';

export const VolumesConfig = ({ errors, serviceIndex, control, register }: ServiceConfigProps) => {
  const { t } = useTranslation();
  const name = `services.${serviceIndex}.volumes` as const;
  const { fields, append, remove } = useFieldArray({ control, name });
  const rowErrors = errors?.services?.[serviceIndex]?.volumes;
  const checks = [
    { key: 'readOnly', label: t('MULTI_SERVICE_VOLUMES_READ_ONLY') },
    { key: 'shared', label: t('MULTI_SERVICE_VOLUMES_SHARED') },
    { key: 'private', label: t('MULTI_SERVICE_VOLUMES_PRIVATE') },
  ] as const;
  const checkColumns = checks.map(({ label }) => label);

  return (
    <ConfigTable
      title={t('MULTI_SERVICE_VOLUMES_TITLE')}
      hint={t('MULTI_SERVICE_VOLUMES_TITLE_TOOLTIP')}
      anchor="my-volumes"
      addLabel={t('MULTI_SERVICE_VOLUMES_ADD_VOLUME')}
      emptyLabel={t('MULTI_SERVICE_VOLUMES_NO_VOUNG')}
      columns={[t('MULTI_SERVICE_VOLUMES_HOST_PATH'), t('MULTI_SERVICE_VOLUMES_CONTAINER_PATH'), ...checkColumns]}
      checkColumns={checkColumns}
      rows={fields}
      onAdd={() => append({ containerPath: '/', hostPath: '/' })}
      onRemove={remove}
    >
      {(index) => (
        <>
          <InputCell
            {...register(`${name}.${index}.hostPath`, trimmed)}
            scope="row"
            width="w-30"
            aria-label={`${t('MULTI_SERVICE_VOLUMES_HOST_PATH')} ${index + 1}`}
            error={t(rowErrors?.[index]?.hostPath?.message as string)}
            placeholder="/host/path"
          />
          <InputCell
            {...register(`${name}.${index}.containerPath`, trimmed)}
            width="w-30"
            aria-label={`${t('MULTI_SERVICE_VOLUMES_CONTAINER_PATH')} ${index + 1}`}
            error={t(rowErrors?.[index]?.containerPath?.message as string)}
            placeholder="/container/path"
          />
          {checks.map(({ key, label }) => (
            <CheckboxCell key={key} control={control} name={`${name}.${index}.${key}`} label={`${label} ${index + 1}`} />
          ))}
        </>
      )}
    </ConfigTable>
  );
};
