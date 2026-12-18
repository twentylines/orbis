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
import { composeExtras as sourceExtras, structuredComposeFromYaml } from '@/components/multi-service-form/compose-form-source';
import { Input } from '@/components/ui/Input/Input';
import type { TranslatableError } from '@/types/error.types';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { useMultiServiceStore } from '@/stores/multiServiceStore';
import type { Route } from './+types/app-edit-page';
import { shouldRevalidateToolRoute } from '@/desktop/window-navigation';

export const shouldRevalidate = shouldRevalidateToolRoute;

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

export default function AppEditPage({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [initialized, setInitialized] = useState<{ config: string; urn: string; initialYaml?: string }>();
  const heading = useRef<HTMLHeadingElement>(null);
  const params = useParams<{ appId: string; storeId: string }>();
  const setComposeExtras = useMultiServiceStore((state) => state.setComposeExtras);
  const setServices = useMultiServiceStore((state) => state.setServices);
  const id = useId();

  const appName = params.appId ?? '';
  const storeId = params.storeId || '_user';
  const urn = `${appName}:${storeId}`;
  const ready = initialized?.config === loaderData.config && initialized.urn === loaderData.urn;

  useLayoutEffect(() => {
    if (ready && !heading.current?.closest('[hidden],[inert]')) heading.current?.focus({ preventScroll: true });
  }, [ready]);

  useEffect(() => {
    if (loaderData?.config) {
      try {
        const source = dynamicComposeSchemaYaml(JSON.parse(loaderData.config));
        if (source instanceof type.errors) throw source;
        const projected = structuredComposeFromYaml(source);
        if (projected) {
          setComposeExtras(sourceExtras(source));
          setServices(projected.services.map((service, index) => ({ _id: `${id}-${index}`, ...service })));
        }
        setInitialized({
          config: loaderData.config,
          urn: loaderData.urn,
          initialYaml: projected ? undefined : yaml.stringify(source, { nullStr: '' }),
        });
      } catch (_e) {
        toast.error(t('APP_CONFIG_PARSE_ERROR'));
        navigate('/apps');
      }
    }
  }, [loaderData, setComposeExtras, setServices, id, navigate, t]);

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

  if (!ready) {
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
        initialYaml={initialized.initialYaml}
        submitting={updateApp.isPending}
        onSubmit={(data) => save(yaml.stringify({ ...convertLegacyToYaml(data), ...useMultiServiceStore.getState().composeExtras }, { nullStr: '' }))}
        onSubmitYaml={(_data, source) => save(source)}
      />
    </>
  );
}
