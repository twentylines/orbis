import { authorizeDashboardUpload } from './dashboard-session-transport';

export class UploadError extends Error {
  constructor(public readonly reason: 'aborted' | 'timeout' | 'network') {
    super(reason);
  }
}

type Upload = {
  method: 'PUT' | 'POST';
  url: string;
  body: File | FormData;
  signal: AbortSignal;
  onProgress: (event: ProgressEvent) => void;
  timeout?: number;
  responseLimit?: number;
};

/** fetch cannot report upload progress. */
export function sendUpload({ method, url, body, signal, onProgress, timeout = 0, responseLimit = Number.POSITIVE_INFINITY }: Upload) {
  return new Promise<{ status: number; text: string }>((resolve, reject) => {
    if (signal.aborted) return reject(new UploadError('aborted'));
    const request = new XMLHttpRequest();
    const abort = () => request.abort();
    const fail = (reason: UploadError['reason']) => () => reject(new UploadError(reason));
    request.open(method, url);
    authorizeDashboardUpload(request, method, url);
    request.timeout = timeout;
    request.withCredentials = true;
    if (body instanceof File) request.setRequestHeader('Content-Type', 'application/octet-stream');
    request.upload.onprogress = onProgress;
    request.onprogress = () => {
      if (request.responseText.length > responseLimit) request.abort();
    };
    request.onerror = fail('network');
    request.ontimeout = fail('timeout');
    request.onabort = fail('aborted');
    request.onload = () => resolve({ status: request.status, text: request.responseText });
    request.onloadend = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    request.send(body);
  });
}
