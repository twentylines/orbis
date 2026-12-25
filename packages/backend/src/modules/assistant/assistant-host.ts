import http from 'node:http';
import path from 'node:path';
import { isRecord } from '@/common/values';

const maximumLine = 256 * 1024;

type HostProgram = { id: string; program: string; account?: string; state: string; reason?: string };
export type HostEvent = { text?: string; paragraph?: true; done?: true; failed?: string; said?: string };
export type HostQuestion = { program: string; key: string; rules: string; question: string };

export class HostProblem extends Error {}

function open(endpoint: string, body: unknown, signal: AbortSignal) {
  const socketPath = process.env.ORBIS_HOST_SOCKET;
  if (!socketPath || !path.isAbsolute(socketPath)) throw new HostProblem('The Orbis host service is not connected.');
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise<http.IncomingMessage>((resolve, reject) => {
    const request = http.request(
      {
        socketPath,
        path: endpoint,
        method: payload === undefined ? 'GET' : 'POST',
        signal,
        headers: payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
      },
      resolve,
    );
    request.on('error', (error: NodeJS.ErrnoException) =>
      reject(['ENOENT', 'ECONNREFUSED'].includes(error.code ?? '') ? new HostProblem('The Orbis host service is not running.') : error),
    );
    request.end(payload);
  });
}

async function whole(response: http.IncomingMessage) {
  let text = '';
  for await (const chunk of response.setEncoding('utf8')) {
    text += chunk;
    if (text.length > maximumLine) throw new HostProblem('The Orbis host service sent more than Orbis accepts.');
  }
  const answer: unknown = JSON.parse(text);
  if (response.statusCode === 200) return answer;
  if (response.statusCode === 404) throw new HostProblem('Update the Orbis host service to use the assistant.');
  throw new HostProblem(isRecord(answer) && typeof answer.error === 'string' ? answer.error : 'The Orbis host service refused this.');
}

export async function readHostPrograms(): Promise<HostProgram[]> {
  const answer = await whole(await open('/v1/assistant', undefined, AbortSignal.timeout(45_000)));
  return isRecord(answer) && Array.isArray(answer.programs) ? (answer.programs as HostProgram[]) : [];
}

/** The program lives as long as this connection, so whoever stops reading also stops the program. */
export async function* askHost(question: HostQuestion, signal: AbortSignal): AsyncGenerator<HostEvent> {
  const response = await open('/v1/assistant/answer', question, signal);
  if (response.statusCode !== 200) {
    await whole(response);
    return;
  }
  let rest = '';
  for await (const chunk of response.setEncoding('utf8')) {
    const lines = (rest + chunk).split('\n');
    rest = lines.pop() ?? '';
    if (rest.length > maximumLine) throw new HostProblem('The Orbis host service sent more than Orbis accepts.');
    for (const line of lines) if (line) yield JSON.parse(line) as HostEvent;
  }
}
