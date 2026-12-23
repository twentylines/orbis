import { Input } from '@/components/ui/Input';
import { useTranslation } from 'react-i18next';
import { HintedLabel, trimmed, type ServiceConfigProps } from './config-fields';

export const EssentialConfig = ({ register, errors, serviceIndex }: Omit<ServiceConfigProps, 'control'>) => {
  const { t } = useTranslation();
  const name = `services.${serviceIndex}` as const;
  const serviceErrors = errors?.services?.[serviceIndex];
  return (
    <div className="row g-4">
      <div className="col-md-6">
        <Input
          {...register(`${name}.name`, trimmed)}
          error={t(serviceErrors?.name?.message as string)}
          label={
            <HintedLabel
              label={t('MULTI_SERVICE_ESSENTIALS_SERVICE_NAME')}
              hint={t('MULTI_SERVICE_ESSENTIALS_SERVICE_NAME_TOOLTIP')}
              anchor="my-service"
            />
          }
          placeholder="my-service"
        />
      </div>
      <div className="col-md-6">
        <Input
          {...register(`${name}.image`, trimmed)}
          error={t(serviceErrors?.image?.message as string)}
          label={<HintedLabel label={t('MULTI_SERVICE_ESSENTIALS_IMAGE')} hint={t('MULTI_SERVICE_ESSENTIALS_IMAGE_TOOLTIP')} anchor="my-image" />}
          placeholder="nginx:latest"
        />
      </div>
      <div className="col-md-6">
        <Input
          {...register(`${name}.internalPort`)}
          error={t(serviceErrors?.internalPort?.message as string)}
          label={
            <HintedLabel
              label={t('MULTI_SERVICE_ESSENTIALS_INTERNAL_PORT')}
              hint={t('MULTI_SERVICE_ESSENTIALS_INTERNAL_PORT_TOOLTIP')}
              anchor="my-internal-port"
            />
          }
          placeholder="8080"
        />
      </div>
    </div>
  );
};
