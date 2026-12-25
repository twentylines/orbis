import { Button } from '@/components/ui/Button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/Dialog/Dialog';
import type { ComponentProps, ReactNode } from 'react';

type Props = Pick<ComponentProps<typeof DialogContent>, 'type' | 'size' | 'className' | 'busy'> & {
  title: ReactNode;
  submitLabel: string;
  intent: ComponentProps<typeof Button>['intent'];
  isOpen: boolean;
  onClose: () => void;
  onConfirm: () => void;
  children: ReactNode;
};

export const ConfirmDialog = ({ title, submitLabel, intent, isOpen, onClose, onConfirm, children, ...content }: Props) => (
  <Dialog open={isOpen} onOpenChange={onClose}>
    <DialogContent kind="question" data-destructive={intent === 'danger' || intent === 'warning' || undefined} {...content}>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
      </DialogHeader>
      <DialogDescription>{children}</DialogDescription>
      <DialogFooter>
        <Button onClick={onConfirm} intent={intent}>
          {submitLabel}
        </Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>
);
