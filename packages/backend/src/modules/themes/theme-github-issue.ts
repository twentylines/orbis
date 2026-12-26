import { isRecord, SHA256 } from '@/common/values';
import type { ThemeIssue } from '@runtipi/common/schemas/theme/publishing';
import { type } from 'arktype';
import { type Github, GithubProblem, loginPattern, storeRepository } from './theme-github';
import { gistBody, gistName, gistPart } from './theme-submission';

const issues = `repos/${storeRepository}/issues`;
const gistId = /^[a-f0-9]{20,64}$/;
const sha = /^[a-f0-9]{40}$/;
export const remoteSchema = type({
  account: 'number.integer > 0',
  login: loginPattern,
  gist: gistId,
  revision: sha,
  digest: SHA256,
  parts: '1 <= number.integer <= 5',
  'issue?': 'number.integer > 0',
  phase: "'uploaded' | 'sending' | 'sent'",
  status: "'waiting' | 'ready' | 'needs-changes' | 'closed'",
});
export type Remote = typeof remoteSchema.infer;
export const issueOf = (remote: Remote): ThemeIssue => ({
  url: `https://github.com/${storeRepository}/issues/${remote.issue}`,
  status: remote.status,
});

const bodyOf = (remote: Remote) => gistBody(remote.login, remote.gist, remote.revision, remote.digest, remote.parts);

export async function upload(github: Github, zip: Buffer, digest: string, previous?: Remote): Promise<Remote> {
  let gist = previous?.gist;
  let revision = '';
  for (let at = 0; at < zip.length; at += gistPart) {
    const files = { [gistName(at / gistPart)]: { content: zip.toString('base64', at, at + gistPart) } };
    const result = gist
      ? await github.api(`gists/${gist}`, 'PATCH', { files })
      : await github.api('gists', 'POST', { public: false, description: 'Orbis theme submission', files });
    if (
      !isRecord(result) ||
      typeof result.id !== 'string' ||
      !gistId.test(result.id) ||
      (gist && result.id !== gist) ||
      !isRecord(result.owner) ||
      result.owner.id !== github.id ||
      !Array.isArray(result.history) ||
      !sha.test(result.history[0]?.version)
    )
      throw new GithubProblem('GitHub did not confirm the gist.');
    gist = result.id;
    revision = result.history[0].version;
  }
  if (!gist) throw new GithubProblem();
  return {
    account: github.id,
    login: github.login,
    gist,
    revision,
    digest,
    parts: Math.ceil(zip.length / gistPart),
    issue: previous?.issue,
    phase: 'uploaded',
    status: 'waiting',
  };
}

function ownIssue(item: unknown, remote: Remote) {
  return isRecord(item) &&
    !item.pull_request &&
    isRecord(item.user) &&
    item.user.id === remote.account &&
    typeof item.number === 'number' &&
    Number.isSafeInteger(item.number) &&
    item.number > 0 &&
    (!remote.issue || item.number === remote.issue)
    ? item
    : null;
}

function update(remote: Remote, item: Record<string, unknown>) {
  remote.issue = Number(item.number);
  remote.phase = 'sent';
  const labels = Array.isArray(item.labels) ? item.labels.map((label) => label.name) : [];
  remote.status =
    item.state === 'closed' ? 'closed' : labels.includes('needs-changes') ? 'needs-changes' : labels.includes('ready') ? 'ready' : 'waiting';
}

export async function refreshIssue(github: Github, remote: Remote) {
  if (remote.issue) {
    const current = ownIssue(await github.api(`${issues}/${remote.issue}`), remote);
    if (!current) throw new GithubProblem('This issue no longer belongs to the connected account.');
    if (remote.phase === 'sent' || current.body === bodyOf(remote)) update(remote, current);
    return;
  }
  if (remote.phase !== 'sending') return;
  for (let page = 1; ; page++) {
    const result = await github.api(`${issues}?creator=${github.login}&state=all&per_page=100&page=${page}`);
    if (!Array.isArray(result)) throw new GithubProblem();
    const found = result.find((item) => ownIssue(item, remote) && item.body === bodyOf(remote));
    if (found) return update(remote, found);
    if (result.length < 100) throw new GithubProblem('GitHub has not confirmed the issue. Check again before submitting another ZIP.');
  }
}

export async function submitIssue(github: Github, remote: Remote, title: string, save: () => Promise<void>) {
  const body = bodyOf(remote);
  remote.phase = 'sending';
  await save();
  try {
    const result = remote.issue
      ? await github.api(`${issues}/${remote.issue}`, 'PATCH', { title, body })
      : await github.api(issues, 'POST', { title, body });
    const item = ownIssue(result, remote);
    if (!item || item.body !== body) throw new GithubProblem();
    update(remote, item);
    remote.status = 'waiting';
  } catch (error) {
    if (error instanceof GithubProblem && [400, 401, 403, 404, 410, 422, 429].includes(error.code)) {
      remote.phase = 'uploaded';
      await save();
    }
    throw error;
  }
  await save();
}
