import { type FormEvent, useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { IconDeviceLaptop } from '@tabler/icons-react';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Dialog, DialogDescription, DialogFeedback, DialogFooter, DialogHeader, DialogSection, DialogTitle } from '@/components/ui/Dialog/Dialog';
import { PressedDialogContent } from '@/components/ui/Dialog/PressedDialogContent';
import { Grow } from '@/components/ui/Grow/Grow';
import { Input } from '@/components/ui/Input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/Select/Select';
import { Switch } from '@/components/ui/Switch/Switch';
import { useWindowVisible } from '@/desktop/window-visibility';
import { copyText } from '@/lib/clipboard';
import { readJson, requestJson } from '@/lib/dashboard-json';
import { useRefusal } from '@/lib/use-refusal';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { BackupAccountFields } from '@/modules/system-backups/backup-account-fields';
import { agentClients, type AgentClientId } from './agent-clients';
import { Integration } from './integration-head';
import { useThemed } from '@/modules/themes/theme-box';
import './orbis-integration.css';

type Access = 'view' | 'manage' | 'full';
type Right = 'publish-themes' | 'files' | 'app-operations' | 'server-commands';
type AgentApp = {
  id: string;
  name: string;
  access: Access;
  rights: Right[];
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  active: boolean;
};

const queryKey = ['orbis-agent-access'];
const accessLabels: Record<Access, string> = {
  view: 'View only',
  manage: 'Manage apps',
  full: 'Full control',
};
const accessHints: Record<Access, string> = {
  view: 'Reads status, settings and logs. Changes nothing.',
  manage: 'Reads everything. Installs, starts, stops, updates and backs up apps, and changes their settings.',
  full: 'Does all of that. Deletes apps, updates the system and restarts the server too.',
};
const extras: { right: Right; field: string; label: string; hint: string; onlyFull?: true }[] = [
  { right: 'publish-themes', field: 'publishThemes', label: 'Publish themes', hint: 'Sends your own themes to the theme store.' },
  {
    right: 'files',
    field: 'files',
    label: 'Read and download files',
    hint: 'Reads files of apps and of this server, and hands them to you as a download. Files with secrets stay closed.',
  },
  {
    right: 'app-operations',
    field: 'appOperations',
    label: 'Work inside apps',
    hint: 'Changes files and Compose settings of apps, runs commands in them, restores their backups, adds app stores and uses paired servers.',
    onlyFull: true,
  },
  {
    right: 'server-commands',
    field: 'serverCommands',
    label: 'Run commands on this server',
    hint: 'Can inspect the server, repair supported files and restart services. Full root commands require Ask Orbis.',
    onlyFull: true,
  },
];
const extrasOf = (access: Access) => extras.filter(({ right, onlyFull }) => (access === 'view' ? right === 'files' : !onlyFull || access === 'full'));
const lifetimes = { 30: '30 days', 90: '90 days', 365: '1 year' } as const;

const date = (value: number) => new Date(value).toLocaleDateString(undefined, { dateStyle: 'medium' });
const appState = ({ active, expiresAt, lastUsedAt }: AgentApp) =>
  active
    ? `${lastUsedAt ? `Last used ${date(lastUsedAt)}` : 'Not used yet'}, valid until ${date(expiresAt)}`
    : expiresAt <= Date.now()
      ? 'Expired. Connect it again.'
      : 'Disconnected by a new password. Connect it again.';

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

