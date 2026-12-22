import type { SSE, Topic } from '@runtipi/common/schemas';
import { useEffect, useRef, useState } from 'react';
import { useWindowVisible } from '@/desktop/window-visibility';
import { openDashboardEventStream } from '../dashboard-event-stream';

type TelemetryPayload = {
  telemetry?: unknown;
  hostTelemetry?: unknown;
};

type Props<T> = {
  topic: T;
  onEvent: (event: Extract<SSE, { topic: T }>['data']) => void;
  onError?: (error: Event) => void;
  onOpen?: () => void;
  onPreferencesChanged?: () => void;
  onClientStatusChanged?: () => void;
  onTasksChanged?: () => void;
  onTelemetry?: (data: TelemetryPayload) => void;
  params?: URLSearchParams;
};

export const useSSE = <T extends Topic>({
  topic,
  onEvent,
  onError,
  onOpen,
  onPreferencesChanged,
  onClientStatusChanged,
  onTasksChanged,
  onTelemetry,
  params,
}: Props<T>) => {
  const handlers = useRef({ onEvent, onError, onOpen, onPreferencesChanged, onClientStatusChanged, onTasksChanged, onTelemetry });
  const hasConnected = useRef(false);
  const [status, setStatus] = useState<'connecting' | 'connected' | 'reconnecting' | 'disconnected'>('connecting');
  const query = params?.toString() ?? '';
  useEffect(() => {
    handlers.current = { onEvent, onError, onOpen, onPreferencesChanged, onClientStatusChanged, onTasksChanged, onTelemetry };
  }, [onEvent, onError, onOpen, onPreferencesChanged, onClientStatusChanged, onTasksChanged, onTelemetry]);

  const visible = useWindowVisible();
  useEffect(() => {
    if (!visible) return;
    let disposed = false;
    let stream: (() => void) | undefined;
    let timer: number | undefined;
    let reconnectTimer: number | undefined;
    let retries = 0;
    const clearRetry = () => {
      window.clearTimeout(timer);
      timer = undefined;
    };
    const clearReconnectTimer = () => {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = undefined;
    };
    const scheduleReconnecting = () => {
      if (reconnectTimer !== undefined) return;
      reconnectTimer = window.setTimeout(() => {
        reconnectTimer = undefined;
        if (!disposed) setStatus('reconnecting');
      }, 4000);
    };
    const closeStream = () => {
      stream?.();
      stream = undefined;
    };
    const connect = () => {
      if (disposed || stream) return;
      clearRetry();
      const url = new URL(`/api/sse/${topic}`, window.location.origin);
      url.search = query;
      if (!hasConnected.current) setStatus('connecting');
      const stop = openDashboardEventStream(url, {
        event: (event) => {
          if (disposed || stream !== stop) return;
          if (topic === 'app' && (event.type === 'orbis-shutdown' || event.type === 'host-shutdown')) {
            window.dispatchEvent(new Event(event.type));
            return;
          }
          const callbacks: Record<string, (() => void) | undefined> = {
            'desktop-preferences': handlers.current.onPreferencesChanged,
            'client-status': handlers.current.onClientStatusChanged,
            'tasks-changed': handlers.current.onTasksChanged,
          };
          if (Object.hasOwn(callbacks, event.type)) {
            callbacks[event.type]?.();
          } else if (event.type === 'telemetry') {
            try {
              handlers.current.onTelemetry?.(JSON.parse(event.data));
            } catch (error) {
              console.error('Failed to handle SSE telemetry:', error);
            }
          } else if (event.type === 'message') {
            try {
              handlers.current.onEvent(JSON.parse(event.data));
            } catch (error) {
              console.error('Failed to handle SSE message:', error);
            }
          }
        },
        open: () => {
          if (disposed || stream !== stop) return;
          retries = 0;
          hasConnected.current = true;
          clearReconnectTimer();
          setStatus('connected');
          handlers.current.onOpen?.();
        },
        error: (error) => {
          if (disposed || stream !== stop) return;
          handlers.current.onError?.(error);
          closeStream();
          clearRetry();
          if (retries < 5) {
            retries += 1;
            scheduleReconnecting();
            timer = window.setTimeout(connect, 2 ** retries * 1000);
          } else {
            clearReconnectTimer();
            setStatus('disconnected');
          }
        },
      });
      stream = stop;
    };
    const reconnect = () => {
      if (!stream) {
        retries = 0;
        connect();
      }
    };
    connect();
    const suspend = () => {
      clearRetry();
      closeStream();
    };
    window.addEventListener('focus', reconnect);
    window.addEventListener('online', reconnect);
    window.addEventListener('pagehide', suspend);
    window.addEventListener('pageshow', reconnect);
    return () => {
      disposed = true;
      clearRetry();
      clearReconnectTimer();
      closeStream();
      window.removeEventListener('focus', reconnect);
      window.removeEventListener('online', reconnect);
      window.removeEventListener('pagehide', suspend);
      window.removeEventListener('pageshow', reconnect);
    };
  }, [topic, query, visible]);
  return status;
};
