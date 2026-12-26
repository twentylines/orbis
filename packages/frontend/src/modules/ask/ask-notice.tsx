import { openAssistant } from '../assistant/assistant-access';
import { useConversation } from '../assistant/use-conversation';
import { AskCall } from './ask-call';
import { useDecisions } from './use-decisions';
import { waitingIn } from './ask-waiting';

export function AskNotice({ id }: { id: string }) {
  const conversation = useConversation(id, false);
  const { deciding, decide, answer } = useDecisions(id, conversation);
  return (
    <AskCall
      waiting={waitingIn(conversation.data?.messages.at(-1))}
      problem={decide.error?.message}
      deciding={deciding}
      onDecide={(action, confirm, always) => decide.mutate({ action, confirm, always })}
      onAnswer={answer}
      onOpen={() => openAssistant('', { conversation: id })}
    />
  );
}
