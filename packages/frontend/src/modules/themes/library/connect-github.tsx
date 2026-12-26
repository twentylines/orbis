import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { RecoveryProgress } from '@/components/recovery-progress/recovery-progress';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFooter, DialogHeader, DialogSection, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { useAppContext } from '@/context/app-context';
import { copyText } from '@/lib/clipboard';
import { githubRequests, ThemeRefused } from './themes-api';
import '@/modules/host-transfer/transfer-digits.css';
import './theme-publish.css';

/** What opened it can go away once it has returned there. */
const closing = 320;
const wordsOf = (error: unknown) => (error instanceof Error && error.message ? error.message : 'GitHub did not answer. Try again.');

/** GitHub shows a page for the code, and Orbis waits until it was entered there. */
export function ConnectGithub({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <PressedDialogContent size="md">
        <DialogHeader>
          <DialogTitle>Connect GitHub</DialogTitle>
        </DialogHeader>
        <Code onClose={onClose} />
      </PressedDialogContent>
    </Dialog>
  );
}

function Code({ onClose }: { onClose: () => void }) {
  const client = useQueryClient();
  const { user } = useAppContext();
  const [copied, setCopied] = useState('Copy');
  const code = useQuery({
    queryKey: ['github-code', user.id],
    queryFn: githubRequests.connect,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 0,
    retry: false,
  });
  const wait = useQuery({
    queryKey: ['github-wait', user.id, code.data?.code],
    queryFn: githubRequests.poll,
    enabled: code.data !== undefined && !code.isFetching,
    refetchInterval: ({ state }) => (state.error || state.data?.login ? false : (state.data?.interval ?? code.data?.interval ?? 5) * 1000),
    refetchIntervalInBackground: true,
    staleTime: 0,
    gcTime: 0,
    retry: (count, error) => count < 3 && !(error instanceof ThemeRefused && error.status === 409),
  });
  const login = wait.data?.login;
  const done = useRef(onClose);
  done.current = onClose;
  useEffect(() => {
    if (!login) return;
    done.current();
    setTimeout(() => void client.invalidateQueries({ queryKey: ['themes'] }), closing);
  }, [login, client]);
  const failure = code.error ?? wait.error;
  return (
    <>
      <DialogDescription>
        Enter this code{' '}
        <a className="theme-github-link" href={code.data?.address ?? 'https://github.com/login/device'} target="_blank" rel="noreferrer">
          on GitHub
        </a>
        . Orbis can then send your themes to the theme store in your name.
      </DialogDescription>
      <DialogSection className="theme-github">
        {failure ? (
          <InlineFeedback>{wordsOf(failure)}</InlineFeedback>
        ) : (
          <>
            <strong key={code.data?.code} className="transfer-digits theme-github-code">
              {code.data?.code ?? '…'}
            </strong>
            <RecoveryProgress label={code.data ? 'Waiting for GitHub' : 'Asking GitHub for a code'} />
          </>
        )}
      </DialogSection>
      <DialogFooter>
        <Button type="button" variant="outline" data-confirmation-cancel onClick={onClose}>
          Cancel
        </Button>
        {failure ? (
          <Button type="button" intent="primary" loading={code.isFetching} onClick={() => void code.refetch()}>
            Try again
          </Button>
        ) : (
          <Button
            type="button"
            intent="primary"
            disabled={!code.data}
            onClick={async () => code.data && setCopied((await copyText(code.data.code)) ? 'Copied' : 'Select it to copy')}
          >
            {copied}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
