import { portChanges } from '@/desktop/port-changes';
import { reviewPorts, type PortReview } from './port-review';
import { useErrorToast } from '@/lib/hooks/use-error-toast';
import type { AppContextDto, GetRandomPortResponse } from '@/api-client';
import { getRandomPortMutation } from '@/api-client/@tanstack/react-query.gen';
import { Button } from '@/components/ui/Button';
import { Input, InputGroup } from '@/components/ui/Input';
import { Switch } from '@/components/ui/Switch/Switch';
import { useAppContext } from '@/context/app-context';
import type { AppInfo, FormField } from '@/types/app.types';
import { extractAppUrn } from '@/utils/app-helpers';
import type { AppUrn } from '@runtipi/common/types';
import { useMutation } from '@tanstack/react-query';
import React, { useEffect, useImperativeHandle, useRef } from 'react';
import { flushSync } from 'react-dom';
import { Controller, useForm } from 'react-hook-form';
import { useTranslation } from 'react-i18next';
import { Tooltip } from 'react-tooltip';
import { useUnsavedWork } from '@/desktop/page-frame';
import { hiddenTypes, installFieldDefault, validateAppConfig } from './form-validators';
import { catalogueInstallDefaults, catalogueRequiresDomain } from '../../helpers/catalogue-compatibility';
import { InstallFormField } from './install-form-field';
import { MoreOptions } from './more-options';

interface IProps {
  formFields?: FormField[];
  onSubmit: (values: FormValues) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSubmitUnchanged?: () => void;
  initialValues?: { [key: string]: unknown } & { forcePull?: boolean };
  info: AppInfo;
  loading?: boolean;
  formId: string;
  /** Shows only what the app asks for. Everything that already has an answer waits behind Options. */
  compact?: boolean;
  targetSettings?: InstallSettings;
  getTargetPort?: () => Promise<GetRandomPortResponse>;
}

export type InstallFormValidationResult = { valid: true; values: FormValues } | { valid: false; firstInvalidField?: string };

export type InstallFormValidationHandle = {
  validate: () => Promise<InstallFormValidationResult>;
  focusFirstInvalid: () => void;
};

export type InstallSettings = Pick<AppContextDto['userSettings'], 'guestDashboard' | 'localDomain' | 'internalIp' | 'domain' | 'maxBackups'>;

export type FormValues = {
  port?: string;
  exposed: boolean;
  exposedLocal: boolean;
  openPort: boolean;
  domain?: string;
  localSubdomain?: string;
  isVisibleOnGuestDashboard?: boolean;
  enableAuth: boolean;
  maxBackups?: number;
  forcePull?: boolean;
  [key: string]: unknown;
};

const typeFilter = (field: FormField) => !hiddenTypes.includes(field.type);

