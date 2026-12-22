import { prepareDashboardRequest } from './dashboard-session-transport';

const MAX_EVENT_LENGTH = 2 * 1024 * 1024;

export async function readDashboardEvents(body: ReadableStream<Uint8Array>, onEvent: (event: MessageEvent<string>) => void) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let line = '';
  let skipNewline = false;
  let data: string[] = [];
  let dataLength = 0;
  let type = '';
  let lastEventId = '';
  const completeLine = () => {
    if (!line) {
      if (data.length) onEvent(new MessageEvent(type || 'message', { data: data.join('\n'), lastEventId }));
      type = '';
      data = [];
      dataLength = 0;
      return;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + (line[colon + 1] === ' ' ? 2 : 1));
    if (field === 'event') type = value;
    if (field === 'id' && !value.includes('\0')) lastEventId = value;
    if (field !== 'data') return;
    dataLength += value.length + 1;
    if (dataLength > MAX_EVENT_LENGTH) throw new Error('Dashboard event exceeds its size limit.');
    data.push(value);
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      const chunk = decoder.decode(value, { stream: !done });
      let start = 0;
      for (let index = 0; index < chunk.length; index++) {
        const character = chunk[index];
        if (skipNewline) {
          skipNewline = false;
          if (character === '\n') {
            start = index + 1;
            continue;
          }
        }
        if (character !== '\n' && character !== '\r') continue;
        line += chunk.slice(start, index);
        if (line.length > MAX_EVENT_LENGTH) throw new Error('Dashboard event line exceeds its size limit.');
        completeLine();
        line = '';
        start = index + 1;
        skipNewline = character === '\r';
      }
      line += chunk.slice(start);
      if (line.length > MAX_EVENT_LENGTH) throw new Error('Dashboard event line exceeds its size limit.');
      if (done) return;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // The request may already have been aborted or disconnected.
    } finally {
      reader.releaseLock();
    }
  }
}

type StreamHandlers = {
  open: () => void;
  event: (event: MessageEvent<string>) => void;
  error: (event: Event) => void;
};

export function openDashboardEventStream(url: URL, handlers: StreamHandlers) {
  const controller = new AbortController();
  const request = prepareDashboardRequest(new Request(url, { signal: controller.signal, headers: { Accept: 'text/event-stream' } }));
  if (!request.headers.has('authorization')) {
    const source = new EventSource(url);
    source.onopen = handlers.open;
    source.onerror = handlers.error;
    source.onmessage = handlers.event;
    for (const type of ['desktop-preferences', 'client-status', 'tasks-changed', 'telemetry', 'orbis-shutdown', 'host-shutdown']) {
      source.addEventListener(type, handlers.event as EventListener);
    }
    return () => source.close();
  }

  void (async () => {
    try {
      const response = await fetch(request);
      const mime = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();
      if (response.status !== 200 || mime !== 'text/event-stream' || !response.body) {
        await response.body?.cancel();
        throw new Error('The dashboard event stream could not be opened.');
      }
      handlers.open();
      await readDashboardEvents(response.body, (event) => {
        if (!controller.signal.aborted) handlers.event(event);
      });
    } catch {
      // The consumer applies the same retry policy for transport errors and closed streams.
    }
    if (!controller.signal.aborted) handlers.error(new Event('error'));
  })();
  return () => controller.abort();
}
