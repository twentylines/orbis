import { SHA256, isRecord } from '@/common/values';
import { HostProblem } from './assistant-host';
import { programs } from './assistant-text';

const largest = 1024 * 1024;

async function read(url: string, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
  if (response.status === 404) return null;
  if (!response.ok || !response.body) throw new Error(`Answered ${response.status}`);
  let text = '';
  const decoder = new TextDecoder();
  for await (const chunk of response.body) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > largest) throw new Error('Answered too much');
  }
  return JSON.parse(text);
}

const child = (value: unknown, ...names: string[]) => names.reduce<unknown>((found, name) => (isRecord(found) ? found[name] : undefined), value);

/** The checksums that the makers publish for one version of their program on this kind of processor. */
const published: Record<string, (version: string, signal: AbortSignal) => Promise<unknown[]>> = {
  claude: async (version, signal) => {
    const manifest = await read(`https://downloads.claude.ai/claude-code-releases/${version}/manifest.json`, signal);
    return [`linux-${process.arch}`, `linux-${process.arch}-musl`].map((name) => child(manifest, 'platforms', name, 'checksum'));
  },
  codex: async (version, signal) => {
    const processor = process.arch === 'arm64' ? 'aarch64' : 'x86_64';
    const signed = await read(
      `https://github.com/openai/codex/releases/download/rust-v${version}/codex-${processor}-unknown-linux-musl.sigstore`,
      signal,
    );
    const record = child(signed, 'rekorBundle', 'Payload', 'body');
    if (typeof record !== 'string') return [];
    return [child(JSON.parse(Buffer.from(record, 'base64').toString()), 'spec', 'data', 'hash', 'value')];
  },
};

export type FoundProgram = { account: string; sha256: string; version: string | null; everyone: boolean };

/** Any file can carry the right name. Only what its maker published, or what the administrator installed for everyone, gets a conversation. */
export async function requireOrigin(program: string, { sha256, version, everyone }: FoundProgram, signal: AbortSignal) {
  if (everyone) return;
  const known = programs[program];
  const checksums = published[program];
  if (!known || !checksums) throw new HostProblem('Orbis does not know this AI tool.');
  const { name, company } = known;
  if (!version || !/^\d+\.\d+\.\d+[\w.-]{0,30}$/.test(version))
    throw new HostProblem(`Orbis cannot tell which version of ${name} this is, so it is not used. Install it the way ${company} describes.`);
  const sums = await checksums(version, signal).catch(() => {
    signal.throwIfAborted();
    throw new HostProblem(`Orbis could not check with ${company} whether this is the real ${name}. Check the internet connection, then try again.`);
  });
  if (!sums.some((sum) => typeof sum === 'string' && SHA256.test(sum) && sum === sha256))
    throw new HostProblem(`This is not the ${name} that ${company} publishes, so it is not used. Install it again the way ${company} describes.`);
}