export const InstallForm = React.forwardRef<InstallFormValidationHandle, IProps>(
  (
    { formFields = [], info, onSubmit, onDirtyChange, onSubmitUnchanged, initialValues, loading, formId, compact, targetSettings, getTargetPort },
    ref,
  ) => {
    const { t } = useTranslation();
    const showError = useErrorToast();
    const { userSettings } = useAppContext();
    const requiresAuth = info.compatibility?.requires_auth === true;
    const requiresDomain = catalogueRequiresDomain(info);
    const formDefaults = catalogueInstallDefaults(info, initialValues);
    const fieldPrefix = React.useId();
    const fieldId = (name: string) => `${fieldPrefix}-${name}`;
    const { guestDashboard, localDomain, internalIp, domain, maxBackups: globalMaxBackups } = targetSettings ?? userSettings;

    const {
      register,
      handleSubmit,
      formState: { errors, isDirty, dirtyFields },
      setValue,
      watch,
      setError,
      clearErrors,
      control,
      trigger,
      getValues,
      getFieldState,
      setFocus,
    } = useForm<FormValues>({
      defaultValues: formDefaults,
    });
    const submission = React.useRef<AbortController | undefined>(undefined);
    const [review, setReview] = React.useState<PortReview>({});
    useEffect(() => {
      if (targetSettings) return;
      let timer: ReturnType<typeof setTimeout>;
      let controller: AbortController | undefined;
      const check = () => {
        submission.current?.abort();
        controller?.abort();
        clearTimeout(timer);
        timer = setTimeout(async () => {
          const current = new AbortController();
          controller = current;
          const result = await reviewPorts(info.urn, getValues(), current.signal);
          if (!current.signal.aborted) setReview(result);
        }, 180);
      };
      check();
      const subscription = watch(check);
      return () => {
        clearTimeout(timer);
        controller?.abort();
        submission.current?.abort();
        subscription.unsubscribe();
      };
    }, [info.urn, getValues, watch, targetSettings]);
    const typed = dirtyFields.port && review.field === 'port' && review.port;
    const conflict = review.error || (typed ? t('APP_PORT_TRY', { from: getValues('port'), to: typed }) : undefined);
    const notice = conflict || portChanges(review.notices, info.name, true);
    const edited = Object.keys(dirtyFields).length > 0;
    useEffect(() => onDirtyChange?.(edited), [edited, onDirtyChange]);
    useUnsavedWork(edited && !onDirtyChange && !loading);
    const visible = formFields.filter(typeFilter);
    const asked = compact ? visible.filter((field) => field.required) : visible;
    const askedNames = new Set([...asked.map((field) => field.env_variable), ...(info.force_expose ? ['domain'] : [])]);
    const [isMoreOpen, setMoreOpen] = React.useState(false);
    /** A hidden field can neither be focused nor show what is wrong with it. */
    const reveal = () => {
      if (!compact || isMoreOpen) return;
      flushSync(() => setMoreOpen(true));
      // The popup is still growing when the field gets the focus.
      setTimeout(() => document.activeElement?.closest('[data-more-options]') && document.activeElement.scrollIntoView({ block: 'center' }), 460);
    };
    const firstInvalidField = useRef<string | undefined>(undefined);
    const parentErrorFields = useRef(new Set<string>());
    const watchExposed = watch('exposed', Boolean(formDefaults?.exposed));
    const watchOpenPort = watch('openPort', Boolean(formDefaults?.openPort ?? (!info.force_expose && !requiresDomain)));
    const watchExposedLocal = watch('exposedLocal', Boolean(formDefaults?.exposedLocal));

    const { appName } = extractAppUrn(info.urn as AppUrn);

    useEffect(() => {
      if (initialValues && !isDirty) {
        for (const [key, value] of Object.entries(catalogueInstallDefaults(info, initialValues) ?? {})) {
          setValue(key, value as string);
        }
      }
      if (requiresAuth) setValue('enableAuth', true);
      if (requiresDomain) {
        setValue('openPort', false);
        if (!watchExposed) setValue('exposedLocal', true);
      }
      if (info.force_expose) {
        setValue('exposed', true);
        setValue('openPort', false);
      }
    }, [initialValues, isDirty, setValue, info, requiresAuth, requiresDomain, watchExposed]);

    const randomPortMutation = useMutation({
      ...getRandomPortMutation(),
      meta: { invalidates: false },
      ...(getTargetPort ? { mutationFn: getTargetPort } : {}),
      onError: showError,
      onSuccess: (data: GetRandomPortResponse) => {
        setValue('port', data.port.toString(), { shouldDirty: true });
      },
    });

    const renderField = (field: FormField) => {
      return (
        <InstallFormField
          id={fieldId(field.env_variable)}
          loading={loading}
          initialValue={(initialValues ? initialValues[field.env_variable] : field.default) as string}
          register={register}
          field={initialValues ? field : installFieldDefault(field)}
          control={control}
          key={field.env_variable}
          error={errors[field.env_variable]?.message}
        />
      );
    };

    const renderSwitch = ({
      name,
      label,
      disabled,
      defaultValue,
      hint,
    }: {
      name: 'exposed' | 'exposedLocal' | 'enableAuth' | 'openPort' | 'isVisibleOnGuestDashboard' | 'forcePull';
      label: string;
      disabled?: boolean;
      defaultValue?: boolean;
      hint?: { id: string; text: string };
    }) => (
      <Controller
        control={control}
        name={name}
        defaultValue={defaultValue}
        render={({ field: { onChange, value, ref, ...props } }) => (
          <Switch
            {...props}
            className="mb-3"
            ref={ref}
            checked={value ?? false}
            onCheckedChange={onChange}
            disabled={disabled}
            label={
              hint ? (
                <>
                  {label}
                  <Tooltip className="tooltip" id={fieldId(hint.id)}>
                    {hint.text}
                  </Tooltip>
                  <span part="form.help" className="ms-1 form-help" data-tooltip-id={fieldId(hint.id)}>
                    ?
                  </span>
                </>
              ) : (
                label
              )
            }
          />
        )}
      />
    );

    const renderExposeForm = () => (
      <>
        {renderSwitch({ name: 'exposed', label: t('APP_INSTALL_FORM_EXPOSE_APP'), disabled: loading || info.force_expose, defaultValue: false })}
        {watchExposed && (
          <div className="mb-3">
            <Input
              id={fieldId('domain')}
              {...register('domain')}
              label={t('APP_INSTALL_FORM_DOMAIN_NAME')}
              error={errors.domain?.message}
              disabled={loading}
              placeholder={domain ? `${appName}.${domain}` : `${appName}.example.com`}
            />
            <p className="form-text text-muted">{t('APP_INSTALL_FORM_DOMAIN_NAME_HINT')}</p>
          </div>
        )}
      </>
    );

    const renderDynamicConfigProxyForm = () => (
      <>
        {renderSwitch({
          name: 'exposedLocal',
          label: t('APP_INSTALL_FORM_EXPOSE_LOCAL'),
          disabled: loading || (requiresDomain && !watchExposed),
          hint: {
            id: 'expose-local-hint',
            text: t('APP_INSTALL_FORM_EXPOSE_LOCAL_HINT', {
              domain: localDomain,
              appId: info.urn.split(':').join('-'),
            }),
          },
        })}
        {watchExposedLocal && (
          <div className="mb-3">
            <InputGroup
              id={fieldId('localSubdomain')}
              groupPrefix="https://"
              groupSuffix={`.${localDomain}`}
              {...register('localSubdomain')}
              defaultValue={requiresDomain ? info.urn.replace(/[^a-zA-Z0-9-]/g, '-').slice(0, 63) : undefined}
              label={t('APP_INSTALL_FORM_LOCAL_SUBDOMAIN')}
              error={errors.localSubdomain?.message}
              disabled={loading}
              placeholder={info.urn.split(':').join('-')}
            />
          </div>
        )}
        {renderSwitch({
          name: 'enableAuth',
          label: t('APP_INSTALL_FORM_ENABLE_AUTH'),
          disabled: loading || requiresAuth,
          hint: { id: 'enable-auth-hint', text: t('APP_INSTALL_FORM_ENABLE_AUTH_HINT') },
        })}
      </>
    );

    const validate = async (values: FormValues) => {
      const validationErrors = validateAppConfig(values, formFields);
      let focusFirst = true;
      if (Object.entries(validationErrors).some(([key, value]) => value && !askedNames.has(key))) reveal();

      for (const [key, value] of Object.entries(validationErrors)) {
        if (value) {
          setError(key, { message: t(value.messageKey, value.params) }, { shouldFocus: focusFirst });
          focusFirst = false;
        }
      }

      if (Object.keys(validationErrors).length === 0) {
        if (!targetSettings) {
          submission.current?.abort();
          const current = new AbortController();
          submission.current = current;
          const checked = await reviewPorts(info.urn, values, current.signal);
          if (current.signal.aborted) return;
          setReview(checked);
          if (checked.error || (dirtyFields.port && checked.field === 'port' && checked.port)) return reveal();
        }
        onSubmit(values);
      }
    };

    const validateForParent = async (): Promise<InstallFormValidationResult> => {
      const formIsValid = await trigger(undefined, { shouldFocus: false });
      const values = getValues();
      const validationErrors = validateAppConfig(values, formFields);
      const customErrors = Object.entries(validationErrors).filter((entry): entry is [string, NonNullable<(typeof entry)[1]>] => Boolean(entry[1]));
      const customErrorFields = new Set(customErrors.map(([key]) => key));
      for (const key of parentErrorFields.current) {
        if (!customErrorFields.has(key)) clearErrors(key);
      }
      for (const [key, value] of customErrors) {
        setError(key, { message: t(value.messageKey, value.params) }, { shouldFocus: false });
      }
      parentErrorFields.current = customErrorFields;
      const registeredError = Object.keys(values).find((key) => getFieldState(key).invalid);
      firstInvalidField.current = customErrors[0]?.[0] ?? registeredError;
      if (!formIsValid || customErrors.length) return { valid: false, firstInvalidField: firstInvalidField.current };
      return { valid: true, values };
    };

    useImperativeHandle(ref, () => ({
      validate: validateForParent,
      focusFirstInvalid: () => {
        if (firstInvalidField.current) setFocus(firstInvalidField.current);
      },
    }));

    const port = watch('port') || info.port;
    const settings = (
      <>
        {guestDashboard &&
          renderSwitch({
            name: 'isVisibleOnGuestDashboard',
            label: t('APP_INSTALL_FORM_DISPLAY_ON_GUEST_DASHBOARD'),
            disabled: loading,
            defaultValue: false,
          })}
        {info.dynamic_config && (
          <div className="mb-3">
            <h3>{t('APP_DETAILS_PORT')}</h3>
            {renderSwitch({
              name: 'openPort',
              label: t('APP_INSTALL_FORM_OPEN_PORT'),
              disabled: loading || info.force_expose || requiresDomain,
              defaultValue: !info.force_expose && !requiresDomain,
              hint: {
                id: 'open-port-hint',
                text: t('APP_INSTALL_FORM_OPEN_PORT_HINT', {
                  port: info.port,
                  internalIp,
                }),
              },
            })}
            {watchOpenPort && (
              <div>
                <InputGroup
                  id={fieldId('port')}
                  type="number"
                  aria-label={t('APP_DETAILS_PORT')}
                  defaultValue={info.port}
                  groupSuffix={
                    <Button type="button" onClick={() => randomPortMutation.mutate({})} loading={loading || randomPortMutation.isPending}>
                      {t('APP_INSTALL_FORM_RANDOM')}
                    </Button>
                  }
                  max={65535}
                  {...register('port', {
                    valueAsNumber: true,
                  })}
                  error={errors.port?.message}
                  disabled={loading || randomPortMutation.isPending}
                  placeholder="8484"
                  className="flex-grow-1"
                />
                <p className="form-text text-muted">{t('APP_INSTALL_FORM_PORT_HINT')}</p>
              </div>
            )}
          </div>
        )}
        {info.exposable && (
          <>
            {info.dynamic_config && (
              <>
                <h3>{t('APP_INSTALL_FORM_REVERSE_PROXY')}</h3>
                {renderDynamicConfigProxyForm()}
              </>
            )}
            {compact && info.force_expose ? null : renderExposeForm()}
          </>
        )}
        <div className="mb-3">
          <Input
            id={fieldId('maxBackups')}
            type="number"
            min={0}
            max={100}
            {...register('maxBackups', {
              valueAsNumber: true,
              setValueAs: (value) => (value === '' || value === null ? undefined : Number(value)),
              min: { value: 0, message: t('APP_INSTALL_FORM_MAX_BACKUPS_ERROR_MIN') },
              max: { value: 100, message: t('APP_INSTALL_FORM_MAX_BACKUPS_ERROR_MAX') },
            })}
            label={t('APP_INSTALL_FORM_MAX_BACKUPS')}
            error={errors.maxBackups?.message}
            disabled={loading}
            placeholder={globalMaxBackups === 0 ? undefined : globalMaxBackups.toString()}
          />
          <p className="form-text text-muted">{t('APP_INSTALL_FORM_MAX_BACKUPS_HINT', { value: globalMaxBackups })}</p>
        </div>
        <div className="mb-3">
          {renderSwitch({
            name: 'forcePull',
            label: t('APP_INSTALL_FORM_FORCE_PULL'),
            disabled: loading,
            defaultValue: initialValues?.forcePull ?? info.force_pull ?? false,
            hint: { id: 'force-pull-hint', text: t('APP_INSTALL_FORM_FORCE_PULL_HINT') },
          })}
        </div>
      </>
    );

    return (
      <form
        className="flex flex-col"
        onSubmit={(event) => {
          if (!edited && onSubmitUnchanged) {
            event.preventDefault();
            onSubmitUnchanged();
            return;
          }
          return handleSubmit(validate, reveal)(event);
        }}
        onInvalidCapture={({ target }) => {
          if (target instanceof HTMLElement && target.closest('[data-more-options]')) reveal();
        }}
        id={formId}
        aria-busy={loading}
      >
        {notice ? (
          <p className="form-text mb-4" role={conflict ? 'alert' : 'status'}>
            {notice}
          </p>
        ) : null}
        {requiresAuth ? (
          <p className="form-text mb-4">
            This app uses Orbis sign-in. Access it through a local or public domain. Direct access to the web port is disabled.
          </p>
        ) : requiresDomain ? (
          <p className="form-text mb-4">
            This app needs a secure connection. Access it through a local or public domain. Direct access to the web port is disabled.
          </p>
        ) : null}
        {!compact && (guestDashboard || visible.length !== 0) && <h3>{t('APP_INSTALL_FORM_GENERAL')}</h3>}
        {asked.map(renderField)}
        {compact ? (
          <>
            {info.exposable && info.force_expose ? renderExposeForm() : null}
            <MoreOptions
              open={isMoreOpen}
              onOpenChange={setMoreOpen}
              summary={info.dynamic_config && watchOpenPort && port ? `${t('APP_DETAILS_PORT')} ${port}` : undefined}
            >
              {visible.filter((field) => !field.required).map(renderField)}
              {settings}
            </MoreOptions>
          </>
        ) : (
          settings
        )}
      </form>
    );
  },
);
