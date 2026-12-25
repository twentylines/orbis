import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import { placeSizes, type WidgetEntry, type WidgetPlace } from '@runtipi/common/schemas/widgets';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Suspense, useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogFeedback, DialogFooter, DialogHeader, DialogSection, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { LoadingRows } from '@/components/ui/Skeleton/loading-rows';
import { createLazy } from '@/lib/lazy-component';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { useWidgetList, widgetListKey } from './widget-data';
import { discardDraft, loadFiles, readFolder, removeWidget, starter, type WidgetFiles } from './widget-files';
import { sizeNames } from './widget-preview';
import { WidgetReview } from './widget-review';
import './widget-library.css';

const widgetEditor = createLazy(
  () => import('./widget-editor'),
  ({ WidgetEditor }) => WidgetEditor,
);

type View = { name: 'list' } | { name: 'edit'; files: WidgetFiles; key: number } | { name: 'review'; id: string };
type Removal = { id: string; name: string; draft: boolean };
type Props = {
  open: boolean;
  place: WidgetPlace;
  canAdd: boolean;
  onAdd: (widget: string, size: WidgetSize) => void;
  onClose: () => void;
};

const titleOf = ({ id, active, draft }: WidgetEntry) => (active ?? draft)?.manifest?.name ?? id;

