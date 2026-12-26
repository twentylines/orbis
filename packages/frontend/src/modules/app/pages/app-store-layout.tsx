import { Suspense } from 'react';
import { useLocation, useParams } from 'react-router';
import { ThemeDetails } from '@/modules/themes/library/theme-details';
import { AppPreviewLayout } from './app-preview-layout';
import AppStorePage, { AppStorePageSuspense } from './app-store-page';
import { previewedTheme, themeUrn } from './store-preview-navigation';

export default function AppStoreLayout() {
  const { appId, storeId } = useParams<{ appId: string; storeId: string }>();
  const { search } = useLocation();
  const theme = appId ? null : previewedTheme(search);
  const app = appId && storeId ? `${appId}:${storeId}` : null;
  return (
    <AppPreviewLayout source="store" selected={theme ? themeUrn(theme) : app} detail={theme ? <ThemeDetails key={theme} id={theme} /> : null}>
      <Suspense fallback={<AppStorePageSuspense />}>
        <AppStorePage />
      </Suspense>
    </AppPreviewLayout>
  );
}
