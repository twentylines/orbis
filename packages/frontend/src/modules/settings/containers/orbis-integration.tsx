import { type FormEvent, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { Button } from '@/components/ui/Button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFeedback,
  DialogFooter,
  DialogHeader,
  DialogSection,
  DialogTitle,
} from '@/components/ui/Dialog/Dialog';
import { Input } from '@/components/ui/Input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { useWindowVisible } from '@/desktop/window-visibility';
import { copyText } from '@/lib/clipboard';
import { readJson, requestJson } from '@/lib/dashboard-json';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { BackupAccountFields } from '@/modules/system-backups/backup-account-fields';
import { useTranslation } from 'react-i18next';
import { agentClients, type AgentClientId } from './agent-clients';
import './orbis-integration.css';

type Access = 'view' | 'manage' | 'full';
type AgentApp = { id: string; name: string; access: Access; createdAt: number; expiresAt: number; lastUsedAt: number | null; active: boolean };

const queryKey = ['orbis-agent-access'];
const accessLabels: Record<Access, string> = {
  view: 'View only',
  manage: 'Manage apps',
  full: 'Full control',
};
const accessHints: Record<Access, string> = {
  view: 'Reads status, settings and logs. Changes nothing.',
  manage: 'Reads everything. Installs, starts, stops, updates and backs up apps, and changes their settings.',
  full: 'Does all of that. Deletes and restores apps, updates the system and restarts the server too.',
};
const lifetimes = { 30: '30 days', 90: '90 days', 365: '1 year' } as const;

const date = (value: number) => new Date(value).toLocaleDateString(undefined, { dateStyle: 'medium' });
const appState = ({ active, expiresAt, lastUsedAt }: AgentApp) =>
  active
    ? `${lastUsedAt ? `Last used ${date(lastUsedAt)}` : 'Not used yet'}, valid until ${date(expiresAt)}`
    : expiresAt <= Date.now()
      ? 'Expired. Connect it again.'
      : 'Disconnected by a new password. Connect it again.';

function useRefusal() {
  const { t } = useTranslation();
  return async (response: Response) => {
    const body = (await response.json().catch(() => null)) as { message?: string; intlParams?: Record<string, string> } | null;
    return new Error(body?.message ? t(body.message, body.intlParams ?? {}) : 'Orbis did not answer. Try again.');
  };
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState<boolean>();
  return (
    <Button type="button" onClick={async () => setCopied(await copyText(text))}>
      {copied === undefined ? label : copied ? 'Copied' : 'Select the text to copy it'}
    </Button>
  );
}

