'use client';

import * as DialogPrimitive from '@radix-ui/react-dialog';
import clsx from 'clsx';
import type * as React from 'react';
import { Children, createContext, Fragment, isValidElement, useContext, useId, useRef, useState, useLayoutEffect } from 'react';
import { IconX } from '@tabler/icons-react';
import { Button } from '../Button';
import { isParagraph, nameText, onlyText } from '../parts';
import { InlineFeedback, type AlertProps } from '../Alert/Alert';
import { WrapWords } from '@/components/wrap-words/wrap-words';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { DialogEndContext, QuestionFormContext, TellContext, useQuestionPlace } from './question-form';
import './Dialog.css';

export type Sizes = 'sm' | 'md' | 'lg' | 'xl';
export type ModalType = 'default' | 'primary' | 'success' | 'info' | 'warning' | 'danger';

const levels = { success: 'success', warning: 'warning', danger: 'error', default: undefined, primary: undefined, info: undefined } as const;

const names = {
  dialog: {
    whole: { part: 'dialog' },
    title: { part: 'dialog.title' },
    text: { part: 'dialog.text' },
    body: { part: 'dialog.body' },
    actions: { part: 'dialog.actions' },
  },
  question: {
    whole: { part: 'question' },
    title: { part: 'question.title' },
    text: { part: 'question.text' },
    body: undefined,
    actions: { part: 'question.actions' },
  },
  power: { whole: { part: 'power' }, title: { part: 'power.title' }, text: { part: 'power.text' }, body: undefined, actions: undefined },
  shutdown: { whole: { part: 'shutdown' }, title: { part: 'shutdown.title' }, text: { part: 'shutdown.text' }, body: undefined, actions: undefined },
} as const;
export type DialogKind = keyof typeof names;

type ModalProps = {
  kind?: DialogKind;
  /** A question that waits for its answer to be carried out. */
  busy?: boolean;
  size?: Sizes;
  type?: ModalType;
};

export const DialogOpenContext = createContext(false);
export function updateDialogOpen(controlled: boolean, next: boolean, setInternal: (value: boolean) => void, onChange?: (value: boolean) => void) {
  if (!controlled) setInternal(next);
  onChange?.(next);
}
const Dialog = ({ open: supplied, defaultOpen = false, onOpenChange, children, ...props }: React.ComponentProps<typeof DialogPrimitive.Root>) => {
  const [internal, setInternal] = useState(defaultOpen);
  const open = supplied ?? internal;
  const form = useContext(QuestionFormContext);
  return (
    <DialogOpenContext.Provider value={open}>
      <DialogPrimitive.Root
        {...props}
        {...(form && { modal: true })}
        open={open}
        onOpenChange={(next) => updateDialogOpen(supplied !== undefined, next, setInternal, onOpenChange)}
      >
        {children}
      </DialogPrimitive.Root>
    </DialogOpenContext.Provider>
  );
};
export function retainDialogChildren(snapshot: { current: React.ReactNode }, open: boolean, children: React.ReactNode) {
  if (open) snapshot.current = children;
  return snapshot.current;
}
function RetainedDialogContents({ children }: { children: React.ReactNode }) {
  const open = useContext(DialogOpenContext);
  const snapshot = useRef<React.ReactNode>(null);
  useLayoutEffect(() => {
    if (open) retainDialogChildren(snapshot, true, children);
  }, [open, children]);
  return open ? children : retainDialogChildren(snapshot, false, children);
}
const DialogTrigger = DialogPrimitive.Trigger;

const DialogPortal = DialogPrimitive.Portal;
export const DialogVisibilityContext = createContext(true);
const DialogKindContext = createContext<DialogKind>('dialog');
const useNames = () => names[useContext(DialogKindContext)];
const DialogCloseContext = createContext({ disabled: false, inHeader: false, hidden: false });

const DialogCloseButton = () => {
  const { disabled, hidden } = useContext(DialogCloseContext);
  if (hidden) return null;
  return (
    <DialogPrimitive.Close asChild>
      <Button
        part="dialog.close"
        disabled={disabled}
        className="orbis-dialog-close"
        size="icon"
        aria-label="Close dialog"
        data-testid="modal-close-button"
      >
        <IconX size={20} aria-hidden="true" />
      </Button>
    </DialogPrimitive.Close>
  );
};

