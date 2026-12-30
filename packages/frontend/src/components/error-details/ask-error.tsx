import { useQuery } from '@tanstack/react-query';
import { appContextOptions } from '@/api-client/@tanstack/react-query.gen';
import { OrbisLogo } from '@/components/orbis-logo/orbis-logo';
import { assistantEvent } from '@/modules/assistant/assistant-access';

/** What failed, so that the AI knows where to look. */
export type ErrorContext = {
  /** What was tried, like "Install AdGuard". */
  action: string;
  app?: string;
  taskId?: string;
  page?: string;
};

/** With `send` the question goes out at once: pressing the button is the consent. */
export type AskErrorDetail = { question: string; send: true; context: ErrorContext };

/** Messages stand outside the signed-in workspace, so its context is only read from what is already loaded. */
export function useAssistantReady() {
  const { data } = useQuery({ ...appContextOptions(), enabled: false });
  return data?.assistantReady === true && data.user.operator === true;
}

type Props = { error: string; log?: string; context: ErrorContext; onAsk?: () => void; className?: string };

/** Stands beside the other buttons of what failed, drawn like them. */
export function AskError({ error, log, context, onAsk, className }: Props) {
  if (!useAssistantReady()) return null;
  return (
    <button
      part="button"
      type="button"
      className={className}
      onClick={async () => {
        const { errorQuestion } = await import('./error-question');
        const detail: AskErrorDetail = { question: errorQuestion(error, context.action, log), send: true, context };
        window.dispatchEvent(new CustomEvent(assistantEvent, { detail }));
        onAsk?.();
      }}
    >
      <span part="button.label" className="ask-error-label">
        <OrbisLogo size={16} plain />
        Ask Orbis
      </span>
    </button>
  );
}
