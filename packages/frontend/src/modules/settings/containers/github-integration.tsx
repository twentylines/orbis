import { IconBrandGithub } from '@tabler/icons-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { ConnectGithub } from '@/modules/themes/library/connect-github';
import { githubRequests, useThemeGithub } from '@/modules/themes/library/themes-api';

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
    <section part="section" id="setting-github" className="orbis-integration" aria-labelledby="github-heading">
      <h2 id="github-heading" tabIndex={-1}>
        <IconBrandGithub size={26} aria-hidden="true" /> <span className="orbis-control-label">GitHub</span>
      </h2>
      <p>Sends themes you made to the theme store. Nothing is sent until you select Publish.</p>
      <dl className="tailscale-access-facts">
        <div>
          <dt>Account</dt>
          <dd>{login ?? 'Not connected'}</dd>
        </div>
      </dl>
      {problem ? <InlineFeedback>{problem}</InlineFeedback> : null}
      {!login && disconnect.data ? (
        <p>
          The account was removed from this server. You can also{' '}
          <a className="theme-github-link" href={disconnect.data.revoke} target="_blank" rel="noreferrer">
            take back the permission on GitHub
          </a>
          .
        </p>
      ) : null}
      <div>
        {login ? (
          <Button type="button" onClick={() => setAsking('disconnect')}>
            Disconnect
          </Button>
        ) : (
          <Button type="button" intent="primary" onClick={() => setAsking('connect')}>
            Connect GitHub
          </Button>
        )}
      </div>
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