function containsDialogHeader(children: React.ReactNode): boolean {
  return Children.toArray(children).some(
    (child) =>
      isValidElement(child) &&
      (child.type === DialogHeader || (child.type === Fragment && containsDialogHeader((child.props as { children?: React.ReactNode }).children))),
  );
}

export function observeDialogSize(anchor: HTMLElement | null) {
  const content = anchor?.parentElement;
  if (!content || typeof ResizeObserver === 'undefined' || typeof content.animate !== 'function') return;
  let previousHeight = Number.parseFloat(getComputedStyle(content).height);
  let animation: Animation | undefined;
  let frame: number | undefined;
  const resize = () => {
    if (animation?.playState === 'running') return;
    const style = getComputedStyle(content);
    const height = Number.parseFloat(style.height);
    if (!Number.isFinite(height) || height <= 0 || Math.abs(height - previousHeight) < 0.5) return;
    const start = previousHeight;
    animation?.cancel();
    previousHeight = height;
    if (!Number.isFinite(start) || start <= 0) return;
    if (content.dataset.state !== 'open' || prefersReducedMotion()) return;
    animation = content.animate([{ height: `${start}px` }, { height: `${height}px` }], {
      duration: 180,
      easing: 'cubic-bezier(0.2, 0.7, 0.2, 1)',
    });
  };
  const observer = new ResizeObserver(() => {
    if (frame !== undefined || animation?.playState === 'running') return;
    // Starting a height animation during observer delivery can trigger a layout loop.
    frame = requestAnimationFrame(() => {
      frame = undefined;
      resize();
    });
  });
  observer.observe(content);
  return () => {
    observer.disconnect();
    if (frame !== undefined) cancelAnimationFrame(frame);
    animation?.cancel();
  };
}

const DialogOverlay = ({ className, ...props }: React.ComponentProps<typeof DialogPrimitive.Overlay>) => (
  <DialogPrimitive.Overlay className={clsx('orbis-dialog-overlay', className)} {...props} />
);

