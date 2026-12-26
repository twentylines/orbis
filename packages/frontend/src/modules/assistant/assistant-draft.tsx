import { requestJson } from '@/lib/dashboard-json';
import { useRefusal } from '@/lib/use-refusal';
import type { LookAddress } from '../themes/theme-choice';
import type { AssistantAction, AssistantDraft as Draft } from '@runtipi/common/schemas/assistant';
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
export function AssistantDraft({ draft, hasReview }: { draft: Draft; hasReview?: boolean }) {
  return draft.kind === 'theme' ? <ThemeDraft draft={draft} /> : <WidgetDraft draft={draft} hasReview={Boolean(hasReview)} />;
}
function WidgetDraft({ draft: { id, name, digest, at }, hasReview }: { draft: Draft; hasReview: boolean }) {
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
      ? 'You can use this widget. Add it on Home: Edit Home, then Add.'
      : 'This draft is no longer there.';
  return (
    <section part="chat.permission" className="assistant-action" aria-label={name}>
      <strong part="chat.permission.title">{name}</strong>
      <p>{said}</p>
      {widget?.draft?.ok ? (
        <Suspense>
          <preview.Component id={id} digest={digest} />
        </Suspense>
      ) : null}
      {waits && !hasReview ? (
        <div part="chat.permission.actions" className="assistant-choices">
          <Button type="button" intent="primary" aria-label={`Review ${name}`} onClick={() => setReviewing(true)}>
            Review
          </Button>
        </div>
      ) : null}
      {opened ? (
        <Suspense>
          <reviewDialog.Component id={id} digest={digest} open={reviewing} onClose={() => setReviewing(false)} />
        </Suspense>
      ) : null}
    </section>
  );
}

function ThemeDraft({ draft }: { draft: Draft }) {
  const refused = useRefusal();
  const [problem, setProblem] = useState('');
  const preview = async () => {
    const item = (await requestJson(`/api/themes/drafts/${encodeURIComponent(draft.id)}`, { refused })) as {
      digest: string;
      look: LookAddress | null;
    };
    if (item.digest !== draft.digest || !item.look) throw new Error('This draft changed or cannot be previewed.');
    const { previewLook } = await import('../themes/loader/theme-loader');
    await previewLook({ theme: draft.id, look: item.look, mode: null, scheme: null });
  };
  return (
    <section part="chat.permission" className="assistant-action">
      <strong part="chat.permission.title">{draft.name}</strong>
      <Button type="button" onClick={() => void preview().catch((error) => setProblem(error.message))}>
        Preview theme
      </Button>
      {problem ? <p>{problem}</p> : null}
    </section>
  );
}

export function AppearanceReview({
  action,
  pending,
  onClaim,
  onDone,
}: {
  action: AssistantAction;
  pending: boolean;
  /** Has to succeed before anything is applied, because the same review can be open elsewhere. */
  onClaim: () => Promise<void>;
  onDone: (used: boolean) => void;
}) {
  const refused = useRefusal();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const id = action.approval?.target.id ?? '';
  const tool = action.approval?.tool;
  const review = async () => {
    const expected = action.appearance;
    if (!expected) return;
    if (tool === 'approve_widget') {
      setOpen(true);
      return;
    }
    await onClaim();
    if (tool === 'install_theme') {
      await requestJson(`/api/themes/drafts/${encodeURIComponent(id)}/approve`, { body: expected, refused });
      onDone(true);
      return;
    }
    const { wearLook } = await import('../themes/loader/theme-loader');
    if (id === 'orbis') {
      onDone(await wearLook({ theme: null, look: null, mode: null, scheme: null }));
      return;
    }
    const { themes } = (await requestJson('/api/themes', { refused })) as { themes: { id: string; digest: string; look: LookAddress | null }[] };
    const next = themes.find((t) => t.id === id && t.digest === expected.digest);
    if (!next?.look) throw new Error('The theme changed. Ask to review it again.');
    onDone(await wearLook({ theme: id, look: next.look, mode: null, scheme: null }));
  };
  return (
    <>
      <div part="chat.permission.actions" className="assistant-choices">
        <Button type="button" disabled={pending || busy} onClick={() => onDone(false)}>
          Cancel
        </Button>
        <Button
          type="button"
          intent="primary"
          disabled={pending || busy}
          onClick={() => {
            setProblem('');
            setBusy(true);
            void review()
              .catch((error) => setProblem(error.message))
              .finally(() => setBusy(false));
          }}
        >
          {tool === 'install_theme' ? 'Install theme' : tool === 'activate_theme' ? 'Use theme' : 'Review widget'}
        </Button>
      </div>
      {problem ? <p>{problem}</p> : null}
      {open ? (
        <Suspense>
          <reviewDialog.Component
            id={id}
            open
            digest={action.appearance?.digest}
            onUse={onClaim}
            onClose={(used) => {
              setOpen(false);
              onDone(used);
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}
