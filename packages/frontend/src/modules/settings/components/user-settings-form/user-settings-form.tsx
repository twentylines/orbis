import { Button } from '@/components/ui/Button';
import { Input } from '@/components/ui/Input';
import { IconAdjustmentsCode } from '@tabler/icons-react';
import type React from 'react';
import { Suspense, lazy, useRef, useState, type ComponentProps } from 'react';
import { Controller, useForm, type RegisterOptions } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { Tooltip } from 'react-tooltip';
import validator from 'validator';
import { type } from 'arktype';
import './user-settings-form.css';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { TimeZoneSuspense } from '@/components/timezone-selector/timezone.suspense';
import { useSettingsPreferenceActivity } from '../../pages/settings-save';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import type { useGeneralSettingToggles } from '../../hooks/use-general-setting-toggles';
import type { TranslatableError } from '@/types/error.types';
import { isNetworkField } from '../../helpers/network-change';
import { WaitingApps } from '../waiting-apps/waiting-apps';
import { AutosavedSettingSwitch } from '../autosaved-setting-switch';

const TimeZoneSelector = lazy(() =>
  import('@/components/timezone-selector/timezone-selector').then((module) => ({
    default: module.TimeZoneSelector,
  })),
);

const OWN_FORWARD_AUTH = 'http://runtipi:3000/api/auth/traefik';

const logLevels = ['debug', 'info', 'warn', 'error'] as const;
type LogLevel = (typeof logLevels)[number];

const settingsSchema = type({
  appsRepoUrl: 'string?',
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
  appDataPath: 'string?',
  forwardAuthUrl: 'string.url?',
  trustedProxyIps: 'string?',
  logLevel: type.enumerated(...logLevels).optional(),
});

export type SettingsFormValues = {
  appsRepoUrl?: string;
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
  onSubmit: (values: SettingsFormValues) => void | Promise<void>;
  initialValues?: Partial<SettingsFormValues>;
  signal?: AbortSignal;
  toggles: ReturnType<typeof useGeneralSettingToggles>;
  /** The new address of Orbis, as long as this page cannot read it. */
  unreadable?: string | null;
}