const DialogContent = ({
  className,
  children,
  onOpenAutoFocus,
  onCloseAutoFocus,
  onInteractOutside,
  onFocusCapture,
  restoreFocusTo,
  asker = restoreFocusTo,
  closeDisabled = false,
  hideClose = false,
  overlayClassName,
  size = 'lg',
  presentation = 'dialog',
  kind = 'dialog',
  busy = closeDisabled,
  type,
  ...props
}: React.ComponentProps<typeof DialogPrimitive.Content> &
  ModalProps & {
    presentation?: 'dialog' | 'scene' | 'anchored' | 'confirmation';
    closeDisabled?: boolean;
    hideClose?: boolean;
    overlayClassName?: string;
    restoreFocusTo?: React.RefObject<HTMLElement | null>;
    /** Whose window asks. */
    asker?: React.RefObject<HTMLElement | null>;
  }) => {
  const reduced = useReducedMotion();
  const visible = useContext(DialogVisibilityContext);
  const open = useContext(DialogOpenContext);
  const visibility = useRef(visible);
  visibility.current = visible;
  const opener = useRef<HTMLElement | null>(null);
  const focusFallback = useRef<HTMLElement | null>(null);
  const form = useContext(QuestionFormContext);
  const beside = presentation === 'anchored' || form?.shape === 'bar' || form?.shape === 'sheet';
  const shape = form && kind === 'question' && presentation !== 'scene' ? (beside ? form.shape : 'dialog') : undefined;
  const Template = shape && form?.Template;
  const [end, setEnd] = useState<HTMLElement | null>(null);
  const place = useQuestionPlace(shape === 'bar' && open, asker);
  const hasHeader = !Template && containsDialogHeader(children);
  const destructive = type === 'danger' || 'data-destructive' in props;
  const audible = presentation !== 'anchored' || kind === 'question';
  useLayoutEffect(() => {
    if (!visible || !open || !audible) return;
    publishThemeSound(kind === 'question' ? 'dialog.question' : 'dialog.open');
    return () => publishThemeSound('dialog.close');
  }, [audible, kind, open, visible]);
  if (!visible || (shape === 'bar' && place === undefined)) return null;
  return (
    <DialogPortal container={place}>
      {presentation !== 'anchored' && shape !== 'bar' ? (
        <DialogOverlay
          {...(presentation === 'scene' ? undefined : { part: 'dialog.backdrop' })}
          data-reduced={Boolean(reduced)}
          data-presentation={presentation}
          className={overlayClassName}
        />
      ) : null}
      <DialogPrimitive.Content
        {...names[kind].whole}
        data-level={levels[type ?? 'default']}
        data-destructive={type === 'danger' || undefined}
        data-status={kind === 'question' && busy ? 'busy' : undefined}
        className={clsx('modal-content', 'orbis-dialog-content', 'orbis-modal-frame', className)}
        data-size={size}
        data-presentation={presentation}
        data-reduced={Boolean(reduced)}
        data-question-form={shape}
        {...props}
        {...(shape && presentation !== 'anchored' && { style: undefined })}
        inert={!open || props.inert}
        data-focus-surface="parent"
        onFocusCapture={(event) => {
          onFocusCapture?.(event);
          const content = event.currentTarget;
          const target = event.target;
          if (
            event.defaultPrevented ||
            target === content ||
            target.closest('[role="dialog"]') !== content ||
            !target.matches(':focus-visible') ||
            content.scrollHeight <= content.clientHeight
          )
            return;
          const frame = content.getBoundingClientRect();
          const control = target.getBoundingClientRect();
          const padding = getComputedStyle(content);
          const top = frame.top + (Number.parseFloat(padding.scrollPaddingTop) || 0);
          const bottom = frame.bottom - (Number.parseFloat(padding.scrollPaddingBottom) || 0);
          const offset = control.top < top ? control.top - top : control.bottom > bottom ? control.bottom - bottom : 0;
          if (offset) content.scrollBy({ top: offset, behavior: 'instant' });
        }}
        onInteractOutside={(event) => {
          if (event.target instanceof Element && event.target.closest('.orbis-notifications')) event.preventDefault();
          else onInteractOutside?.(event);
        }}
        onOpenAutoFocus={(event) => {
          const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
          const menuTriggerId = active?.closest('[role="menu"]')?.getAttribute('aria-labelledby');
          const menuTrigger = menuTriggerId ? document.getElementById(menuTriggerId) : null;
          opener.current = menuTrigger ?? active;
          focusFallback.current = (restoreFocusTo?.current ?? opener.current)?.closest<HTMLElement>('[data-dialog-focus-fallback]') ?? null;
          onOpenAutoFocus?.(event);
          if (!event.defaultPrevented) {
            event.preventDefault();
            if (event.target instanceof HTMLElement) event.target.focus({ preventScroll: true });
          }
        }}
        onCloseAutoFocus={(event) => {
          if (!visibility.current) {
            event.preventDefault();
            return;
          }
          onCloseAutoFocus?.(event);
          if (event.defaultPrevented) return;
          const available = (element: HTMLElement | null | undefined) =>
            Boolean(
              element?.isConnected &&
                element !== document.body &&
                !element.matches(':disabled,[aria-disabled="true"]') &&
                element.getClientRects().length,
            );
          const candidates = [restoreFocusTo?.current, opener.current, focusFallback.current];
          const target =
            candidates.find(available) ??
            [
              ...document.querySelectorAll<HTMLElement>('#desktop-content [role="tab"][aria-selected="true"], .desktop-dock a[aria-current="page"]'),
            ].find(available);
          if (target?.isConnected) {
            event.preventDefault();
            target.focus({ preventScroll: presentation === 'anchored' });
          }
        }}
      >
        <DialogKindContext.Provider value={kind}>
          <RetainedDialogContents>
            <DialogCloseContext.Provider value={{ disabled: closeDisabled, inHeader: hasHeader, hidden: hideClose }}>
              {Template ? (
                <Template danger={destructive} sign={destructive || type === 'warning' ? 'warning' : type === 'info' ? 'info' : 'question'}>
                  <DialogEndContext.Provider value={end}>{children}</DialogEndContext.Provider>
                  <div ref={setEnd} className="orbis-dialog-end" />
                </Template>
              ) : (
                <>
                  <div data-testid="modal-status" className={clsx('modal-status', type ? `bg-${type}` : 'd-none')} />
                  {form ? <DialogEndContext.Provider value={end}>{children}</DialogEndContext.Provider> : children}
                  {form ? <div ref={setEnd} className="orbis-dialog-end" /> : null}
                </>
              )}
              {hasHeader ? null : <DialogCloseButton />}
              <span hidden aria-hidden="true" ref={presentation === 'dialog' && !shape ? observeDialogSize : undefined} />
            </DialogCloseContext.Provider>
          </RetainedDialogContents>
        </DialogKindContext.Provider>
      </DialogPrimitive.Content>
    </DialogPortal>
  );
};

