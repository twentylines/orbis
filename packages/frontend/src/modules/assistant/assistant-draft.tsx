import type { AssistantDraft as Draft } from '@runtipi/common/schemas/assistant';
import { useQueryClient } from '@tanstack/react-query';
import { Suspense, useEffect, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { createLazy, useOpenedOnce } from '@/lib/lazy-component';
import { useWidgetList, widgetListKey } from '@/modules/widgets/widget-data';

const reviewDialog = createLazy(
  () => import('@/modules/widgets/widget-review-dialog'),
  ({ WidgetReviewDialog }) => WidgetReviewDialog,
);
const preview = createLazy(
  () => import('@/modules/widgets/widget-draft-preview'),
  ({ WidgetDraftPreview }) => WidgetDraftPreview,
);

/** Only opens the review that widgets have anyway. Nothing is approved here. */
export function AssistantDraft({ draft: { id, name, digest, at } }: { draft: Draft }) {
  const client = useQueryClient();
  const list = useWidgetList();
  const [reviewing, setReviewing] = useState(false);
  const opened = useOpenedOnce(reviewing);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A draft with a new time was written anew.
  useEffect(() => void client.invalidateQueries({ queryKey: widgetListKey, exact: true }), [client, at]);
  const widget = list.data?.widgets.find((one) => one.id === id);
  const waits = widget?.draft !== undefined || !list.data || (!widget && list.isFetching);
  const said = waits
    ? widget?.draft?.ok === false
      ? 'This widget has mistakes to correct.'
      : 'This widget is a draft. It does nothing until you use it.'
    : widget
      ? 'You can use this widget. Add it on Home under Edit, Layout options, Add widget.'
      : 'This draft is no longer there.';
  return (
    <section className="assistant-action" aria-label={name}>
      <strong>{name}</strong>
      <p>{said}</p>
      {widget?.draft?.ok ? (
        <Suspense>
          <preview.Component id={id} digest={digest} />
        </Suspense>
      ) : null}
      {waits ? (
        <div className="assistant-choices">
          <Button type="button" intent="primary" aria-label={`Review ${name}`} onClick={() => setReviewing(true)}>
            Review
          </Button>
        </div>
      ) : null}
      {opened ? (
        <Suspense>
          <reviewDialog.Component id={id} open={reviewing} onClose={() => setReviewing(false)} />
        </Suspense>
      ) : null}
    </section>
  );
}
