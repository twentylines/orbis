import { Input } from '@/components/ui/Input';
import { Switch } from '@/components/ui/Switch/Switch';
import { Controller } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { HintedLabel, trimmed, type ServiceConfigProps } from './config-fields';

export const AdvancedConfig = ({ register, errors, control, serviceIndex }: ServiceConfigProps) => {
  const { t } = useTranslation();
  const name = `services.${serviceIndex}` as const;
  const inputs = [
    {
      key: 'networkMode',
      label: t('MULTI_SERVICE_ADVANCED_NETWORK_MODE'),
      hint: t('MULTI_SERVICE_ADVANCED_NETWORK_MODE_TOOLTIP'),
      anchor: 'my-network-mode',
      placeholder: 'bridge',
    },
    {
      key: 'workingDir',
      label: t('MULTI_SERVICE_ADVANCED_WORKING_DIR'),
      hint: t('MULTI_SERVICE_ADVANCED_WORKING_DIR_TOOLTIP'),
      anchor: 'my-working-dir',
      placeholder: '/app',
    },
    {
      key: 'user',
      label: t('MULTI_SERVICE_ADVANCED_USER'),
      hint: t('MULTI_SERVICE_ADVANCED_USER_TOOLTIP'),
      anchor: 'my-user',
      placeholder: '1000',
    },
    {
      key: 'hostname',
      label: t('MULTI_SERVICE_ADVANCED_HOSTNAME'),
      hint: t('MULTI_SERVICE_ADVANCED_HOSTNAME_TOOLTIP'),
      anchor: 'my-hostname',
      placeholder: 'my-container',
    },
  ] as const;
  return (
    <div className="row g-4">
      {inputs.map(({ key, label, hint, anchor, placeholder }) => (
        <div key={key} className="col-md-6">
          <Input
            {...register(`${name}.${key}`, key === 'workingDir' ? { setValueAs: (value) => value || undefined } : trimmed)}
            error={errors?.services?.[serviceIndex]?.[key]?.message}
            label={<HintedLabel label={label} hint={hint} anchor={anchor} />}
            placeholder={placeholder}
          />
        </div>
      ))}
      <div className="col-md-6">
        <Controller
          control={control}
          name={`${name}.privileged`}
          defaultValue={false}
          render={({ field: { onChange, value, ref, ...rest } }) => (
            <Switch
              ref={ref}
              checked={value}
              onCheckedChange={onChange}
              {...rest}
              label={
                <HintedLabel
                  label={t('MULTI_SERVICE_ADVANCED_PRIVILEGED_MODE')}
                  hint={t('MULTI_SERVICE_ADVANCED_PRIVILEGED_MODE_TOOLTIP')}
                  anchor="my-privileged"
                />
              }
            />
          )}
        />
      </div>
    </div>
  );
};
