import type { Request, Response } from 'express';

/** Starts accepted work once, when its answer was sent or the client is gone. */
export function startAfterResponse(request: Request, response: Response, work: () => void) {
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    work();
  };
  response.once('finish', start);
  response.once('close', start);
  if (request.aborted || response.destroyed) start();
}
