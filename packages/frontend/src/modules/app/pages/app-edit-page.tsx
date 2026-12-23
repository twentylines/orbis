import { AppLogo } from '@/components/app-logo/app-logo';
import { useTranslation } from 'react-i18next';
import { redirect, useNavigate, useParams } from 'react-router';
import { useMutation } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { convertLegacyToYaml } from '@runtipi/common/schemas/utils/convert-legacy-schema';
import { dynamicComposeSchemaYaml } from '@runtipi/common/schemas/compose-yaml';
import { type } from 'arktype';
import * as yaml from 'yaml';
import { getEditableAppConfig } from '@/api-client';
import { updateEditableAppConfigMutation } from '@/api-client/@tanstack/react-query.gen';
import { MultiServiceForm } from '@/components/multi-service-form/multi-service-form';
import { composeExtras, structuredComposeFromYaml } from '@/components/multi-service-form/compose-form-source';
import { Input } from '@/components/ui/Input/Input';
import type { TranslatableError } from '@/types/error.types';
import { useEffect, useId, useLayoutEffect, useMemo, useRef } from 'react';
import type { Route } from './+types/app-edit-page';

export async function clientLoader({ params }: Route.ClientLoaderArgs) {
  const { appId, storeId } = params;

  if (!appId) {
    return redirect('/apps');
  }

  const urn = storeId ? `${appId}:${storeId}` : `${appId}:_user`;

  const response = await getEditableAppConfig({ path: { urn } });
  const config = response.data?.config;

  if (!config) {
    return redirect('/apps');
  }

  return { config, urn };
}

function readDraft(config: string) {
  try {
    const source = dynamicComposeSchemaYaml(JSON.parse(config));
    if (source instanceof type.errors) return null;
    const projected = structuredComposeFromYaml(source);
    return projected
      ? { initial: { services: projected.services, composeExtras: composeExtras(source) } }
      : { initialYaml: yaml.stringify(source, { nullStr: '' }) };
  } catch {
    return null;
  }
}

export default function AppEditPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const heading = useRef<HTMLHeadingElement>(null);
  const params = useParams<{ appId: string; storeId: string }>();
  const id = useId();

  const appName = params.appId ?? '';
  const storeId = params.storeId || '_user';
  const urn = `${appName}:${storeId}`;
  const { config } = loaderData;
  // Reading the same configuration again keeps what was typed since.
  const draft = useMemo(() => readDraft(config), [config]);

  useLayoutEffect(() => {
    if (draft && !heading.current?.closest('[hidden],[inert]')) heading.current?.focus({ preventScroll: true });
  }, [draft]);

  useEffect(() => {
    if (draft) return;
    toast.error(t('APP_CONFIG_PARSE_ERROR'));
    navigate('/apps');
  }, [draft, navigate, t]);

  const updateApp = useMutation({
    ...updateEditableAppConfigMutation(),
    onSuccess: () => {
      toast.success(t('APP_CONFIG_UPDATE_SUCCESS', { name: appName }), { icon: <AppLogo urn={urn} size={36} alt="" /> });
      navigate(`/apps/${storeId === '_user' ? appName : `${storeId}/${appName}`}`);
    },
    onError: (error: TranslatableError) => {
      toast.error(t(error.message || 'APP_CONFIG_UPDATE_ERROR'));
    },
  });

  const save = (config: string) => updateApp.mutate({ path: { urn }, body: { config } });

  if (!draft) {
    return <div>{t('LOADING')}</div>;
  }

  return (
    <>
      <h2 ref={heading} tabIndex={-1} className="app-configuration-heading">
        {t('APP_EDIT_CONFIG')}
      </h2>
      <section className="custom-app-name-panel" aria-label={t('APP_NAME_LABEL')}>
        <Input
          aria-describedby={id}
          label={
            <>
              {t('APP_NAME_LABEL')} <span className="text-danger">*</span>
            </>
          }
          value={appName}
          disabled
          placeholder={t('APP_NAME_PLACEHOLDER')}
        />
        <p className="custom-app-name-help form-text" id={id}>
          {t('APP_EDIT_NAME_HELP')}
        </p>
      </section>
      <MultiServiceForm
        key={`${loaderData.urn} ${config}`}
        {...draft}
        submitting={updateApp.isPending}
        onSubmit={(data, extras) => save(yaml.stringify({ ...convertLegacyToYaml(data), ...extras }, { nullStr: '' }))}
        onSubmitYaml={(_data, source) => save(source)}
      />
    </>
  );
}
