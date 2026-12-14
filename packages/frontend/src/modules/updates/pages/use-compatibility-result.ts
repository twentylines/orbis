import { useMutationState } from '@tanstack/react-query';
import { useReviewExpired } from '@/desktop/use-review-expired';

export const compatibilityReviewTime = 15 * 60_000;
export function useCompatibilityResult<T>(operation: 'update' | 'downgrade', userId: number, installed: string) {
  const results = useMutationState({
    filters: { mutationKey: ['orbis-compatibility', operation, userId, installed], exact: true },
    select: (mutation) => {
      const variables = mutation.state.variables;
      return {
        status: mutation.state.status,
        submittedAt: mutation.state.submittedAt,
        data: mutation.state.data as T | undefined,
        error: mutation.state.error,
        tag:
          typeof variables === 'string'
            ? variables
            : variables && typeof variables === 'object' && 'tag' in variables && typeof variables.tag === 'string'
              ? variables.tag
              : '',
        forced: Boolean(variables && typeof variables === 'object' && 'force' in variables && variables.force === true),
      };
    },
  });
  const latest = [...results].sort((a, b) => b.submittedAt - a.submittedAt)[0];
  const expired = useReviewExpired(latest ? latest.submittedAt + compatibilityReviewTime : undefined);
  return expired ? undefined : latest;
}