function Permissions({ app, onChanged, onRemove }: { app: AgentApp; onChanged: () => Promise<unknown>; onRemove: () => void }) {
  const id = useId();
  const refused = useRefusal();
  const [asking, setAsking] = useState<Right>();
  const proof = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!asking) return;
    proof.current?.querySelector('input')?.focus({ preventScroll: true });
    const grown = window.setTimeout(() => proof.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }), 440);
    return () => window.clearTimeout(grown);
  }, [asking]);
  const change = useMutation({
    meta: { invalidates: false },
    mutationFn: async ({ field, allow, proof }: { field: string; allow: boolean; proof?: FormData }) => {
      const code = proof?.get('totpCode');
      await requestJson(`/api/agent-access/${app.id}/rights`, {
        method: 'PUT',
        body: { [field]: allow, ...(proof ? { password: proof.get('password') } : {}), ...(code ? { totpCode: code } : {}) },
        timeout: 20_000,
        refused,
      });
      await onChanged();
    },
    onSuccess: () => setAsking(undefined),
  });
  const busy = change.isPending;
  return (
    <>
      <DialogDescription>{`${accessLabels[app.access]}. You can also let it do this:`}</DialogDescription>
      <DialogSection className="agent-rights">
        {extrasOf(app.access).map(({ right, field, label, hint }) => {
          const allowed = app.rights.includes(right);
          return (
            <div key={right}>
              <Switch
                id={`${id}-${right}`}
                label={label}
                aria-describedby={`${id}-${right}-hint`}
                checked={allowed || asking === right}
                disabled={busy}
                onCheckedChange={(on) => {
                  change.reset();
                  if (on) setAsking(right);
                  else if (allowed) change.mutate({ field, allow: false });
                  else setAsking(undefined);
                }}
              />
              <p id={`${id}-${right}-hint`}>{hint}</p>
              <Grow open={asking === right && !allowed}>
                <form
                  ref={asking === right ? proof : undefined}
                  className="agent-connect-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    change.mutate({ field, allow: true, proof: new FormData(event.currentTarget) });
                  }}
                >
                  <BackupAccountFields id={`${id}-${right}`} label="Your Orbis password" disabled={busy} />
                  <Button type="submit" intent="primary" loading={busy}>
                    Allow
                  </Button>
                </form>
              </Grow>
            </div>
          );
        })}
      </DialogSection>
      {change.error ? <DialogFeedback variant="danger">{change.error.message}</DialogFeedback> : null}
      <DialogFooter>
        <Button type="button" intent="danger" variant="outline" disabled={busy} onClick={onRemove}>
          Remove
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
  const [managing, setManaging] = useState<string>();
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
  const themed = useThemed();
  const refresh = () => queryClient.invalidateQueries({ queryKey });
  const remove = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ id }: AgentApp) => requestJson(`/api/agent-access/${id}`, { method: 'DELETE', timeout: 20_000, refused }),
    onSuccess: () => {
      setRemoving(undefined);
      setManaging(undefined);
      return refresh();
    },
  });
  const close = () => {
    setConnecting(false);
    setSecret(undefined);
  };
  const managed = list.data?.find((app) => app.id === managing);
  return (
    <Integration
      id="setting-orbis-integration"
      heading="orbis-integration-heading"
      className="orbis-integration"
      icon={<IconDeviceLaptop size={22} aria-hidden="true" />}
      title="MCP server"
      about="Connect Claude Code, Codex or Cursor on your own computer to this server."
      tab="MCP"
      control={
        <Button ref={connectButton} type="button" aria-label="Connect an AI app" onClick={() => setConnecting(true)}>
          Connect
        </Button>
      }
    >
      {list.data?.length ? (
        <ul className={themed ? 'sheet-lines' : 'integration-list'} aria-label="Connected AI apps">
          {list.data.map((app) => (
            <li key={app.id}>
              <div>
                <strong>{app.name}</strong>
                <small data-ended={!app.active || undefined}>{app.active ? `${accessLabels[app.access]}. ${appState(app)}` : appState(app)}</small>
              </div>
              {app.active ? (
                <Button type="button" aria-label={`Permissions of ${app.name}`} onClick={() => setManaging(app.id)}>
                  Permissions
                </Button>
              ) : (
                <Button type="button" aria-label={`Remove ${app.name}`} onClick={() => setRemoving(app)}>
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      ) : list.isError ? (
        <InlineFeedback>{list.error.message}</InlineFeedback>
      ) : (
        <p className="integration-note">{list.isPending ? 'Checking…' : 'No AI app is connected.'}</p>
      )}
      <p className="integration-note">
        They connect through MCP at <span className="integration-address">{address}</span>
      </p>
      <Dialog open={connecting} onOpenChange={(open) => (open ? setConnecting(true) : close())}>
        <PressedDialogContent size="md" restoreFocusTo={connectButton} onInteractOutside={(event) => secret && event.preventDefault()}>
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
        </PressedDialogContent>
      </Dialog>
      <Dialog open={managed !== undefined} onOpenChange={(open) => !open && setManaging(undefined)}>
        <PressedDialogContent size="md">
          <DialogHeader>
            <DialogTitle>{managed?.name}</DialogTitle>
          </DialogHeader>
          {managed ? <Permissions key={managed.id} app={managed} onChanged={refresh} onRemove={() => setRemoving(managed)} /> : null}
        </PressedDialogContent>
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
    </Integration>
  );
}
