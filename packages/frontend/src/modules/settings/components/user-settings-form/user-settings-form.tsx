import { Button } from '@/components/ui/Button';
import type { Input } from '@/components/ui/Input';
import type React from 'react';
import { Suspense, lazy, useRef, useState, type ComponentProps } from 'react';
import { Controller, useForm, type RegisterOptions } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import isFQDN from 'validator/lib/isFQDN';
import { type } from 'arktype';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { useSettingsPreferenceActivity } from '../../pages/settings-save';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import type { useGeneralSettingToggles } from '../../hooks/use-general-setting-toggles';
import type { TranslatableError } from '@/types/error.types';
import { isNetworkField } from '../../helpers/network-change';
import { WaitingApps } from '../waiting-apps/waiting-apps';
import { AppDataFolder } from '../app-data-folder/app-data-folder';
import { TimeFormat } from '../time-format/time-format';
import { WeatherSetting } from '../weather-setting/weather-setting';
import { ServerName } from '../server-name/server-name';
import { SettingCard, SettingField, SettingRow, SettingToggleRow } from '../setting-rows/setting-rows';

const TimeZoneSelector = lazy(() =>
  import('@/components/timezone-selector/timezone-selector').then((module) => ({
    default: module.TimeZoneSelector,
  })),
);

const OWN_FORWARD_AUTH = 'http://runtipi:3000/api/auth/traefik';

const logLevels = ['debug', 'info', 'warn', 'error'] as const;
type LogLevel = (typeof logLevels)[number];
const logLevelNames: Record<LogLevel, string> = { debug: 'Everything', info: 'Normal activity', warn: 'Warnings and errors', error: 'Errors only' };

const settingsSchema = type({
  localDomain: 'string?',
  guestDashboard: 'boolean?',
  timeZone: 'string?',
  advancedSettings: 'boolean?',
  internalIp: 'string.ip.v4?',
  listenIp: 'string.ip.v4?',
  port: '1 <= number.integer <= 65535?',
  sslPort: '1 <= number.integer <= 65535?',
  eventsTimeout: 'number.integer >= 1?',
  maxBackups: '0 <= number.integer <= 100?',
  persistTraefikConfig: 'boolean?',
  domain: 'string?',
  forwardAuthUrl: 'string.url?',
  trustedProxyIps: 'string?',
  logLevel: type.enumerated(...logLevels).optional(),
});

export type SettingsFormValues = {
  localDomain?: string;
  guestDashboard?: boolean;
  timeZone?: string;
  advancedSettings?: boolean;
  internalIp?: string;
  listenIp?: string;
  port?: number;
  sslPort?: number;
  eventsTimeout?: number;
  maxBackups?: number;
  persistTraefikConfig?: boolean;
  domain?: string;
  appDataPath?: string;
  forwardAuthUrl?: string;
  trustedProxyIps?: string;
  logLevel?: LogLevel;
};

interface IProps {
  page: 'general' | 'network';
  onSubmit: (values: SettingsFormValues) => void | Promise<void>;
  initialValues?: Partial<SettingsFormValues>;
  signal?: AbortSignal;
  toggles: ReturnType<typeof useGeneralSettingToggles>;
}

