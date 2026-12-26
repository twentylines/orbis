import { openAssistant } from '../assistant/assistant-access';
import { AskCall } from './ask-call';
import { useWatched } from './ask-watch';

export function AskNotice({ ids, checked }: { ids: readonly string[]; checked: number }) {
  const { watchers, asking } = useWatched(ids, checked);
  return (
    <>
      {watchers}
      <AskCall asking={asking} onOpen={(conversation) => openAssistant('', { conversation })} />
    </>
  );
}
