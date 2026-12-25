import type { AssistantProgram, AssistantStatus } from '@runtipi/common/schemas/assistant';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Switch } from '@/components/ui/Switch/Switch';
import { useWindowVisible } from '@/desktop/window-visibility';
import { requestJson } from '@/lib/dashboard-json';
import { useRefusal } from '@/lib/use-refusal';
import { assistantEnabled, assistantStatus, openAssistant } from './assistant-access';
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
  const refused = useRefusal();
  const status = useQuery({ ...assistantStatus, enabled: useWindowVisible() });
  const change = useMutation({
    meta: { invalidates: false },
    mutationFn: (enabled: boolean) => requestJson('/api/assistant', { method: 'PUT', body: { enabled }, timeout: 20_000, refused }),
    onSuccess: (_, enabled) => {
      client.setQueryData(assistantEnabled.queryKey, { enabled });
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
  const { data } = status;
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
      {problem ? (
        <p>{problem}</p>
      ) : data && !data.enabled ? null : data && !looking ? (
        <ul className="docker-tailscale-list">
          {data.programs.map(({ id, name, account, state, chosen, hint }) => {
            const label = account ? `${name} of ${account}` : name;
            const pending = choose.isPending && choose.variables.program === id;
            return (
              <li key={id}>
                <div>
                  <strong>{label}</strong>
                  {hint ? <small>{hint}</small> : null}
                </div>
                <span>{states[state]}</span>
                {account ? (
                  <Button
                    type="button"
                    aria-label={`${chosen ? 'Stop using' : 'Use'} ${label}`}
                    loading={pending}
                    disabled={choose.isPending}
                    onClick={() => choose.mutate({ program: id, use: !chosen })}
                  >
                    {chosen ? 'Stop using' : 'Use'}
                  </Button>
                ) : null}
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
