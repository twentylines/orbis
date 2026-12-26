import { sha256Hex } from '@/common/values';
import { DeskRefusal, openStore, receiveSubmission, saveCatalogue } from '@/modules/themes/theme-desk';
import { attachmentLimit, gistPart, gistName, tooLarge, unpackSubmission } from '@/modules/themes/theme-submission';
import { execFile } from 'node:child_process';
import type { KeyObject } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const marker = '<!-- orbis-theme-review -->';
const plain = (text: string) =>
  text
    .replace(/[^\p{L}\p{N} .,!?()+-]/gu, ' ')
    .replace(/ +/g, ' ')
    .trim()
    .slice(0, 800);
const literal = (text: string) => `\`${plain(text)}\``;
const missing = 'Drop exactly one ZIP saved by Orbis into the Theme ZIP field.';
const heading = '### Theme ZIP';

export function attachment(body: string) {
  const match = /^### Theme ZIP\s+\[[^[\]\r\n]+\]\((https:\/\/github\.com\/user-attachments\/files\/\d+\/[\w.-]+\.zip)\)$/i.exec(body.trim());
  if (!match?.[1]) throw new DeskRefusal(missing);
  return match[1];
}

async function limited(response: Response, maximum: number) {
  if (!response.ok || !response.body) throw new DeskRefusal('GitHub could not supply the file.');
  if (Number(response.headers.get('content-length')) > maximum) throw new DeskRefusal(tooLarge);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > maximum) throw new DeskRefusal(tooLarge);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

type Author = { id: number; login: string };
const pinned =
  /^### Theme ZIP\s+https:\/\/gist\.github\.com\/([a-zA-Z0-9-]{1,39})\/([a-f0-9]{20,64})\/([a-f0-9]{40})\s+Parts: ([1-5])\s+SHA256: ([a-f0-9]{64})$/;

async function fromGist(match: RegExpExecArray, author?: Author) {
  const [, login, gist, revision, count, digest] = match;
  const wrong = new DeskRefusal('The gist must belong to the person who opened the issue.');
  if (!author || !Number.isSafeInteger(author.id) || author.login !== login) throw wrong;
  const options = { redirect: 'error', signal: AbortSignal.timeout(45000), headers: { 'User-Agent': 'Orbis-theme-store' } } as const;
  const response = await fetch(`https://api.github.com/gists/${gist}/${revision}`, options);
  const info = JSON.parse((await limited(response, 7 * 1024 * 1024)).toString());
  if (info.id !== gist || info.owner?.id !== author.id || info.owner.login !== login) throw wrong;
  const parts: Buffer[] = [];
  let total = 0;
  for (let index = 0; index < Number(count); index++) {
    const name = gistName(index);
    const file = info.files?.[name];
    const maximum = Math.ceil(Math.min(gistPart, attachmentLimit - total) / 3) * 4;
    if (file?.size > maximum) throw new DeskRefusal(tooLarge);
    let text = file?.content;
    if (file?.truncated !== false || typeof text !== 'string') {
      const raw = file?.raw_url;
      const prefix = `https://gist.githubusercontent.com/${login}/${gist}/raw/`;
      if (
        typeof raw !== 'string' ||
        !raw.startsWith(prefix) ||
        !/^[a-f0-9]{40}$/.test(raw.slice(prefix.length, prefix.length + 40)) ||
        raw.slice(prefix.length + 40) !== `/${name}`
      )
        throw new DeskRefusal('The gist part is missing or has an invalid address.');
      text = (await limited(await fetch(raw, options), maximum)).toString();
    }
    if (text.length > maximum) throw new DeskRefusal(tooLarge);
    const part = Buffer.from(text, 'base64');
    total += part.length;
    if (total > attachmentLimit) throw new DeskRefusal(tooLarge);
    if (!part.length || part.toString('base64') !== text || (index + 1 < Number(count) && part.length !== gistPart))
      throw new DeskRefusal('The gist contains an invalid ZIP part.');
    parts.push(part);
  }
  const zip = Buffer.concat(parts);
  if (sha256Hex(zip) !== digest) throw new DeskRefusal('The gist does not match the ZIP digest.');
  return zip;
}

