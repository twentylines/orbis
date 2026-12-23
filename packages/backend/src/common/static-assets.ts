import { existsSync, readdirSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { RequestHandler } from 'express';

// Index the immutable build once. Only files paired with their original are eligible.
export function compressedAssets(root: string): RequestHandler {
  const paths = new Set<string>();
  for (const folder of ['assets', 'recovery']) {
    const directory = join(root, folder);
    if (!existsSync(directory)) continue;
    const names = new Set(readdirSync(directory));
    for (const name of names) {
      if (/^[\w.-]+-[\w-]{8}\.(js|css)$/.test(name) && names.has(`${name}.br`) && names.has(`${name}.gz`)) paths.add(`/${folder}/${name}`);
    }
  }
  const folders = ['api', ...readdirSync(root, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? entry.name : []))];
  const page = existsSync(join(root, 'index.html.br')) && existsSync(join(root, 'index.html.gz'));
  if (page) paths.add('/index.html');
  // Every address without a file of its own opens the same page.
  const isPage = (path: string) => page && !path.includes('.') && !folders.some((name) => path === `/${name}` || path.startsWith(`/${name}/`));
  return (request, response, next) => {
    const path = isPage(request.path) ? '/index.html' : request.path;
    if (!['GET', 'HEAD'].includes(request.method) || !paths.has(path)) return next();
    response.vary('Accept-Encoding');
    if (request.headers.range || !request.headers['accept-encoding']) return next();
    const encoding = request.acceptsEncodings('br', 'gzip', 'identity');
    if (encoding !== 'br' && encoding !== 'gzip') return next();
    response.type(extname(path));
    response.set('Content-Encoding', encoding);
    if (path === '/index.html') response.set('Cache-Control', 'no-cache');
    response.sendFile(
      path.slice(1) + (encoding === 'br' ? '.br' : '.gz'),
      path === '/index.html' ? { root } : { root, maxAge: '1y', immutable: true },
    );
  };
}
