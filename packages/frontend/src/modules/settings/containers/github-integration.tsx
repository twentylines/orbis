import { IconBrandGithub } from '@tabler/icons-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { ConnectGithub } from '@/modules/themes/library/connect-github';
import { githubRequests, useThemeGithub } from '@/modules/themes/library/themes-api';
import { IntegrationHead } from './integration-head';

export function GithubIntegration() {
  const client = useQueryClient();
  const { data } = useThemeGithub();
  const [asking, setAsking] = useState<'connect' | 'disconnect' | null>(null);
  const disconnect = useMutation({
    meta: { invalidates: false },
    mutationFn: githubRequests.disconnect,
    onSuccess: async () => {
      await client.invalidateQueries({ queryKey: ['themes'] });
      setAsking(null);
    },
  });
  if (!data?.available) return null;
  const { login, problem } = data;
  return (
    <section part="section" id="setting-github" className="integration" aria-labelledby="github-heading">
      <IntegrationHead
        id="github-heading"
        icon={<IconBrandGithub size={22} aria-hidden="true" />}
        title="GitHub"
        about="Sends themes you made to the theme store, once you select Publish."
      >
        <Button type="button" aria-label={login ? 'Disconnect GitHub' : 'Connect GitHub'} onClick={() => setAsking(login ? 'disconnect' : 'connect')}>
          {login ? 'Disconnect' : 'Connect'}
        </Button>
      </IntegrationHead>
      <p className="integration-note">{login ? `Connected as ${login}.` : 'No account is connected.'}</p>
      {problem ? <InlineFeedback>{problem}</InlineFeedback> : null}
      {!login && disconnect.data ? (
        <p className="integration-note">
          The account was removed from this server. You can also{' '}
          <a className="theme-github-page" href={disconnect.data.revoke} target="_blank" rel="noreferrer">
            take back the permission on GitHub
          </a>
          .
        </p>
      ) : null}
      <ConnectGithub open={asking === 'connect'} onClose={() => setAsking(null)} />
      <ConfirmDialog
        title="Disconnect GitHub?"
        submitLabel="Disconnect"
        intent="danger"
        busy={disconnect.isPending}
        isOpen={asking === 'disconnect'}
        onClose={() => {
          setAsking(null);
          disconnect.reset();
        }}
        onConfirm={() => disconnect.mutate()}
      >
        {disconnect.error ? disconnect.error.message : 'Themes that are public stay public. You can connect it again at any time.'}
      </ConfirmDialog>
    </section>
  );
}