function ConnectForm({ onConnected }: { onConnected: (key: string) => void }) {
  const form = useId();
  const refused = useRefusal();
  const [access, setAccess] = useState<Access>('manage');
  const [days, setDays] = useState<keyof typeof lifetimes>(90);
  const connect = useMutation({
    meta: { invalidates: false },
    mutationFn: async (fields: FormData) => {
      const code = fields.get('totpCode');
      const answer = (await requestJson('/api/agent-access', {
        body: {
          name: String(fields.get('name')).trim(),
          access,
          days,
          password: fields.get('password'),
          ...(code ? { totpCode: code } : {}),
        },
        timeout: 20_000,
        refused,
      })) as { key: string };
      return answer.key;
    },
    onSuccess: onConnected,
  });
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    connect.mutate(new FormData(event.currentTarget));
  };
  return (
    <>
      <DialogDescription>
        <form id={form} className="agent-connect-form" onSubmit={submit}>
          <Input
            name="name"
            id={`${form}-name`}
            label="Name"
            placeholder="Claude Code"
            maxLength={40}
            pattern=".*\S.*"
            required
            disabled={connect.isPending}
          />
          <div>
            <Select value={access} onValueChange={(value) => setAccess(value as Access)} disabled={connect.isPending}>
              <SelectTrigger id={`${form}-access`} label="Access" aria-describedby={`${form}-access-hint`}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {Object.entries(accessLabels).map(([value, label]) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p id={`${form}-access-hint`} className="agent-connect-hint">
              {accessHints[access]}
            </p>
          </div>
          <Select value={String(days)} onValueChange={(value) => setDays(Number(value) as keyof typeof lifetimes)} disabled={connect.isPending}>
            <SelectTrigger id={`${form}-days`} label="Valid for">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(lifetimes).map(([value, label]) => (
                <SelectItem key={value} value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <BackupAccountFields id={form} label="Your Orbis password" disabled={connect.isPending} />
        </form>
      </DialogDescription>
      {connect.error ? <DialogFeedback variant="danger">{connect.error.message}</DialogFeedback> : null}
      <DialogFooter>
        <Button type="submit" form={form} intent="primary" loading={connect.isPending}>
          Connect
        </Button>
      </DialogFooter>
    </>
  );
}

function Setup({ address, secret, onDone }: { address: string; secret: string; onDone: () => void }) {
  const id = useId();
  const [client, setClient] = useState<AgentClientId>('claude-code');
  const { hint, setup } = agentClients[client];
  const text = setup(address, secret);
  return (
    <>
      <DialogDescription>Copy this now. It holds the key of this app, and Orbis cannot show it again.</DialogDescription>
      <DialogSection className="agent-setup">
        <Select value={client} onValueChange={(value) => setClient(value as AgentClientId)}>
          <SelectTrigger id={`${id}-client`} label="AI app">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {Object.entries(agentClients).map(([value, { label }]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p>{hint}</p>
        <pre>
          <code>{text}</code>
        </pre>
      </DialogSection>
      <DialogFooter>
        <CopyButton key={client} text={text} label="Copy" />
        <Button type="button" intent="primary" onClick={onDone}>
          Done
        </Button>
      </DialogFooter>
    </>
  );
}

export function OrbisIntegration() {
  const visible = useWindowVisible();
  const queryClient = useQueryClient();
  const refused = useRefusal();
  const address = `${window.location.origin}/api/mcp`;
  const [connecting, setConnecting] = useState(false);
  const [secret, setSecret] = useState<string>();
  const [removing, setRemoving] = useState<AgentApp>();
  const connectButton = useRef<HTMLButtonElement>(null);
  const list = useQuery({
    queryKey,
    queryFn: async ({ signal }) =>
      (
        await readJson<{ apps: AgentApp[] }>(
          '/api/agent-access',
          AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
          'The connected AI apps could not be read.',
        )
      ).apps,
    staleTime: 30_000,
    retry: false,
    enabled: visible,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey });
  const remove = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ id }: AgentApp) => requestJson(`/api/agent-access/${id}`, { method: 'DELETE', timeout: 20_000, refused }),
    onSuccess: () => {
      setRemoving(undefined);
      return refresh();
    },
  });
  const close = () => {
    setConnecting(false);
    setSecret(undefined);
  };
  return (
    <section id="setting-orbis-integration" className="orbis-integration" aria-labelledby="orbis-integration-heading">
      <h2 id="orbis-integration-heading" tabIndex={-1}>
        <OrbisLogo size={26} /> <span className="orbis-control-label">Orbis</span>
      </h2>
      <p>Let AI apps such as Claude Code, Codex or Cursor look after this server. They reach Orbis through MCP, with your own AI account.</p>
      <dl className="tailscale-access-facts">
        <div>
          <dt>Address</dt>
          <dd>{address}</dd>
        </div>
      </dl>
      <div className="docker-tailscale-inventory">
        <h3>Connected AI apps</h3>
        {list.data?.length ? (
          <ul className="docker-tailscale-list">
            {list.data.map((app) => (
              <li key={app.id}>
                <div>
                  <strong>{app.name}</strong>
                  <small>{`${accessLabels[app.access]}. ${appState(app)}`}</small>
                </div>
                <Button type="button" aria-label={`Remove ${app.name}`} onClick={() => setRemoving(app)}>
                  Remove
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p>{list.isPending ? 'Checking…' : list.isError ? list.error.message : 'No AI app is connected.'}</p>
        )}
      </div>
      <div>
        <Button ref={connectButton} type="button" intent="primary" onClick={() => setConnecting(true)}>
          Connect an AI app
        </Button>
      </div>
      <Dialog open={connecting} onOpenChange={(open) => (open ? setConnecting(true) : close())}>
        <DialogContent size="md" restoreFocusTo={connectButton} onInteractOutside={(event) => secret && event.preventDefault()}>
          <DialogHeader>
            <DialogTitle>{secret ? 'Add Orbis to your AI app' : 'Connect an AI app'}</DialogTitle>
          </DialogHeader>
          {secret ? (
            <Setup address={address} secret={secret} onDone={close} />
          ) : (
            <ConnectForm
              onConnected={(key) => {
                setSecret(key);
                void refresh();
              }}
            />
          )}
        </DialogContent>
      </Dialog>
      <ConfirmDialog
        title={`Remove ${removing?.name ?? 'this app'}?`}
        submitLabel="Remove"
        intent="danger"
        busy={remove.isPending}
        isOpen={removing !== undefined}
        onClose={() => {
          setRemoving(undefined);
          remove.reset();
        }}
        onConfirm={() => removing && remove.mutate(removing)}
      >
        {remove.error ? remove.error.message : 'It loses its access to this server at once.'}
      </ConfirmDialog>
    </section>
  );
}
