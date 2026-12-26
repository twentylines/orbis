import { type ComponentProps, Suspense } from 'react';
import { createLazy } from '@/lib/lazy-component';

const editor = createLazy(
  () => import('./app-settings-editor'),
  (module) => module.AppSettingsEditor,
);
export const preloadAppSettingsEditor = editor.preload;

export function LateAppSettingsEditor(props: ComponentProps<typeof editor.Component>) {
  return (
    <Suspense fallback={null}>
      <editor.Component {...props} />
    </Suspense>
  );
}
