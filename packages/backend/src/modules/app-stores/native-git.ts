import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const SHA_RE = /^[a-f0-9]{40}$/i;
const SAFE_REF_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;

const GIT_ENV = {
  ...process.env,
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  LC_ALL: 'C',
};

function assertHttpGitUrl(rawUrl: string): string {
  if (!rawUrl || rawUrl.startsWith('-') || rawUrl.length > 2048) {
    throw new Error('App store URL must use HTTP or HTTPS.');
  }
  const url = new URL(rawUrl);
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('App store URL must use HTTP or HTTPS.');
  }
  return url.href;
}

function assertSafeRef(ref: string): string {
  if (!SAFE_REF_RE.test(ref) || ref.includes('..') || ref.startsWith('-') || ref.endsWith('/') || ref.endsWith('.lock')) {
    throw new Error(`Invalid Git reference: ${ref}`);
  }
  return ref;
}

async function readPackedRef(gitDir: string, refName: string): Promise<string | undefined> {
  try {
    const packed = await fs.promises.readFile(path.join(gitDir, 'packed-refs'), 'utf8');
    for (const line of packed.split('\n')) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const [oid, name] = line.trim().split(/\s+/);
      if (name === refName && oid && SHA_RE.test(oid)) return oid.toLowerCase();
    }
  } catch {
    // packed-refs is optional.
  }
  return undefined;
}

async function resolveGitRefPath(gitDir: string, refName: string): Promise<string | undefined> {
  const safePath = path.resolve(gitDir, refName);
  if (!safePath.startsWith(`${path.resolve(gitDir)}${path.sep}`)) return undefined;
  try {
    const value = (await fs.promises.readFile(safePath, 'utf8')).trim();
    if (SHA_RE.test(value)) return value.toLowerCase();
  } catch {
    // Fall through to packed-refs.
  }
  return readPackedRef(gitDir, refName);
}

export async function resolveGitHead(repoDir: string): Promise<string | undefined> {
  const gitDir = path.join(repoDir, '.git');
  try {
    const head = (await fs.promises.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
    if (SHA_RE.test(head)) return head.toLowerCase();
    if (head.startsWith('ref: ')) {
      return await resolveGitRefPath(gitDir, head.slice(5).trim());
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export async function currentGitBranch(repoDir: string): Promise<string | undefined> {
  try {
    const head = (await fs.promises.readFile(path.join(repoDir, '.git', 'HEAD'), 'utf8')).trim();
    const prefix = 'ref: refs/heads/';
    return head.startsWith(prefix) ? head.slice(prefix.length).trim() || undefined : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveGitRef(repoDir: string, ref: string): Promise<string> {
  if (ref === 'HEAD') {
    const head = await resolveGitHead(repoDir);
    if (!head) throw new Error('Could not resolve HEAD.');
    return head;
  }
  const gitDir = path.join(repoDir, '.git');
  const candidates = ref.startsWith('refs/') ? [ref] : [`refs/remotes/${ref}`, `refs/heads/${ref}`, `refs/tags/${ref}`];
  for (const candidate of candidates) {
    const resolved = await resolveGitRefPath(gitDir, candidate);
    if (resolved) return resolved;
  }
  throw new Error(`Could not resolve Git reference: ${ref}`);
}

const stopping = new AbortController();

/** Downloads can run again at the next start, so they never hold up a shutdown. */
export function stopGit() {
  stopping.abort();
}

async function removeStaleLocks(repoDir: string, branch: string) {
  const files = ['shallow.lock', 'index.lock', 'HEAD.lock', 'config.lock', 'packed-refs.lock', `refs/remotes/origin/${branch}.lock`];
  for (const file of files) await fs.promises.rm(path.join(repoDir, '.git', file), { force: true });
}

async function runGit(args: string[], options: { idleTimeoutMs?: number; operationTimeoutMs?: number; stoppable?: boolean } = {}) {
  const idleSeconds = Math.max(1, Math.ceil((options.idleTimeoutMs ?? 30_000) / 1000));
  const operationTimeoutMs = options.operationTimeoutMs ?? 600_000;
  const hardenedArgs = [
    '-c',
    'protocol.file.allow=never',
    '-c',
    'protocol.ssh.allow=never',
    '-c',
    'protocol.ext.allow=never',
    '-c',
    'protocol.http.allow=always',
    '-c',
    'protocol.https.allow=always',
    '-c',
    'core.hooksPath=/dev/null',
    '-c',
    'core.symlinks=true',
    // Keep threshold-based maintenance inside the same bounded Git operation.
    '-c',
    'gc.autoDetach=false',
    '-c',
    'maintenance.autoDetach=false',
    '-c',
    'http.lowSpeedLimit=1',
    '-c',
    `http.lowSpeedTime=${idleSeconds}`,
    '-c',
    'http.followRedirects=true',
    ...args,
  ];
  const { execFile } = await import('node:child_process');
  await promisify(execFile)('git', hardenedArgs, {
    env: GIT_ENV,
    signal: AbortSignal.any([AbortSignal.timeout(operationTimeoutMs), ...(options.stoppable ? [stopping.signal] : [])]),
    maxBuffer: 4 * 1024 * 1024,
  });
}

export const nativeGit = {
  resolveHead: resolveGitHead,
  currentBranch: currentGitBranch,
  resolveRef: resolveGitRef,

  async clone(options: { dir: string; url: string; ref?: string; idleTimeoutMs?: number; operationTimeoutMs?: number }) {
    const url = assertHttpGitUrl(options.url);
    const args = ['clone', '--depth=1', '--single-branch', '--no-tags'];
    if (options.ref) args.push('--branch', assertSafeRef(options.ref));
    args.push('--', url, options.dir);
    await runGit(args, { ...options, stoppable: true });
  },

  async fetch(options: { dir: string; url: string; ref: string; idleTimeoutMs?: number; operationTimeoutMs?: number }) {
    const url = assertHttpGitUrl(options.url);
    const branch = assertSafeRef(options.ref);
    // One repository has one writer, so a lock can only be left from a power cut.
    await removeStaleLocks(options.dir, branch);
    await runGit(['-C', options.dir, 'fetch', '--depth=1', '--no-tags', '--force', '--', url, `refs/heads/${branch}:refs/remotes/origin/${branch}`], {
      ...options,
      stoppable: true,
    });
  },

  async resetBranch(options: { dir: string; branch: string; sha: string }) {
    const branch = assertSafeRef(options.branch);
    if (!SHA_RE.test(options.sha)) throw new Error('Invalid Git commit SHA.');
    await runGit(['-C', options.dir, 'checkout', '--force', '-B', branch, options.sha], { operationTimeoutMs: 60_000 });
  },
};
