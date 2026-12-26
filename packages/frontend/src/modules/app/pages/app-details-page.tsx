import { getAppOptions, getAppSourcesOptions } from '@/api-client/@tanstack/react-query.gen';
import { usePrefetchQuery, useSuspenseQuery } from '@tanstack/react-query';
import { preloadMarkdown } from '@/components/markdown/late-markdown';
import { redirect, useParams } from 'react-router';
import { AppWorkspace } from '../containers/app-workspace/app-workspace';
import type { Route } from './+types/app-details-page';

export async function clientLoader({ params, request }: Route.ClientLoaderArgs) {
  const { storeId } = params;
  void preloadMarkdown();

  if (storeId === '_user') {
    return redirect(`/apps/${encodeURIComponent(params.appId ?? '')}${new URL(request.url).search}`);
  }
}

export default () => {
  const { appId, storeId } = useParams<{ appId: string; storeId: string }>();

  usePrefetchQuery({ ...getAppSourcesOptions({ path: { urn: `${appId}:${storeId}` } }), retry: false });
  const getApp = useSuspenseQuery({
    ...getAppOptions({ path: { urn: `${appId}:${storeId}` } }),
  });

  const { info, app, metadata } = getApp.data;

  return <AppWorkspace key={info.urn} info={info} app={app} metadata={metadata} />;
};
