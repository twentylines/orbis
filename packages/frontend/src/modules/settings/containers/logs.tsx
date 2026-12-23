import { Suspense, lazy } from 'react';
import { useLogLines } from '@/components/logs-terminal/use-log-lines';

const LogsTerminal = lazy(() => import('@/components/logs-terminal/logs-terminal').then((module) => ({ default: module.LogsTerminal })));

export const LogsContainer = () => {
  const { terminal } = useLogLines('runtipi-logs');
  return (
    <Suspense>
      <LogsTerminal {...terminal} />
    </Suspense>
  );
};
