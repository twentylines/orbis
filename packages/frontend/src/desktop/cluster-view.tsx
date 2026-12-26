import { type ComponentType, Suspense } from 'react';
import { createLazy } from '@/lib/lazy-component';

const views = createLazy(
  () => import('./cluster-views'),
  (module): ComponentType<{ name: 'ClusterHome' | 'ClusterOverview' | 'ClusterStore' | 'ClusterApps' }> =>
    ({ name }) => {
      const View = module[name];
      return <View />;
    },
);
/** Only somebody with paired servers ever sees these. They are fetched as soon as there are any. */
export const preloadClusterViews = views.preload;

const view = (name: 'ClusterHome' | 'ClusterOverview' | 'ClusterStore' | 'ClusterApps') => () => (
  <Suspense fallback={null}>
    <views.Component name={name} />
  </Suspense>
);
export const ClusterHome = view('ClusterHome');
export const ClusterOverview = view('ClusterOverview');
export const ClusterStore = view('ClusterStore');
export const ClusterApps = view('ClusterApps');