export async function download(body: string, author?: Author) {
  const match = pinned.exec(body.trim());
  if (match) return fromGist(match, author);
  let url = new URL(attachment(body));
  const signal = AbortSignal.timeout(45000);
  for (let i = 0; i < 4; i++) {
    const response = await fetch(url, { redirect: 'manual', signal });
    const redirect = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && redirect) {
      await response.body?.cancel();
      url = new URL(redirect, url);
      if (
        url.protocol !== 'https:' ||
        url.port ||
        url.username ||
        url.password ||
        !/^(?:[a-z0-9-]+\.githubusercontent\.com|github-production-user-asset-\w+\.s3(?:\.[a-z0-9-]+)?\.amazonaws\.com)$/.test(url.hostname)
      )
        break;
      continue;
    }
    if (!response.ok || !response.body) break;
    return limited(response, attachmentLimit);
  }
  throw new DeskRefusal('GitHub could not supply the attachment. Upload the ZIP again.');
}

export async function inspect(directory: string, zip: Buffer, target: string, key?: KeyObject) {
  const { read, bytes } = unpackSubmission(zip);
  const store = await openStore(directory);
  const statement = read.statement;
  const previous = store.catalogue.themes.some((theme) => theme.id === statement.id);
  const staged = { ...store, directory: target };
  await receiveSubmission(staged, read, bytes);
  const entry = staged.catalogue.themes.find((theme) => theme.id === statement.id);
  if (!entry) throw new DeskRefusal('This theme is missing.');
  const { publisher, website, source, pictures = [] } = entry;
  const addresses = [publisher?.url, website, source].filter((item): item is string => !!item);
  const facts =
    statement.action === 'publish'
      ? [
          previous ? 'Update' : 'New theme',
          literal(statement.version),
          `${statement.bytes} bytes`,
          `Web addresses in the listing: ${addresses.map((value) => literal(new URL(value).hostname)).join(', ') || 'none'}`,
          `${pictures.length} screenshots for local review`,
        ]
      : ['Withdraw', literal(statement.versions.join(', ')), literal(statement.reason)];
  if (key) await saveCatalogue(staged, key);
  return [literal(entry.name), literal(entry.id), ...facts, `ZIP SHA256: ${sha256Hex(zip)}`].join(' · ');
}

type Issue = { user?: Author; number: number; body: string | null; state: string; labels: { name: string }[]; pull_request?: unknown };
type Report = { ready: boolean; message: string };
export async function checkIssue(directory: string, issue: Issue): Promise<Report> {
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'theme-check-'));
  try {
    const facts = await inspect(directory, await download(issue.body ?? '', issue.user), temporary);
    return { ready: true, message: `Ready for review. ${facts}` };
  } catch (error) {
    return {
      ready: false,
      message: error instanceof DeskRefusal ? literal(error.message) : 'The check could not finish. Try again or ask the store owner.',
    };
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}

type Comment = { id: number; body: string; user: { login: string } };
const review = (comments: Comment[]) => comments.find((item) => item.user.login === 'github-actions[bot]' && item.body.startsWith(marker));
const github = async (endpoint: string, method = 'GET', data?: object) => {
  const token = process.env.GH_TOKEN;
  const response = await fetch(`https://api.github.com/repos/${endpoint}`, {
    method,
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), 'Content-Type': 'application/json', 'User-Agent': 'Orbis-theme-store' },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  if (!response.ok) throw new DeskRefusal(`GitHub request failed (${response.status}).`);
  return response.status === 204 ? null : response.json();
};

async function commentFor(endpoint: string) {
  for (let page = 1; ; page++) {
    const comments = (await github(`${endpoint}/comments?per_page=100&page=${page}`)) as Comment[];
    const comment = review(comments);
    if (comment || comments.length < 100) return comment;
  }
}

