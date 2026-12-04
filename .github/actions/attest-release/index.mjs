import { readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

const signerCommit = '1e69f48acb82d1966a394da916b4c1698aa569d6';

function inside(parent, child) {
  const name = relative(parent, child);
  return name !== '' && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name);
}

async function attest() {
  const workspace = realpathSync(process.env.GITHUB_WORKSPACE);
  const release = realpathSync(process.env.RELEASE_DIR);
  const temporary = realpathSync(process.env.TMPDIR);
  const signer = realpathSync(join(release, 'attest-tool'));
  const entry = realpathSync(join(signer, 'dist', 'index.js'));
  if (!inside(workspace, release) || !inside(release, temporary) || !statSync(temporary).isDirectory()
      || !inside(release, signer) || !inside(signer, entry)
      || readFileSync(join(signer, '.git', 'HEAD'), 'utf8').trim() !== signerCommit) {
    throw new Error('Attestation inputs are outside the pinned release workspace.');
  }
  process.env.RUNNER_TEMP = temporary;
  await import(pathToFileURL(entry).href);
}

attest().catch(() => {
  console.error('Core release attestation failed.');
  process.exitCode = 1;
});
