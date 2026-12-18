import { batchLifecycleChanged } from '@/desktop/app-event-cache';
import { restartAllAppsMutation, startAllAppsMutation, stopAllAppsMutation } from '@/api-client/@tanstack/react-query.gen';
import { useRef, useState } from 'react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  DropdownMenuChevron,
} from '@/components/ui/DropdownMenu/DropdownMenu';
import { AnchoredDialogContent } from '@/components/ui/Dialog/AnchoredDialogContent';
import { ActionConfirmationChoices } from '@/components/ui/Dialog/ActionConfirmationChoices';
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/Dialog';
import type { TranslatableError } from '@/types/error.types';
import { IconAdjustmentsHorizontal, IconPlayerPause, IconPlayerPlay, IconRotateClockwise } from '@tabler/icons-react';
import { useMutation } from '@tanstack/react-query';
import toast from 'react-hot-toast';
import { useTranslation } from 'react-i18next';

const actions = {
  START: { mutation: startAllAppsMutation, Icon: IconPlayerPlay },
  STOP: { mutation: stopAllAppsMutation, Icon: IconPlayerPause },
  RESTART: { mutation: restartAllAppsMutation, Icon: IconRotateClockwise },
};

type Action = keyof typeof actions;

export function BatchActionsMenu() {
  const [review, setReview] = useState<Action | null>(null);
  return (
    <div className="desktop-batch-controls">
      <DropdownMenu>
        <DropdownMenuTrigger>
          <IconAdjustmentsHorizontal size={17} aria-hidden="true" />
          <span className="orbis-control-label">Manage Orbis apps</span>
          <DropdownMenuChevron />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          sideOffset={6}
          style={{ zIndex: 2000 }}
          className="orbis-select-content batch-actions-menu"
          inert={review !== null}
          onInteractOutside={(event) => {
            if (review) event.preventDefault();
          }}
        >
          {(['START', 'STOP', 'RESTART'] as const).map((action) => (
            <BatchActionButton key={action} action={action} open={review === action} setReview={setReview} />
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function BatchActionButton({ action, open, setReview }: { action: Action; open: boolean; setReview: (action: Action | null) => void }) {
  const { t } = useTranslation();
  const anchor = useRef<HTMLDivElement>(null);
  const close = () => setReview(null);
  const { mutation, Icon } = actions[action];
  const label = t(`MY_APPS_${action}_ALL_FORM_SUBMIT`);
  const request = useMutation({
    ...mutation(),
    meta: { invalidates: batchLifecycleChanged },
    onMutate: close,
    onSuccess: () => {
      toast.loading(t(`MY_APPS_${action}_ALL_IN_PROGRESS`), { duration: 3000 });
    },
    onError: (error: TranslatableError) => {
      toast.error(t(error.message, error.intlParams));
    },
  });

  return (
    <>
      <Dialog open={open} onOpenChange={close}>
        <AnchoredDialogContent action anchor={anchor} size="sm" data-action-tint={action === 'START' ? 'success' : 'warning'}>
          <DialogHeader>
            <DialogTitle>{t(`MY_APPS_${action}_ALL_FORM_TITLE`)}</DialogTitle>
          </DialogHeader>
          <DialogDescription>{t(`MY_APPS_${action}_ALL_FORM_SUBTITLE`)}</DialogDescription>
          <ActionConfirmationChoices
            cancelLabel="Cancel"
            confirmLabel={label}
            pending={request.isPending}
            onCancel={close}
            onConfirm={() => request.mutate({})}
          />
        </AnchoredDialogContent>
      </Dialog>
      <DropdownMenuItem
        ref={anchor}
        disabled={request.isPending}
        onSelect={(event) => {
          event.preventDefault();
          setReview(action);
        }}
      >
        <Icon size={18} aria-hidden="true" />
        {label}
      </DropdownMenuItem>
    </>
  );
}
