import type { NestExpressApplication } from '@nestjs/platform-express';
import type { IncomingMessage } from 'node:http';

const holdsTheme = ({ method, url = '', headers }: IncomingMessage) =>
  method === 'POST' &&
  /^\/api\/(?:mcp|assistant\/tools|themes\/(?:check|drafts))\/?(?:\?|$)/.test(url) &&
  /^application\/json\b/i.test(headers['content-type'] ?? '');

/** An AI sends a whole theme as text, which is more than any other request may hold. */
export function readJson(app: NestExpressApplication) {
  app.useBodyParser('json', { limit: '2mb', type: holdsTheme });
  app.useBodyParser('json');
}
