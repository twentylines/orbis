import { RootCommands } from './root-commands';
import type { AssistantProgram, AssistantStatus } from '@runtipi/common/schemas/assistant';
import { IconCheck, IconDots } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/DropdownMenu/DropdownMenu';
import { Grow } from '@/components/ui/Grow/Grow';
import { Switch } from '@/components/ui/Switch/Switch';
import { useWindowVisible } from '@/desktop/window-visibility';
import { requestJson } from '@/lib/dashboard-json';
import { useRefusal } from '@/lib/use-refusal';
import { useAppContext } from '@/context/app-context';
import { ConfirmDialog } from '@/modules/app/components/dialogs/confirm-dialog';
import { IntegrationHead } from '@/modules/settings/containers/integration-head';
import { providerOf } from '@/modules/ask/ask-models';
import { ProviderMark } from '@/modules/widgets/provider-mark';
import { type CSSProperties, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { assistantStatus } from './assistant-access';
import { AssistantSignIn, type SignInPage } from './assistant-sign-in';
import './assistant-settings.css';

type Own = { program: string; name: string };
type Shown = Omit<AssistantProgram, 'state' | 'company'> & { state: AssistantProgram['state'] | 'looking' };

const states: Record<Shown['state'], string> = {
  looking: 'Looking…',
  ready: 'Ready',
  found: 'Not used yet',
  'signed-out': 'Not signed in',
  missing: 'Not installed',
  blocked: 'Not usable right now',
};
const expected: Shown[] = [
  { id: 'claude', name: 'Claude Code', state: 'looking', chosen: false, hint: '' },
  { id: 'codex', name: 'Codex', state: 'looking', chosen: false, hint: '' },
];
const permissions = [
  { kind: 'full', name: 'Full access', about: 'Works on this server without asking. Repairs and root commands still ask.' },
  { kind: 'unattended', name: 'Unattended', about: 'Full access here and on paired servers that allow it.' },
] as const;

/** What the server says is shown where it adds something to the state and the account. */
const noteOf = ({ state, managed, hint }: Shown) =>
  (state === 'signed-out' && !managed) || (state === 'found' && !managed && !hint.startsWith('Belongs to ')) ? hint : '';

function Program({ program, children }: { program: Shown; children?: ReactNode }) {
  const { id, name, account, managed, state, plan } = program;
  const note = noteOf(program);
  const facts = [
    state === 'signed-out' && (account || !note) ? states[state] : '',
    account && !managed ? `Account ${account}` : '',
    plan?.replace(/ subscription$/, ''),
  ].filter(Boolean);
  return (
    <>
      <span className="integration-icon">
        <ProviderMark program={id} size={22} />
      </span>
      <div className="assistant-program">
        <strong>{name}</strong>
        {facts.length || !note ? (
          <small>
            {(facts.length ? facts : [states[state]]).map((fact) => (
              <span key={fact}>{fact}</span>
            ))}
          </small>
        ) : null}
        {note ? <small>{note}</small> : null}
      </div>
      {children}
    </>
  );
}

function Problem({ text, reason, children }: { text: string; reason?: string; children?: ReactNode }) {
  return (
    <InlineFeedback role={reason === undefined ? 'alert' : 'group'}>
      <div className="assistant-problem">
        <strong>{text}</strong>
        {reason ? <small>{reason}</small> : null}
      </div>
      {children}
    </InlineFeedback>
  );
}

export function AssistantSettings() {
  const id = useId();
  const client = useQueryClient();
  const { setAppContext, assistantReady } = useAppContext();
  const [removing, setRemoving] = useState<Own>();
  const [signing, setSigning] = useState<Own>();
  const [retrying, setRetrying] = useState('');
  const turn = useRef(0);
  const refused = useRefusal();
  const status = useQuery({ ...assistantStatus, enabled: useWindowVisible() });
  const refresh = () => client.invalidateQueries({ queryKey: assistantStatus.queryKey });
  const change = useMutation({
    meta: { invalidates: false },
    mutationFn: (enabled: boolean) => requestJson('/api/assistant', { method: 'PUT', body: { enabled }, timeout: 20_000, refused }),
    onSuccess: (_, enabled) => {
      choose.reset();
      manage.reset();
      client.setQueryData(assistantStatus.queryKey, { enabled, program: null, programs: [] });
      if (enabled) return refresh();
    },
  });
  const forbid = useMutation({
    meta: { invalidates: false },
    mutationFn: (kind: 'full' | 'unattended') => requestJson(`/api/assistant/${kind}`, { body: { allow: false }, timeout: 20_000, refused }),
    onSuccess: refresh,
  });
  const choose = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ program, use }: { program: string; use: boolean }) =>
      requestJson('/api/assistant/programs', { method: 'PUT', body: { program, use }, timeout: 90_000, refused }) as Promise<AssistantStatus>,
    onSuccess: (next) => client.setQueryData(assistantStatus.queryKey, next),
  });
  const manage = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ program, action }: { program: string; action: string }) =>
      requestJson('/api/assistant/manage', { body: { program, action }, timeout: 680000, refused }) as Promise<AssistantStatus>,
    onSuccess: (next) => {
      setRemoving(undefined);
      client.setQueryData(assistantStatus.queryKey, next);
    },
  });
  const finish = useMutation({
    meta: { invalidates: false },
    mutationFn: (answer: { id: string; code?: string; cancel?: boolean }) =>
      requestJson('/api/assistant/finish', { body: answer, timeout: 370000, refused }),
    onSuccess: (_, { cancel }) => cancel || setSigning(undefined),
    onSettled: () => void refresh(),
  });
  const begin = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ program }: Own & { turn: number }) =>
      requestJson('/api/assistant/login', { body: { program }, timeout: 70000, refused }) as Promise<SignInPage>,
    onSuccess: (page, asked) => {
      if (asked.turn !== turn.current) finish.mutate({ id: page.id, cancel: true });
    },
  });
  const signIn = (own: Own) => {
    finish.reset();
    setSigning(own);
    begin.mutate({ ...own, turn: ++turn.current });
  };
  const cancelSignIn = () => {
    turn.current++;
    setSigning(undefined);
    if (begin.data && !finish.isError) finish.mutate({ id: begin.data.id, cancel: true });
  };
  const { data } = status;
  const ready = data?.programs.some((one) => one.state === 'ready');
  useEffect(() => {
    if (ready !== undefined && ready !== assistantReady) setAppContext?.({ assistantReady: ready });
  }, [ready, setAppContext, assistantReady]);
  const busy = signing !== undefined || begin.isPending || manage.isPending || choose.isPending || change.isPending;

  const enabled = data?.enabled ?? (status.isPending && assistantReady === true);
  const problem = status.isError ? status.error.message : data?.unavailable;
  const programs: Shown[] = data?.programs.length ? data.programs : status.isFetching ? expected : [];
  const again = (from: string) => {
    setRetrying(from);
    void status.refetch().finally(() => setRetrying(''));
  };
  const tryAgain = (from: string, label = '') => (
    <Button
      type="button"
      aria-label={`Try again ${label}`.trim()}
      disabled={busy || retrying !== ''}
      loading={retrying === from}
      onClick={() => again(from)}
    >
      Try again
    </Button>
  );

  const row = (one: Shown, index: number) => {
    const { name, account, state, chosen, managed } = one;
    const program = providerOf(one.id);
    const install =
      !programs.some((other) => other.managed && other.id.startsWith(`${program}:`)) &&
      !programs.slice(index + 1).some((other) => other.id.startsWith(`${program}:`));
    const active = manage.variables?.program === program && manage.isPending;
    const label = account && !managed ? `${name} of ${account}` : name;
    const own = { program, name };
    const button = (words: string, run: () => void, loading = false) => (
      <Button type="button" intent={ready ? 'default' : 'primary'} aria-label={`${words} ${label}`} disabled={busy} loading={loading} onClick={run}>
        {words}
      </Button>
    );
    const choosing = choose.isPending && choose.variables.program === one.id;
    const setUp = () => manage.mutate({ program, action: 'install' });
    const offered = !account && install;
    const main =
      state === 'looking' ? null : state === 'found' ? (
        button('Use', () => choose.mutate({ program: one.id, use: true }), choosing)
      ) : managed && state === 'signed-out' ? (
        button('Sign in', () => signIn(own))
      ) : offered ? (
        button('Install', setUp, active)
      ) : state === 'ready' ? (
        <span className="assistant-ready">
          <IconCheck size={16} aria-hidden="true" /> {states.ready}
        </span>
      ) : null;
    const more: [string, () => void][] = [
      ...(chosen ? [['Stop using', () => choose.mutate({ program: one.id, use: false })] as [string, () => void]] : []),
      ...(managed && state !== 'signed-out' ? [['Sign in again', () => signIn(own)] as [string, () => void]] : []),
      ...(managed ? [['Update', () => manage.mutate({ program, action: 'update' })] as [string, () => void]] : []),
      ...(install && (account || state === 'blocked') && state !== 'looking' ? [['Install for Orbis', setUp] as [string, () => void]] : []),
      ...(managed ? [['Remove', () => setRemoving(own)] as [string, () => void]] : []),
    ];
    const failure =
      choose.isError && choose.variables.program === one.id
        ? choose.error.message
        : manage.isError && !removing && manage.variables.program === program && (managed || install)
          ? manage.error.message
          : undefined;
    const first = programs.findIndex((other) => providerOf(other.id) === program) === index;
    return (
      <li key={first ? program : one.id} style={{ '--row': index } as CSSProperties}>
        <Program program={one}>
          {main || more.length ? (
            <div className="assistant-actions">
              {main}
              {more.length ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      type="button"
                      size="icon"
                      className="more-button"
                      aria-label={`More for ${label}`}
                      disabled={busy}
                      loading={(active && (!offered || state === 'blocked')) || (choosing && chosen)}
                    >
                      <IconDots size={16} />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {more.map(([words, run]) => (
                      <DropdownMenuItem asks={words === 'Remove' || words === 'Sign in again'} key={words} onSelect={run}>
                        {words}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          ) : null}
          {state === 'blocked' ? (
            <Problem text={`${name} cannot be used right now.`} reason={one.hint}>
              {tryAgain(one.id, label)}
            </Problem>
          ) : null}
          {failure ? <Problem text={failure} /> : null}
        </Program>
      </li>
    );
  };

  return (
    <section part="section" id="setting-assistant" className="integration assistant-settings" aria-labelledby="assistant-heading">
      <IntegrationHead
        id="assistant-heading"
        icon={<OrbisLogo size={24} plain />}
        title="Orbis Agent"
        about="Manages your server for you: installs, updates and repairs apps, changes settings and answers questions."
      >
        <div className="assistant-switch">
          {status.isPending && !enabled ? <span className="assistant-checking">Checking…</span> : null}{' '}
          <Switch
            aria-labelledby="assistant-heading"
            aria-describedby="assistant-heading-about"
            checked={enabled}
            disabled={!data || change.isPending}
            onCheckedChange={(on) => change.mutate(on)}
          />
        </div>{' '}
      </IntegrationHead>
      {change.error ? <InlineFeedback>{change.error.message}</InlineFeedback> : null}
      <Grow open={enabled || problem !== undefined || retrying === 'all'} step="tools" className="assistant-tools">
        <div className="assistant-body" data-arriving={change.isSuccess || undefined}>
          {problem || (data?.enabled && !programs.length) ? (
            <Problem text={problem ?? 'No AI tool was found on this server.'}>{tryAgain('all')}</Problem>
          ) : (
            <>
              <ul className="integration-list" aria-label="AI tools" aria-busy={programs === expected || undefined}>
                {programs.map(row)}
              </ul>
              {permissions.map(({ kind, name, about }) => (
                <Grow key={kind} open={(kind === 'full' ? data?.allowsFull : data?.allowsUnattended) === true}>
                  <div className="assistant-permission">
                    <div>
                      <strong id={`${id}-${kind}`}>{name}</strong>
                      <small id={`${id}-${kind}-about`}>{about}</small>
                    </div>
                    <Switch
                      aria-labelledby={`${id}-${kind}`}
                      aria-describedby={`${id}-${kind}-about`}
                      checked
                      disabled={forbid.isPending}
                      onCheckedChange={() => forbid.mutate(kind)}
                    />
                  </div>
                </Grow>
              ))}
              <RootCommands />
              {forbid.error ? <InlineFeedback>{forbid.error.message}</InlineFeedback> : null}
              <p className="assistant-privacy">
                Your questions and what the assistant looks up are sent to Anthropic or OpenAI, and use your plan there.
              </p>
            </>
          )}
        </div>
      </Grow>
      <AssistantSignIn
        name={signing?.name ?? ''}
        open={signing !== undefined}
        page={begin.isSuccess ? begin.data : undefined}
        problem={begin.error?.message ?? finish.error?.message}
        finish={finish}
        onCancel={cancelSignIn}
        onRetry={() => signing && signIn(signing)}
      />
      <ConfirmDialog
        title={`Remove ${removing?.name ?? 'this tool'}?`}
        submitLabel="Remove"
        intent="danger"
        busy={manage.isPending}
        isOpen={removing !== undefined}
        onClose={() => {
          setRemoving(undefined);
          manage.reset();
        }}
        onConfirm={() => removing && manage.mutate({ program: removing.program, action: 'remove' })}
      >
        {removing && manage.error ? manage.error.message : 'Its sign-in on this server is removed too.'}
      </ConfirmDialog>
    </section>
  );
}
