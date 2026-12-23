import type { SSE } from '@runtipi/common/schemas';
import { useRef, useState } from 'react';
import { useSSE } from '@/lib/hooks/use-sse';

type LogTopic = 'app-logs' | 'runtipi-logs';

export function useLogLines(topic: LogTopic, params: Record<string, string> = {}) {
  const nextId = useRef(0);
  const [logs, setLogs] = useState<{ id: number; text: string }[]>([]);
  const maxLines = useRef(300);

  const status = useSSE({
    topic,
    params: new URLSearchParams({ ...params, maxLines: maxLines.current.toString() }),
    onOpen: () => setLogs([]),
    onEvent: ({ lines }: Extract<SSE, { topic: LogTopic }>['data']) => {
      if (lines) setLogs((previous) => [...previous, ...lines.map((line) => ({ id: nextId.current++, text: line.trim() }))].slice(-maxLines.current));
    },
  });

  const onMaxLinesChange = (lines: number) => {
    maxLines.current = Math.min(1000, Math.max(1, Number.isFinite(lines) ? Math.floor(lines) : 300));
    setLogs((current) => current.slice(-maxLines.current));
  };

  return { status, terminal: { logs, maxLines: maxLines.current, onMaxLinesChange } };
}
