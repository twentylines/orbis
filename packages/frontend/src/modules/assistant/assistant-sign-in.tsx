import type { UseMutationResult } from '@tanstack/react-query';
import { useId } from 'react';
import { RecoveryProgress } from '@/components/recovery-progress/recovery-progress';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFeedback, DialogFooter, DialogHeader, DialogSection, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { Input } from '@/components/ui/Input';
import '@/modules/host-transfer/transfer-digits.css';

export type SignInPage = { id: string; url: string; userCode?: string };
type Props = {
  name: string;
  open: boolean;
  page: SignInPage | undefined;
  problem: string | undefined;
  finish: Pick<UseMutationResult<unknown, Error, { id: string; code?: string }>, 'isPending' | 'mutate'>;
  onCancel: () => void;
  onRetry: () => void;
};

export function AssistantSignIn({ open, onCancel, ...props }: Props) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onCancel()}>
      <PressedDialogContent size="md" hideClose onInteractOutside={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Sign in to {props.name}</DialogTitle>
        </DialogHeader>
        <Steps {...props} onCancel={onCancel} />
      </PressedDialogContent>
    </Dialog>
  );
}

function Steps({ name, page, problem, finish, onCancel, onRetry }: Omit<Props, 'open'>) {
  const form = useId();
  return (
    <>
      {problem ? (
        <DialogFeedback variant="danger">{problem}</DialogFeedback>
      ) : page ? (
        <>
          <DialogDescription>
            {page.userCode ? 'Open the sign-in page and enter this code there.' : 'Sign in on the page, then paste the code you get there.'}
          </DialogDescription>
          <DialogSection>
            <form
              id={form}
              className="assistant-sign-in"
              onSubmit={(event) => {
                event.preventDefault();
                const code = String(new FormData(event.currentTarget).get('code') ?? '').trim();
                finish.mutate({ id: page.id, ...(code && { code }) });
              }}
            >
              {page.userCode ? <strong className="transfer-digits">{page.userCode}</strong> : null}
              <Button asChild>
                <a href={page.url} target="_blank" rel="noreferrer">
                  Open the sign-in page
                </a>
              </Button>
              {page.userCode ? null : (
                <Input name="code" id={`${form}-code`} label="Code" autoComplete="off" required maxLength={4096} disabled={finish.isPending} />
              )}
            </form>
          </DialogSection>
        </>
      ) : (
        <DialogSection className="assistant-sign-in-waiting">
          <RecoveryProgress label={`Asking ${name} for its sign-in page`} />
        </DialogSection>
      )}
      <DialogFooter>
        <Button type="button" variant="outline" data-confirmation-cancel onClick={onCancel}>
          Cancel
        </Button>
        {problem ? (
          <Button type="button" intent="primary" onClick={onRetry}>
            Try again
          </Button>
        ) : (
          <Button type="submit" form={form} intent="primary" disabled={!page} loading={finish.isPending}>
            Continue
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
