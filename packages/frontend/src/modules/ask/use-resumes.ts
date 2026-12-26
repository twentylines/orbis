import { useQuery } from '@tanstack/react-query';
import { useAppContext } from '@/context/app-context';
import { assistantRunning } from '../assistant/assistant-access';
import { keptConversation } from './ask-kept';

/** The conversation to go on with after a reload, in another tab or on another device. */
export function useResumes() {
  const { user, assistantReady } = useAppContext();
  const ai = assistantReady === true && user.operator === true;
  const { data, isPending } = useQuery({ ...assistantRunning, enabled: ai });
  return ai && !isPending ? (data?.conversation ?? keptConversation('unseen', user.id)) : undefined;
}
