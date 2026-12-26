import type { AssistantProgram, AssistantStatus } from '@runtipi/common/schemas/assistant';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Switch } from '@/components/ui/Switch/Switch';
import { useWindowVisible } from '@/desktop/window-visibility';
import { requestJson } from '@/lib/dashboard-json';
import { useRefusal } from '@/lib/use-refusal';
import { useAppContext } from '@/context/app-context';
import { useEffect, useState } from 'react';
import { assistantStatus, openAssistant } from './assistant-access';
import './assistant-settings.css';

const states: Record<AssistantProgram['state'], string> = {
  ready: 'Ready',
  found: 'Not used',
  'signed-out': 'Not signed in',
  missing: 'Not installed',
  blocked: 'Blocked',
};

export function AssistantSettings() {
  const client = useQueryClient();
  const { setAppContext, assistantReady } = useAppContext();
  const [removing, setRemoving] = useState('');
  const [login, setLogin] = useState<{ id: string; url: string; userCode?: string; name: string } | null>(null);
  const refused = useRefusal();
  const status = useQuery({ ...assistantStatus, enabled: useWindowVisible() });
  const change = useMutation({
    meta: { invalidates: false },
    mutationFn: (enabled: boolean) => requestJson('/api/assistant', { method: 'PUT', body: { enabled }, timeout: 20_000, refused }),
    onSuccess: (_, enabled) => {
      setLogin(null);
      client.setQueryData(assistantStatus.queryKey, { enabled, program: null, programs: [] });
      if (enabled) return client.invalidateQueries({ queryKey: assistantStatus.queryKey });
    },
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
      setRemoving('');
      client.setQueryData(assistantStatus.queryKey, next);
    },
  });
  const finish = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ id, code, cancel }: { id: string; code?: string; cancel?: boolean }) =>
      requestJson('/api/assistant/finish', { body: { id, code, cancel }, timeout: 370000, refused }),
    onSettled: () => {
      setLogin(null);
      void client.invalidateQueries({ queryKey: assistantStatus.queryKey });
    },
  });
  const begin = useMutation({
    meta: { invalidates: false },
    mutationFn: async ({ program, name }: { program: string; name: string }) => {
      const next = (await requestJson('/api/assistant/login', { body: { program }, timeout: 70000, refused })) as {
        id: string;
        url: string;
        userCode?: string;
      };
      return { ...next, name };
    },
    onSuccess: (next) => {
      finish.reset();
      setLogin(next);
    },
  });
  const { data } = status;
  const ready = data?.programs.some((one) => one.state === 'ready');
  useEffect(() => {
    if (ready !== undefined && ready !== assistantReady) setAppContext?.({ assistantReady: ready });
  }, [ready, setAppContext, assistantReady]);
  const busy = !!login || begin.isPending || manage.isPending || choose.isPending || change.isPending;
  const failure = manage.error ?? begin.error ?? finish.error;

  const problem = status.error?.message ?? data?.unavailable;
  const looking = data?.enabled && !data.programs.length;
  return (
    <div id="setting-assistant" className="docker-tailscale-inventory assistant-settings">
      <div>
        <h3 id="assistant-heading" tabIndex={-1}>
          Ask Orbis
        </h3>
        <p>
          Ask questions about this server in Orbis. An AI tool that you choose here answers. It can only look, and changes wait for you to confirm
          them. Your questions and what it looks up go to the company of that tool.
        </p>
      </div>
      <Switch
        label="Allow questions"
        checked={data?.enabled ?? false}
        disabled={!data || change.isPending}
        onCheckedChange={(enabled) => change.mutate(enabled)}
      />
      {change.error ? <InlineFeedback>{change.error.message}</InlineFeedback> : null}
      {choose.error ? <InlineFeedback>{choose.error.message}</InlineFeedback> : null}
      {failure ? <InlineFeedback>{failure.message}</InlineFeedback> : null}
      {login ? (
        <form
          className="agent-connect-form"
          onSubmit={(event) => {
            event.preventDefault();
            const code = String(new FormData(event.currentTarget).get('code') ?? '').trim();
            finish.mutate({ id: login.id, ...(code && { code }) });
          }}
        >
          <a href={login.url} target="_blank" rel="noreferrer">
            Sign in to {login.name}
          </a>
          {login.userCode ? (
            <p>
              Enter this code on the sign-in page. <strong>{login.userCode}</strong>
            </p>
          ) : (
            <label>
              Paste the code from Claude <input name="code" autoComplete="off" required maxLength={4096} />
            </label>
          )}
          <div className="assistant-actions">
            <Button type="button" onClick={() => finish.mutate({ id: login.id, cancel: true })}>
              Cancel
            </Button>
            <Button type="submit" loading={finish.isPending}>
              Continue
            </Button>
          </div>
        </form>
      ) : null}
      {problem ? (
        <p>{problem}</p>
      ) : data && !data.enabled ? null : data && !looking ? (
        <ul className="docker-tailscale-list">
          {data.programs.map(({ id, name, account, state, chosen, hint, managed, plan }, index) => {
            const program = id.split(':')[0] ?? '';
            const install =
              !data.programs.some((one) => one.managed && one.id.startsWith(`${program}:`)) &&
              !data.programs.slice(index + 1).some((one) => one.id.startsWith(`${program}:`));
            const active = manage.variables?.program === program && manage.isPending;
            const label = account && !managed ? `${name} of ${account}` : name;
            const pending = choose.isPending && choose.variables.program === id;
            return (
              <li key={id}>
                <div>
                  <strong>{label}</strong>
                  {plan ? <small className="assistant-plan">{plan}</small> : null}
                  {hint ? <small>{hint}</small> : null}
                </div>
                <span>{states[state]}</span>
                <section className="assistant-actions">
                  {account && (!managed || chosen) ? (
                    <Button
                      type="button"
                      aria-label={`${chosen ? 'Stop using' : 'Use'} ${label}`}
                      loading={pending}
                      disabled={busy}
                      onClick={() => choose.mutate({ program: id, use: !chosen })}
                    >
                      {chosen ? 'Stop using' : 'Use'}
                    </Button>
                  ) : null}
                  {install ? (
                    <Button
                      type="button"
                      aria-label={`Install ${name}`}
                      disabled={busy}
                      loading={active}
                      onClick={() => manage.mutate({ program, action: 'install' })}
                    >
                      Install
                    </Button>
                  ) : null}
                  {managed && removing !== id ? (
                    <>
                      <Button
                        type="button"
                        disabled={busy}
                        loading={begin.isPending && begin.variables.program === program}
                        onClick={() => begin.mutate({ program, name })}
                      >
                        Sign in
                      </Button>
                      {!chosen && state === 'found' ? (
                        <Button type="button" disabled={busy} onClick={() => choose.mutate({ program: id, use: true })}>
                          Use
                        </Button>
                      ) : null}
                      <Button type="button" disabled={busy} loading={active} onClick={() => manage.mutate({ program, action: 'update' })}>
                        Update
                      </Button>
                      <Button type="button" disabled={busy} onClick={() => setRemoving(id)}>
                        Remove
                      </Button>
                    </>
                  ) : null}
                  {managed && removing === id ? (
                    <>
                      <span>Remove {name} and its sign-in?</span>
                      <Button type="button" disabled={busy} onClick={() => setRemoving('')}>
                        Cancel
                      </Button>
                      <Button type="button" loading={active} disabled={busy} onClick={() => manage.mutate({ program, action: 'remove' })}>
                        Remove
                      </Button>
                    </>
                  ) : null}
                </section>
              </li>
            );
          })}
        </ul>
      ) : (
        <p>Checking…</p>
      )}
      {data?.enabled && data.programs.some(({ state }) => state === 'ready') ? (
        <div>
          <Button type="button" onClick={() => openAssistant()}>
            Ask Orbis
          </Button>
        </div>
      ) : null}
    </div>
  );
}
