import type { WidgetEntry } from '@runtipi/common/schemas/widgets';
import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogFooter, DialogHeader, DialogSection, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { LoadingRows } from '@/components/ui/Skeleton/loading-rows';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { useWidgetList } from './widget-data';
import { discardDraft, loadFiles, readFolder, removeWidget, starter } from './widget-files';
import { stepTitles, useWidgetSteps, type WidgetStep, WidgetSteps } from './widget-steps';
import './widget-library.css';

type Removal = { id: string; name: string; draft: boolean };
type Props = {
  open: boolean;
  /** Where it opens, when it is not the list. */
  first?: WidgetStep | undefined;
  onClose: () => void;
};

const titleOf = ({ id, active, draft }: WidgetEntry) => (active ?? draft)?.manifest?.name ?? id;

/** The widgets of this server. Operators make, approve and remove their own here. */
export function WidgetLibrary({ open, first, onClose }: Props) {
  const list = useWidgetList(open);
  const steps = useWidgetSteps(first);
  const [removal, setRemoval] = useState<Removal>();
  const folder = useRef<HTMLInputElement>(null);
  const remove = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ id, draft }: Removal) => (draft ? discardDraft(id) : removeWidget(id)),
    onSuccess: () => {
      setRemoval(undefined);
      return steps.refresh();
    },
  });
  const close = () => {
    steps.go();
    onClose();
  };
  const editing = steps.step?.name === 'edit';
  const widgets = list.data?.widgets ?? [];
  const drafts = widgets.filter(({ draft }) => draft);
  const ready = widgets.filter(({ active, damaged, builtin }) => !builtin && (active || damaged));
  const about = ({ damaged, active }: WidgetEntry) =>
    damaged ? 'Its files cannot be read. Remove it and add it again.' : (active?.problem ?? active?.manifest?.description);
  return (
    <>
      <Dialog open={open} onOpenChange={(next) => !next && close()}>
        <PressedDialogContent className="widget-dialog" size={editing ? 'xl' : 'lg'} onInteractOutside={(event) => editing && event.preventDefault()}>
          <DialogHeader>
            <DialogTitle>{steps.step ? stepTitles[steps.step.name] : 'Widgets'}</DialogTitle>
          </DialogHeader>
          {steps.step || steps.error ? <WidgetSteps steps={steps} onLeave={() => (first ? close() : steps.go())} /> : null}
          {steps.step ? null : (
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
                              <Button type="button" intent="primary" onClick={() => steps.go({ name: 'review', id: widget.id })}>
                                Review
                              </Button>
                            </div>
                          </li>
                        ))}
                      </ul>
                    </section>
                  ) : null}
                  <section aria-labelledby={drafts.length ? 'widget-ready' : undefined}>
                    {drafts.length ? <h3 id="widget-ready">Widgets</h3> : null}
                    <ul>
                      {ready.map((widget) => {
                        const title = titleOf(widget);
                        return (
                          <li key={widget.id}>
                            <div>
                              <strong>{title}</strong>
                              <small>{about(widget)}</small>
                            </div>
                            <div className="widget-library-actions">
                              {widget.active ? (
                                <Button
                                  type="button"
                                  aria-label={`Edit ${title}`}
                                  onClick={() => steps.openFiles(() => loadFiles(widget.id, widget.draft ? 'draft' : 'active'))}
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
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                    {drafts.length || ready.length ? null : <p>There are no widgets of your own yet.</p>}
                  </section>
                </>
              )}
            </DialogSection>
          )}
          {steps.step ? null : (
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
                  if (chosen.length) steps.openFiles(() => readFolder(chosen));
                }}
              />
              <Button type="button" onClick={() => folder.current?.click()}>
                Open folder
              </Button>
              <Button type="button" onClick={() => steps.edit(starter())}>
                Make a widget
              </Button>
            </DialogFooter>
          )}
        </PressedDialogContent>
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
