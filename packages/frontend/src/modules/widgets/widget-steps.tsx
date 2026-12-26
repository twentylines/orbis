import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Suspense, useRef, useState } from 'react';
import { DialogFeedback, DialogSection } from '@/components/ui/Dialog/Dialog';
import { LoadingRows } from '@/components/ui/Skeleton/loading-rows';
import { createLazy } from '@/lib/lazy-component';
import { widgetListKey } from './widget-data';
import { loadFiles, type WidgetFiles } from './widget-files';
import { WidgetReview } from './widget-review';

const widgetEditor = createLazy(
  () => import('./widget-editor'),
  ({ WidgetEditor }) => WidgetEditor,
);

export type WidgetStep = { name: 'edit'; files: WidgetFiles; key: number } | { name: 'review'; id: string };
export const stepTitles = { edit: 'Edit widget', review: 'Use this widget?' } as const;

/** The way of a widget from its files to its approval. Whatever dialog it stands in, approving works only here. */
export function useWidgetSteps(first?: WidgetStep) {
  const client = useQueryClient();
  const [step, setStep] = useState(first);
  const edits = useRef(0);
  const edit = (files: WidgetFiles) => setStep({ name: 'edit', files, key: ++edits.current });
  const open = useMutation({ meta: { invalidates: false }, mutationFn: (load: () => Promise<WidgetFiles>) => load(), onSuccess: edit });
  const go = (next?: WidgetStep) => {
    open.reset();
    setStep(next);
  };
  const refresh = () => client.invalidateQueries({ queryKey: widgetListKey });
  const used = (id: string) => {
    void refresh();
    void client.invalidateQueries({ queryKey: ['widget-source', 'own', id] });
  };
  return { step, go, edit, openFiles: open.mutate, error: open.error, refresh, used };
}

/** `onLeave` says whether the widget may be used now or was only saved. */
export function WidgetSteps({
  steps,
  onLeave,
  onUse,
  digest,
}: {
  digest?: string | undefined;
  steps: ReturnType<typeof useWidgetSteps>;
  onLeave: (used: boolean) => void;
  /** Runs right before the widget is approved, and can refuse it. */
  onUse?: () => Promise<void>;
}) {
  const { step, go, openFiles, error, refresh, used } = steps;
  return (
    <>
      {step?.name === 'edit' ? (
        <Suspense
          fallback={
            <DialogSection>
              <LoadingRows label="Loading the editor" />
            </DialogSection>
          }
        >
          <widgetEditor.Component
            key={step.key}
            initial={step.files}
            onSaved={(id, review) => {
              void refresh();
              if (review) go({ name: 'review', id });
              else onLeave(false);
            }}
          />
        </Suspense>
      ) : step ? (
        <WidgetReview
          digest={digest}
          id={step.id}
          onUse={onUse}
          onEdit={() => openFiles(() => loadFiles(step.id, 'draft'))}
          onDone={() => {
            used(step.id);
            onLeave(true);
          }}
        />
      ) : null}
      {error ? <DialogFeedback>{error.message}</DialogFeedback> : null}
    </>
  );
}