const DialogHeader = ({ className, children, actions, ...props }: React.HTMLAttributes<HTMLDivElement> & { actions?: React.ReactNode }) => {
  const { inHeader } = useContext(DialogCloseContext);
  const isThemed = useContext(QuestionFormContext) !== null;
  if (useContext(TellContext))
    return (
      <>
        {children}
        {actions}
      </>
    );
  if (isThemed)
    return (
      <div data-testid="modal-header" className={clsx('orbis-dialog-bar', className)} {...props}>
        {children}
        {actions ? <div className="orbis-dialog-header-actions">{actions}</div> : null}
      </div>
    );
  return (
    <div
      data-testid="modal-header"
      data-header-actions={actions ? 'true' : undefined}
      className={clsx('modal-header', 'orbis-dialog-header', className)}
      {...props}
    >
      <div className="orbis-dialog-heading">{children}</div>
      {actions ? (
        <div className="orbis-dialog-header-actions">
          {actions}
          {inHeader ? <DialogCloseButton /> : null}
        </div>
      ) : inHeader ? (
        <DialogCloseButton />
      ) : null}
    </div>
  );
};
DialogHeader.displayName = 'DialogHeader';

/** Words for the template, which are also what a screen reader reads out for the question. */
function Told({ piece, children }: { piece: 'title' | 'text'; children: React.ReactNode }) {
  const tell = useContext(TellContext);
  const id = useId();
  const words = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => tell?.(piece, id, words.current?.textContent ?? null));
  useLayoutEffect(() => () => tell?.(piece, id, null), [tell, piece, id]);
  return <span ref={words}>{children}</span>;
}

const DialogFooter = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div {...useNames().actions} className={clsx(useContext(TellContext) ? 'question-actions' : 'modal-footer', className)} {...props} />
);
DialogFooter.displayName = 'DialogFooter';

const DialogTitle = ({ className, children, ...props }: React.ComponentProps<typeof DialogPrimitive.Title>) => {
  const { title } = useNames();
  const isThemed = useContext(QuestionFormContext) !== null;
  const { inHeader } = useContext(DialogCloseContext);
  if (useContext(TellContext))
    return (
      <DialogPrimitive.Title {...props} hidden>
        <Told piece="title">{children}</Told>
      </DialogPrimitive.Title>
    );
  const words = typeof children === 'string' ? <WrapWords text={children} /> : children;
  if (isThemed)
    return (
      <div {...title} className="orbis-dialog-title-bar">
        <DialogPrimitive.Title className={clsx('modal-title', className)} {...props}>
          {/* A title that a theme lays out as a row would lose the spaces between its words. */}
          <span>{words}</span>
        </DialogPrimitive.Title>
        {inHeader ? <DialogCloseButton /> : null}
      </div>
    );
  return (
    <DialogPrimitive.Title {...title} className={clsx('modal-title', className)} {...props}>
      {words}
    </DialogPrimitive.Title>
  );
};

const DialogDescription = ({ className, children, ...props }: React.ComponentProps<typeof DialogPrimitive.Description>) => {
  const { text, body } = useNames();
  const isTold = useContext(TellContext) !== null;
  const plain = onlyText(children);
  const all = isTold ? (plain ? [children] : Children.toArray(children)) : [];
  const told = plain ? all : all.filter(isParagraph);
  if (told.length)
    return (
      <>
        <DialogPrimitive.Description {...props} hidden>
          {told.map((words, at) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: Paragraphs keep their order.
            <Told key={at} piece="text">
              {isParagraph(words) ? words.props.children : words}
            </Told>
          ))}
        </DialogPrimitive.Description>
        {told.length < all.length ? <div className={clsx('modal-body', className)}>{all.filter((child) => !isParagraph(child))}</div> : null}
      </>
    );
  return (
    <DialogPrimitive.Description asChild {...(plain ? text : body)} {...props}>
      <div className={clsx('modal-body', className)}>{plain ? children : nameText(children, text)}</div>
    </DialogPrimitive.Description>
  );
};

const DialogSection = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div {...useNames().body} className={clsx('orbis-dialog-section', className)} {...props} />
);

const DialogFeedback = ({ className, ...props }: AlertProps) => <InlineFeedback className={clsx('orbis-dialog-feedback', className)} {...props} />;

export { Dialog, DialogTrigger, DialogContent, DialogHeader, DialogFooter, DialogTitle, DialogDescription, DialogSection, DialogFeedback };