/** Every widget there is, for one place. Operators also make and approve their own here. */
export function WidgetLibrary({ open, place, canAdd, onAdd, onClose }: Props) {
  const client = useQueryClient();
  const list = useWidgetList(open);
  const [view, setView] = useState<View>({ name: 'list' });
  const [removal, setRemoval] = useState<Removal>();
  const folder = useRef<HTMLInputElement>(null);
  const edits = useRef(0);
  const refresh = () => client.invalidateQueries({ queryKey: widgetListKey });
  const edit = (files: WidgetFiles) => setView({ name: 'edit', files, key: ++edits.current });
  const openFiles = useMutation({ meta: { invalidates: false }, mutationFn: (load: () => Promise<WidgetFiles>) => load(), onSuccess: edit });
  const remove = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ id, draft }: Removal) => (draft ? discardDraft(id) : removeWidget(id)),
    onSuccess: () => {
      setRemoval(undefined);
      return refresh();
    },
  });
  const close = () => {
    setView({ name: 'list' });
    openFiles.reset();
    onClose();
  };
  const manage = list.data?.manage === true;
  const widgets = list.data?.widgets ?? [];
  const drafts = widgets.filter(({ draft }) => draft);
  const ready = widgets.filter(({ active, damaged }) => active || damaged);
  const sizes = ({ active }: WidgetEntry) => active?.manifest?.sizes.filter((size) => placeSizes[place].includes(size)) ?? [];
  return (
    <>
      <Dialog open={open} onOpenChange={(next) => !next && close()}>
        <DialogContent size={view.name === 'edit' ? 'xl' : 'lg'} onInteractOutside={(event) => view.name === 'edit' && event.preventDefault()}>
          <DialogHeader>
            <DialogTitle>{view.name === 'list' ? 'Add widget' : view.name === 'edit' ? 'Edit widget' : 'Use this widget?'}</DialogTitle>
          </DialogHeader>
          {view.name === 'edit' ? (
            <Suspense
              fallback={
                <DialogSection>
                  <LoadingRows label="Loading the editor" />
                </DialogSection>
              }
            >
              <widgetEditor.Component
                key={view.key}
                initial={view.files}
                onSaved={(id, review) => {
                  void refresh();
                  setView(review ? { name: 'review', id } : { name: 'list' });
                }}
              />
            </Suspense>
          ) : view.name === 'review' ? (
            <WidgetReview
              id={view.id}
              onEdit={() => openFiles.mutate(() => loadFiles(view.id, 'draft'))}
              onDone={() => {
                void refresh();
                void client.invalidateQueries({ queryKey: ['widget-source', 'own', view.id] });
                setView({ name: 'list' });
              }}
            />
          ) : (
            <DialogSection className="widget-library">
              {list.isPending ? (
                <LoadingRows label="Loading widgets" />
              ) : list.isError ? (
                <p role="alert">{list.error.message}</p>
              ) : (
                <>
                  {drafts.length ? (
                    <section aria-labelledby="widget-drafts">
                      <h3 id="widget-drafts">Drafts</h3>
                      <ul>
                        {drafts.map((widget) => (
                          <li key={widget.id}>
                            <div>
                              <strong>{widget.draft?.manifest?.name ?? widget.id}</strong>
                              <small>
                                {`${widget.draft?.from === 'ai' ? 'Written by an AI app' : 'Saved by you'}. ${widget.draft?.ok ? 'It does nothing until you use it.' : 'It has mistakes to correct.'}`}
                              </small>
                            </div>
                            <div className="widget-library-actions">
                              <Button type="button" onClick={() => setRemoval({ id: widget.id, name: titleOf(widget), draft: true })}>
                                Discard
                              </Button>
                              <Button type="button" intent="primary" onClick={() => setView({ name: 'review', id: widget.id })}>
                                Review
                              </Button>
                            </div>
                          </li>
                        ))}
                      </ul>
                    </section>
                  ) : null}
                  <ul>
                    {ready.map((widget) => {
                      const title = titleOf(widget);
                      const offered = sizes(widget);
                      return (
                        <li key={widget.id}>
                          <div>
                            <strong>{title}</strong>
                            <small>
                              {widget.damaged
                                ? 'Its files cannot be read. Remove it and add it again.'
                                : (widget.active?.manifest?.description ?? (offered.length ? '' : 'It has no size that fits here.'))}
                            </small>
                          </div>
                          <div className="widget-library-actions">
                            {offered.map((size) => (
                              <Button
                                key={size}
                                type="button"
                                disabled={!canAdd}
                                aria-label={`Add ${title}, ${sizeNames[size].toLowerCase()}`}
                                onClick={() => onAdd(widget.id, size)}
                              >
                                {offered.length === 1 ? 'Add' : sizeNames[size]}
                              </Button>
                            ))}
                            {manage && !widget.builtin ? (
                              <>
                                {widget.active ? (
                                  <Button
                                    type="button"
                                    aria-label={`Edit ${title}`}
                                    onClick={() => openFiles.mutate(() => loadFiles(widget.id, widget.draft ? 'draft' : 'active'))}
                                  >
                                    Edit
                                  </Button>
                                ) : null}
                                <Button
                                  type="button"
                                  aria-label={`Remove ${title}`}
                                  onClick={() => setRemoval({ id: widget.id, name: title, draft: false })}
                                >
                                  Remove
                                </Button>
                              </>
                            ) : null}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </>
              )}
            </DialogSection>
          )}
          {openFiles.error ? <DialogFeedback>{openFiles.error.message}</DialogFeedback> : null}
          {view.name === 'list' && manage ? (
            <DialogFooter>
              <input
                ref={folder}
                type="file"
                multiple
                hidden
                // React knows no type for it. Browsers without it offer single files instead.
                {...{ webkitdirectory: '' }}
                onChange={({ currentTarget }) => {
                  const chosen = [...(currentTarget.files ?? [])];
                  currentTarget.value = '';
                  if (chosen.length) openFiles.mutate(() => readFolder(chosen));
                }}
              />
              <Button type="button" onClick={() => folder.current?.click()}>
                Open folder
              </Button>
              <Button type="button" onClick={() => edit(starter())}>
                Create widget
              </Button>
            </DialogFooter>
          ) : null}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        title={removal?.draft ? `Discard the draft of ${removal.name}?` : `Remove ${removal?.name ?? 'this widget'}?`}
        submitLabel={removal?.draft ? 'Discard' : 'Remove'}
        intent="danger"
        isOpen={removal !== undefined}
        onClose={() => {
          setRemoval(undefined);
          remove.reset();
        }}
        onConfirm={() => removal && remove.mutate(removal)}
      >
        {remove.error
          ? remove.error.message
          : removal?.draft
            ? 'A widget that is already in use stays as it is.'
            : 'It disappears for everybody on this server, together with its draft and its secret.'}
      </ConfirmDialog>
    </>
  );
}