export async function reportIssue(repo: string, event: Issue, result: Report) {
  const endpoint = `${repo}/issues/${event.number}`;
  const current = (await github(endpoint)) as Issue;
  if (current.state !== 'open' || current.body !== event.body) return;
  const prior = await commentFor(endpoint);
  if (!prior && !event.body?.startsWith(heading)) return;
  const label = result.ready ? 'ready' : 'needs-changes';
  for (const { name } of current.labels)
    if (['accepted', 'ready', 'needs-changes'].includes(name) && name !== label) await github(`${endpoint}/labels/${name}`, 'DELETE');
  const body = `${marker}\n${result.message}`;
  if (prior) await github(`${repo}/issues/comments/${prior.id}`, 'PATCH', { body });
  else await github(`${endpoint}/comments`, 'POST', { body });
  await github(`${endpoint}/labels`, 'POST', { labels: [label] });
}

export async function eventStep(command: string, directory: string, eventPath: string, resultPath: string) {
  const { issue } = JSON.parse(await fs.readFile(eventPath, 'utf8')) as { issue: Issue };
  if (command === 'check-issue') await fs.writeFile(resultPath, JSON.stringify(await checkIssue(directory, issue)));
  else {
    const repo = process.env.GITHUB_REPOSITORY;
    if (!repo) throw new DeskRefusal('The GitHub repository is missing.');
    await reportIssue(repo, issue, JSON.parse(await fs.readFile(resultPath, 'utf8')));
  }
}

const git = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd })).stdout.trim();

export async function localIssue(directory: string, number: string, digest: string | undefined, readKey: () => Promise<KeyObject>) {
  if (!/^[1-9]\d*$/.test(number)) throw new DeskRefusal('Give the issue number.');
  const remote = await git(directory, 'remote', 'get-url', 'origin');
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w-]+\/[\w.-]+?)(?:\.git)?$/.exec(remote)?.[1];
  if (!repo) throw new DeskRefusal('Use a checkout of the GitHub store with origin set.');
  const endpoint = `${repo}/issues/${number}`;
  const issue = (await github(endpoint)) as Issue;
  if (issue.pull_request || issue.state !== 'open' || !issue.labels.some((label) => label.name === 'ready'))
    throw new DeskRefusal('This issue is not ready.');
  const zip = await download(issue.body ?? '', issue.user);
  const hash = sha256Hex(zip);
  const comment = await commentFor(endpoint);
  if (!comment?.body.endsWith(`ZIP SHA256: ${hash}`) || (digest !== undefined && digest !== hash))
    throw new DeskRefusal('The ZIP changed. Check the issue again.');
  if (digest === undefined) {
    const review = await fs.mkdtemp(path.join(os.tmpdir(), 'theme-review-'));
    const facts = await inspect(directory, zip, review);
    return `${facts}\nReview the files in ${review}, then run accept-issue with the issue number and ZIP SHA256.`;
  }
  return commitIssue(directory, number, zip, await readKey());
}

export async function commitIssue(directory: string, number: string, zip: Buffer, key: KeyObject) {
  if (await git(directory, 'status', '--porcelain')) throw new DeskRefusal('Start with a clean store checkout.');
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'theme-accept-'));
  try {
    await git(directory, 'clone', '--quiet', '--no-hardlinks', '--', directory, temporary);
    const facts = await inspect(temporary, zip, temporary, key);
    await git(temporary, 'add', '--all');
    await git(
      temporary,
      '-c',
      `user.name=${await git(directory, 'config', 'user.name')}`,
      '-c',
      `user.email=${await git(directory, 'config', 'user.email')}`,
      'commit',
      '-m',
      `Accept theme submission (closes #${number})`,
      '-m',
      sha256Hex(zip),
    );
    await git(directory, 'fetch', '--no-tags', temporary, 'HEAD');
    await git(directory, 'merge', '--ff-only', await git(temporary, 'rev-parse', 'HEAD'));
    return `${facts}\nCommitted locally. Push the store branch to publish and close the issue.`;
  } finally {
    await fs.rm(temporary, { recursive: true, force: true });
  }
}