export const UserSettingsForm = (props: IProps) => {
  const { page, onSubmit, initialValues, signal, toggles } = props;
  const { t } = useTranslation();

  const validateFields = (values: SettingsFormValues) => {
    const errors: { [K in keyof SettingsFormValues]?: string } = {};

    if (values.localDomain && !isFQDN(values.localDomain)) {
      errors.localDomain = t('SETTINGS_GENERAL_INVALID_DOMAIN');
    }

    return errors;
  };

  const { guestDashboard: _guests, advancedSettings: _advanced, persistTraefikConfig: _proxy, ...draftValues } = initialValues ?? {};
  const {
    register,
    getValues,
    clearErrors,
    setError,
    control,
    resetField,
    formState: { errors, dirtyFields },
  } = useForm<SettingsFormValues>({ values: draftValues, resetOptions: { keepDirtyValues: true } });
  const advanced = toggles['advanced-settings'].checked;
  type Field = keyof SettingsFormValues;
  const inFlight = useRef(new Set<Field>());
  const [pending, setPending] = useState<ReadonlySet<Field>>(() => new Set());
  const [failed, setFailed] = useState<ReadonlySet<Field>>(() => new Set());
  const [saved, setSaved] = useState(false);
  useSettingsPreferenceActivity(pending.size > 0, saved, failed.size > 0 || Object.keys(dirtyFields).length > 0);

  const commit = async (field: Field, value: SettingsFormValues[Field], changed = dirtyFields[field]) => {
    if (signal?.aborted || !changed || inFlight.current.has(field)) return;
    const patch = { [field]: field === 'forwardAuthUrl' && !value ? OWN_FORWARD_AUTH : value };
    const domainError = validateFields(patch)[field];
    const schema = settingsSchema(patch);
    if (domainError || schema instanceof type.errors) {
      setError(field, { message: domainError ?? (schema instanceof type.errors ? schema.summary : undefined) });
      return;
    }
    clearErrors(field);
    inFlight.current.add(field);
    setPending(new Set(inFlight.current));
    setFailed((current) => new Set([...current].filter((key) => key !== field)));
    try {
      await onSubmit(patch);
      if (signal?.aborted) return;
      if (Object.is(getValues(field), value)) resetField(field, { defaultValue: value });
      setSaved(true);
    } catch (error) {
      if (signal?.aborted) return;
      const { message, intlParams } = error as TranslatableError;
      if (isNetworkField(field)) setError(field, { message: t(message, { ...intlParams, nsSeparator: false }) });
      else setFailed((current) => new Set([...current, field]));
    } finally {
      inFlight.current.delete(field);
      if (!signal?.aborted) setPending(new Set(inFlight.current));
    }
  };

  const preferenceInput = <K extends Field>(field: K, options?: RegisterOptions<SettingsFormValues, K>) => ({
    ...register(field, {
      ...options,
      onBlur: () => void commit(field, getValues(field)),
      onChange: () => clearErrors(field),
    }),
    disabled: pending.has(field),
    onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => {
      if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
      event.preventDefault();
      event.currentTarget.blur();
    },
  });

  const text = (
    field: Exclude<Field, 'appDataPath' | 'guestDashboard' | 'advancedSettings' | 'persistTraefikConfig' | 'timeZone' | 'logLevel'>,
    label: string,
    detail: string | undefined,
    placeholder: string,
    input: Partial<Omit<ComponentProps<typeof Input>, 'label'>> = {},
  ) => (
    <SettingField
      {...preferenceInput(field, input.type === 'number' ? { valueAsNumber: true, required: input.required } : undefined)}
      id={`setting-${field}`}
      label={label}
      detail={detail}
      error={errors[field]?.message}
      placeholder={placeholder}
      {...input}
      required={undefined}
    />
  );
  const problem =
    failed.size > 0 ? (
      <InlineFeedback>
        Not everything was saved.
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            for (const field of failed) void commit(field, getValues(field), true);
          }}
        >
          Retry
        </Button>
      </InlineFeedback>
    ) : null;

  const downloadCertificate = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    window.open('/api/system/certificate');
  };

  if (page === 'network')
    return (
      <form part="form" className="setting-cards" onSubmit={(event) => event.preventDefault()}>
        <SettingCard title="Addresses">
          {text('localDomain', 'Local domain', 'Apps are found at app-name.local-domain', 'orbis.lan')}
          <WaitingApps />
          <SettingRow label="Certificate" detail="For devices that open the local domain with HTTPS">
            <Button id="setting-certificate" type="button" variant="outline" onClick={downloadCertificate}>
              Download
            </Button>
          </SettingRow>
          {advanced ? text('domain', 'Domain', 'Your own domain, pointed at this server', 'example.com') : null}
          {advanced ? text('internalIp', 'Server address', 'Given to apps for their links', '192.168.1.1') : null}
        </SettingCard>
        {advanced ? (
          <>
            <SettingCard title="Ports" tab="Advanced">
              {text('port', 'HTTP', undefined, '80', { type: 'number', max: 65535 })}
              {text('sslPort', 'HTTPS', undefined, '443', { type: 'number', max: 65535 })}
              {text('listenIp', 'Listen on', '0.0.0.0 is every address of this server', '0.0.0.0')}
            </SettingCard>
            <SettingCard title="Proxy" tab="Advanced">
              {text('trustedProxyIps', 'Trusted proxies', 'Reverse proxies in front of Orbis', '192.168.1.10, 10.0.0.0/8')}
              {text(
                'forwardAuthUrl',
                'Sign-in service',
                'For protected apps, such as Authelia or Authentik. Empty is Orbis.',
                'https://auth.example.com/api/authz/forward-auth',
              )}
              <SettingToggleRow
                id="setting-persistTraefikConfig"
                toggle={toggles['persist-proxy']}
                label="Keep my Traefik files"
                detail="Your changes to the proxy configuration stay after a restart"
              />
            </SettingCard>
          </>
        ) : null}
        {problem}
      </form>
    );
  return (
    <form part="form" className="setting-cards" onSubmit={(event) => event.preventDefault()}>
      <SettingCard title="Server" tab="General">
        <ServerName />
        <SettingRow id="setting-time-zone" label="Time zone" labelId="setting-time-zone-label" field>
          <Controller
            control={control}
            name="timeZone"
            defaultValue="Etc/GMT"
            render={({ field: { onChange, value } }) => (
              <Suspense
                fallback={
                  <Select>
                    <SelectTrigger name="timezone" aria-labelledby="setting-time-zone-label">
                      <SelectValue placeholder={t('TIMEZONE_SELECTOR_PLACEHOLDER')} />
                    </SelectTrigger>
                  </Select>
                }
              >
                <TimeZoneSelector
                  labelledBy="setting-time-zone-label"
                  onChange={(next) => {
                    if (next === value || pending.has('timeZone')) return;
                    onChange(next);
                    void commit('timeZone', next, true);
                  }}
                  timeZone={value}
                />
              </Suspense>
            )}
          />
        </SettingRow>
        <TimeFormat />
        <WeatherSetting />
        <SettingToggleRow
          id="setting-advancedSettings"
          toggle={toggles['advanced-settings']}
          label="Advanced settings"
          detail="More options here, under Network and for each app"
        />
      </SettingCard>
      <SettingCard title="Apps">
        <AppDataFolder label="Data folder" saved={initialValues?.appDataPath} />
        {advanced ? (
          <>
            {text('maxBackups', 'Backups to keep', 'For each app. 0 keeps all.', '5', { type: 'number', required: true, min: 0, max: 100 })}
            {text('eventsTimeout', 'Time limit', 'Minutes an app may take to install or start', '5', { type: 'number', required: true })}
          </>
        ) : null}
      </SettingCard>
      {advanced ? (
        <SettingCard title="Logs" tab="Advanced">
          <SettingRow label="Orbis records" detail="Shown under Logs" labelId="setting-logLevel-label" field>
            <Controller
              control={control}
              name="logLevel"
              defaultValue="info"
              render={({ field: { onChange, value } }) => (
                <Select
                  value={value}
                  defaultValue="info"
                  disabled={pending.has('logLevel')}
                  onValueChange={(next: LogLevel) => {
                    if (next === value) return;
                    onChange(next);
                    void commit('logLevel', next, true);
                  }}
                >
                  <SelectTrigger id="setting-logLevel" name="logLevel" aria-labelledby="setting-logLevel-label">
                    <SelectValue placeholder="Orbis records" />
                  </SelectTrigger>
                  <SelectContent>
                    {logLevels.map((level) => (
                      <SelectItem key={level} value={level}>
                        {logLevelNames[level]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
            />
          </SettingRow>
        </SettingCard>
      ) : null}
      {problem}
    </form>
  );
};
