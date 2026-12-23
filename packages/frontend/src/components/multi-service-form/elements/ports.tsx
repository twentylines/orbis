import { useFieldArray } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { CheckboxCell, ConfigTable, InputCell, trimmed, type ServiceConfigProps } from './config-fields';

export const PortsConfig = ({ errors, serviceIndex, control, register }: ServiceConfigProps) => {
  const { t } = useTranslation();
  const name = `services.${serviceIndex}.addPorts` as const;
  const { fields, append, remove } = useFieldArray({ control, name });
  const rowErrors = errors?.services?.[serviceIndex]?.addPorts;
  const checkColumns = [t('MULTI_SERVICE_PORTS_TCP'), t('MULTI_SERVICE_PORTS_UDP')];

  return (
    <ConfigTable
      title={t('MULTI_SERVICE_PORTS_TITLE')}
      hint={t('MULTI_SERVICE_PORTS_TITLE_TOOLTIP')}
      anchor="my-ports"
      addLabel={t('MULTI_SERVICE_PORTS_ADD_PORT')}
      emptyLabel={t('MULTI_SERVICE_PORTS_NO_PORTS')}
      columns={[t('MULTI_SERVICE_PORTS_HOST_PORT'), t('MULTI_SERVICE_PORTS_CONTAINER_PORT'), ...checkColumns, t('MULTI_SERVICE_PORTS_INTERFACE')]}
      checkColumns={checkColumns}
      rows={fields}
      onAdd={() => append({ containerPort: 8080, hostPort: 8080 })}
      onRemove={remove}
    >
      {(index) => (
        <>
          <InputCell
            {...register(`${name}.${index}.hostPort`)}
            scope="row"
            width="w-30"
            aria-label={`${t('MULTI_SERVICE_PORTS_HOST_PORT')} ${index + 1}`}
            error={t(rowErrors?.[index]?.hostPort?.message as string)}
            placeholder="8080"
          />
          <InputCell
            {...register(`${name}.${index}.containerPort`)}
            width="w-30"
            aria-label={`${t('MULTI_SERVICE_PORTS_CONTAINER_PORT')} ${index + 1}`}
            error={t(rowErrors?.[index]?.containerPort?.message as string)}
            placeholder="8080"
          />
          <CheckboxCell control={control} name={`${name}.${index}.tcp`} defaultValue label={`TCP ${index + 1}`} />
          <CheckboxCell control={control} name={`${name}.${index}.udp`} defaultValue label={`UDP ${index + 1}`} />
          <InputCell
            {...register(`${name}.${index}.interface`, trimmed)}
            width="w-30"
            aria-label={`${t('MULTI_SERVICE_PORTS_INTERFACE')} ${index + 1}`}
            error={rowErrors?.[index]?.interface?.message}
            placeholder="eth0"
            className=""
          />
        </>
      )}
    </ConfigTable>
  );
};
