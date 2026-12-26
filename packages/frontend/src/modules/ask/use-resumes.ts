import { useQuery } from '@tanstack/react-query';
import { useAppContext } from '@/context/app-context';
import { assistantRunning } from '../assistant/assistant-access';
import { keptConversation } from './ask-kept';

const none: readonly string[] = [];

/** The conversations that go on or wait after a reload, in another tab or on another device. The page itself continues the first one. */
export function useResumes() {
  const { user, assistantReady } = useAppContext();
  const ai = assistantReady === true && user.operator === true;
  const { data, isPending, dataUpdatedAt } = useQuery({ ...assistantRunning, enabled: ai });
  const all = (ai && data?.conversations) || none;
  return { all, checked: dataUpdatedAt, first: ai && !isPending ? (all[0] ?? keptConversation('unseen', user.id)) : undefined };
}