export const UserSettingsForm = (props: IProps) => {
  const { onSubmit, initialValues, signal, toggles, unreadable } = props;
  const { t } = useTranslation();

  const validateFields = (values: SettingsFormValues) => {
    const errors: { [K in keyof SettingsFormValues]?: string } = {};

    if (values.localDomain && !validator.isFQDN(values.localDomain)) {
      errors.localDomain = t('SETTINGS_GENERAL_INVALID_DOMAIN');
    }

    if (values.appsRepoUrl && !validator.isURL(values.appsRepoUrl)) {
      errors.appsRepoUrl = t('SETTINGS_GENERAL_INVALID_URL');
    }

    return errors;
  };

  const { guestDashboard: guestDashboardEnabled, advancedSettings: _advanced, persistTraefikConfig: _proxy, ...draftValues } = initialValues ?? {};
  const {
    register,
    getValues,
    clearErrors,
    setError,
    control,
    resetField,
    formState: { errors, dirtyFields },
  } = useForm<SettingsFormValues>({ values: draftValues, resetOptions: { keepDirtyValues: true } });
  const guestDashboard = toggles['guest-dashboard'];
  const advancedSettings = toggles['advanced-settings'].checked;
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

  const hinted = (name: string, label: string, hint: string) => (
    <>
      {label}
      <Tooltip className="tooltip" anchorSelect={`.${name}-hint`}>
        {hint}
      </Tooltip>
      <span className={`ms-1 form-help ${name}-hint`}>?</span>
    </>
  );
  const textSetting = <K extends Exclude<Field, 'guestDashboard' | 'advancedSettings' | 'persistTraefikConfig'>>(
    field: K,
    label: ReturnType<typeof hinted>,
    placeholder: string,
    { options, ...input }: Partial<ComponentProps<typeof Input>> & { options?: RegisterOptions<SettingsFormValues, K> } = {},
  ) => (
    <>
      <Input
        {...preferenceInput(field, options)}
        id={`setting-${field}`}
        label={label}
        error={errors[field]?.message}
        placeholder={placeholder}
        {...input}
      />
      {unreadable && pending.has(field) && isNetworkField(field) && (
        <InlineFeedback variant="warning">
          {t('SETTINGS_GENERAL_NEW_ADDRESS_UNREADABLE', { address: unreadable })}
          <Button asChild variant="outline">
            <a href={unreadable} target="_blank" rel="noreferrer">
              {t('SETTINGS_GENERAL_NEW_ADDRESS_OPEN')}
            </a>
          </Button>
        </InlineFeedback>
      )}
    </>
  );
  const numeric = { type: 'number', options: { valueAsNumber: true } };
  const required = { type: 'number', options: { valueAsNumber: true, required: true } };

  const downloadCertificate = (e: React.MouseEvent<HTMLButtonElement>) => {
    e.preventDefault();
    window.open('/api/system/certificate');
  };

  return (
    <form className="settings-general-form flex flex-col mt-2" onSubmit={(event) => event.preventDefault()}>
      <fieldset className="settings-save-fields">
        <div className="settings-general-toggles">
          <div className="settings-guest-dashboard">
            <AutosavedSettingSwitch
              id="setting-guestDashboard"
              toggle={guestDashboard}
              label={hinted('guest-dashboard', t('SETTINGS_GENERAL_GUEST_DASHBOARD'), t('SETTINGS_GENERAL_GUEST_DASHBOARD_HINT'))}
            />
            {guestDashboardEnabled && guestDashboard.checked && (
              <Button asChild variant="outline">
                <Link to="/apps" aria-label="Manage shared applications">
                  Manage
                </Link>
              </Button>
            )}
          </div>
          <div>
            <AutosavedSettingSwitch
              id="setting-advancedSettings"
              toggle={toggles['advanced-settings']}
              label={hinted('advanced-settings', t('SETTINGS_GENERAL_ADVANCED_SETTINGS_TITLE'), t('SETTINGS_GENERAL_ADVANCED_SETTINGS_SUBTITLE'))}
            />
          </div>
        </div>
        <div className="mb-3">
          {textSetting(
            'appsRepoUrl',
            hinted('apps-repo', t('SETTINGS_GENERAL_APPS_REPO'), t('SETTINGS_GENERAL_APPS_REPO_HINT')),
            'https://github.com/runtipi/runtipi-appstore',
          )}
        </div>
        <div>
          <Controller
            control={control}
            name="timeZone"
            defaultValue="Etc/GMT"
            render={({ field: { onChange, value } }) => (
              <Suspense fallback={<TimeZoneSuspense />}>
                <div id="setting-time-zone">
                  <TimeZoneSelector
                    onChange={(next) => {
                      if (next === value || pending.has('timeZone')) return;
                      onChange(next);
                      void commit('timeZone', next, true);
                    }}
                    timeZone={value}
                  />
                </div>
              </Suspense>
            )}
          />
        </div>
        <div className="mb-3">
          {textSetting(
            'localDomain',
            hinted('local-domain', t('SETTINGS_GENERAL_LOCAL_DOMAIN'), t('SETTINGS_GENERAL_LOCAL_DOMAIN_HINT')),
            'orbis.lan',
            { disabled: !advancedSettings || pending.has('localDomain') },
          )}
          <WaitingApps />
          <Button id="setting-certificate" className="mt-2 mb-2" onClick={downloadCertificate}>
            {t('SETTINGS_GENERAL_DOWNLOAD_CERTIFICATE')}
          </Button>
        </div>
        {advancedSettings && (
          <div>
            <div className="d-flex mb-2">
              <IconAdjustmentsCode className="me-2" />
              <h2 className="text-2xl font-bold mb-0">{t('SETTINGS_GENERAL_ADVANCED_SETTINGS_TITLE')}</h2>
            </div>
            <p className="mb-4">{t('SETTINGS_GENERAL_ADVANCED_SETTINGS_SUBTITLE')}</p>
            <div className="mb-3">
              <AutosavedSettingSwitch
                id="setting-persistTraefikConfig"
                className="mb-3"
                toggle={toggles['persist-proxy']}
                label={hinted(
                  'persist-traefik-config',
                  t('SETTINGS_GENERAL_PERSIST_TRAEFIK_CONFIG'),
                  t('SETTINGS_GENERAL_PERSIST_TRAEFIK_CONFIG_HINT'),
                )}
              />
            </div>
            <div className="mb-3">
              {textSetting('domain', hinted('domain', t('SETTINGS_GENERAL_DOMAIN'), t('SETTINGS_GENERAL_DOMAIN_HINT')), 'example.com')}
            </div>
            <div className="mb-3">
              {textSetting(
                'internalIp',
                hinted('internal-ip', t('SETTINGS_GENERAL_INTERNAL_IP'), t('SETTINGS_GENERAL_INTERNAL_IP_HINT')),
                '192.168.1.1',
              )}
            </div>
            <div className="mb-3">
              {textSetting('listenIp', hinted('listen-ip', t('SETTINGS_GENERAL_LISTEN_IP'), t('SETTINGS_GENERAL_LISTEN_IP_HINT')), '0.0.0.0')}
            </div>
            <div className="mb-3">
              {textSetting('port', hinted('port', t('SETTINGS_GENERAL_PORT'), t('SETTINGS_GENERAL_PORT_HINT')), '80', { ...numeric, max: 65535 })}
            </div>
            <div className="mb-3">
              {textSetting('sslPort', hinted('sslPort', t('SETTINGS_GENERAL_SSL_PORT'), t('SETTINGS_GENERAL_SSL_PORT_HINT')), '443', {
                ...numeric,
                max: 65535,
              })}
            </div>
            <div className="mb-3">
              {textSetting(
                'eventsTimeout',
                hinted('events-timeout', t('SETTINGS_GENERAL_EVENTS_TIMEOUT'), t('SETTINGS_GENERAL_EVENTS_TIMEOUT_HINT')),
                '5',
                required,
              )}
            </div>
            <div className="mb-3">
              {textSetting('maxBackups', hinted('max-backups', t('SETTINGS_GENERAL_MAX_BACKUPS'), t('SETTINGS_GENERAL_MAX_BACKUPS_HINT')), '5', {
                ...required,
                min: 0,
                max: 100,
              })}
            </div>
            <div className="mb-3">
              {textSetting(
                'appDataPath',
                hinted('app-data-path', t('SETTINGS_GENERAL_APP_DATA_PATH'), t('SETTINGS_GENERAL_APP_DATA_PATH_HINT')),
                '/path/to/app/data',
                { disabled: true },
              )}
            </div>
            <div className="mb-3">
              {textSetting(
                'forwardAuthUrl',
                hinted('forward-auth-url', t('SETTINGS_GENERAL_FORWARD_AUTH_URL'), t('SETTINGS_GENERAL_FORWARD_AUTH_URL_HINT')),
                'https://auth.example.com/api/authz/forward-auth',
              )}
              <p className="form-text text-muted">{t('SETTINGS_GENERAL_FORWARD_AUTH_URL_TAILSCALE')}</p>
            </div>
            <div className="mb-3">
              {textSetting(
                'trustedProxyIps',
                hinted('trusted-proxies', t('SETTINGS_GENERAL_TRUSTED_PROXIES'), t('SETTINGS_GENERAL_TRUSTED_PROXIES_HINT')),
                '192.168.1.10, 10.0.0.0/8',
              )}
            </div>
            <div className="mb-3">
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
                    <SelectTrigger id="setting-logLevel" className="mb-3" name="logLevel" label={t('SETTINGS_GENERAL_LOG_LEVEL')}>
                      <SelectValue placeholder="Log level" />
                    </SelectTrigger>
                    <SelectContent>
                      {logLevels.map((level) => (
                        <SelectItem key={level} value={level}>
                          {level}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
            </div>
          </div>
        )}
        {failed.size > 0 && (
          <InlineFeedback>
            Some preferences could not be saved. Your changes are still here.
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
        )}
      </fieldset>
    </form>
  );
};
