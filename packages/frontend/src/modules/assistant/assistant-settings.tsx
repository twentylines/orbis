import type { AssistantProgram } from '@runtipi/common/schemas/assistant';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { InlineFeedback } from '@/components/ui/Alert/Alert';
import { Button } from '@/components/ui/Button';
import { Switch } from '@/components/ui/Switch/Switch';
import { useWindowVisible } from '@/desktop/window-visibility';
import { requestJson } from '@/lib/dashboard-json';
import { useRefusal } from '@/lib/use-refusal';
import { assistantStatus, openAssistant } from './assistant-access';
import './assistant-settings.css';

const states: Record<AssistantProgram['state'], string> = {
  ready: 'Ready',
  'signed-out': 'Not signed in',
  missing: 'Not installed',
  blocked: 'Not offered',
};

export function AssistantSettings() {
  const client = useQueryClient();
  const refused = useRefusal();
  const status = useQuery({ ...assistantStatus, enabled: useWindowVisible() });
  const change = useMutation({
    meta: { invalidates: false },
    mutationFn: (enabled: boolean) => requestJson('/api/assistant', { method: 'PUT', body: { enabled }, timeout: 20_000, refused }),
    onSuccess: (_, enabled) => client.setQueryData(assistantStatus.queryKey, (old) => old && { ...old, enabled }),
  });
  const { data } = status;
  const problem = status.error?.message ?? data?.unavailable;
  return (
    <div id="setting-assistant" className="docker-tailscale-inventory assistant-settings">
      <div>
        <h3 id="assistant-heading" tabIndex={-1}>
          Ask Orbis
        </h3>
        <p>
          Ask questions about this server in Orbis. An AI tool installed on it answers with its own account. It can only look, and changes wait for
          you to confirm them. Your questions and what it looks up go to the company of that tool.
        </p>
      </div>
      <Switch
        label="Allow questions"
        checked={data?.enabled ?? false}
        disabled={!data || change.isPending}
        onCheckedChange={(enabled) => change.mutate(enabled)}
      />
      {change.error ? <InlineFeedback>{change.error.message}</InlineFeedback> : null}
      {problem ? (
        <p>{problem}</p>
      ) : data ? (
        <ul className="docker-tailscale-list">
          {data.programs.map(({ id, name, state, hint }) => (
            <li key={id}>
              <div>
                <strong>{name}</strong>
                {hint ? <small>{hint}</small> : null}
              </div>
              <span>{states[state]}</span>
            </li>
          ))}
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
