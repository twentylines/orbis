import type { AssistantAction, AssistantConversation, AssistantRequest } from '@runtipi/common/schemas/assistant';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { requestJson } from '@/lib/dashboard-json';
import { useRefusal } from '@/lib/use-refusal';
import { assistantKey } from '../assistant/assistant-access';
import type { RequestAnswer } from './ask-agent';

/** The right of this page to apply a review. Another tab or device has to get its own. */
const claims = new Map<string, string>();

/** What a person says to the changes and questions of one conversation. */
export function useDecisions(id: string | null, { show, refetch }: { show: (next: AssistantConversation) => void; refetch: () => unknown }) {
  const client = useQueryClient();
  const refused = useRefusal();
  const [deciding, setDeciding] = useState<ReadonlySet<string>>(new Set());
  const setBusy = (item: string, isBusy: boolean) =>
    setDeciding((now) => {
      const next = new Set(now);
      if (isBusy) next.add(item);
      else next.delete(item);
      return next;
    });
  const decide = useMutation({
    meta: { invalidates: false },
    mutationFn: ({ action, confirm, always }: { action: AssistantAction; confirm: boolean; always?: boolean }) =>
      requestJson(`/api/assistant/conversations/${id}/actions/${action.id}${action.reviewing ? '/reviewed' : ''}`, {
        body: action.reviewing ? { confirm, claim: claims.get(action.id) } : { confirm, ...(always ? { always } : {}) },
        timeout: 150_000,
        refused,
      }) as Promise<AssistantConversation>,
    onMutate: ({ action }) => setBusy(action.id, true),
    onSuccess: (next, { confirm }) => {
      show(next);
      if (confirm) void client.invalidateQueries({ predicate: ({ queryKey }) => queryKey[0] !== assistantKey[0] });
    },
    onError: () => void refetch(),
    onSettled: (_data, _error, { action }) => setBusy(action.id, false),
  });
  const claim = async ({ id: action }: AssistantAction) => {
    try {
      const given = (await requestJson(`/api/assistant/conversations/${id}/actions/${action}/claim`, {
        body: { claim: claims.get(action) },
        timeout: 20_000,
        refused,
      })) as { claim: string };
      claims.set(action, given.claim);
    } catch (error) {
      void refetch();
      throw error;
    }
  };
  /** Outside of the query cache, so that a private value is gone as soon as it was sent. */
  const answer = async (request: AssistantRequest, given: RequestAnswer) => {
    setBusy(request.id, true);
    try {
      show(
        (await requestJson(`/api/assistant/conversations/${id}/requests/${request.id}`, {
          body: given,
          timeout: 30_000,
          refused,
        })) as AssistantConversation,
      );
    } finally {
      setBusy(request.id, false);
    }
  };
  return { deciding, setBusy, decide, claim, answer };
}
