import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { deferredModules } from './deferred-modules';
import { packageRuntimeDependencies, runtimeDependencies } from './package-runtime-dependencies';

const temporary: string[] = [];
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'orbis-runtime-test-'));
  temporary.push(root);
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0' }));
  const lockfile = join(root, 'bun.lock');
  writeFileSync(lockfile, 'owned frozen dependency fixture');
  return { root, workspace, lockfile, output: join(root, 'runtime', 'node_modules') };
};
const module = (directory: string, metadata: Record<string, unknown>, source = `module.exports = ${JSON.stringify(metadata.version)};`) => {
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'package.json'), JSON.stringify({ main: 'index.js', ...metadata }));
  writeFileSync(join(directory, 'index.js'), source);
};
afterEach(() => {
  for (const root of temporary.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('frozen runtime dependency packaging', () => {
  it('loads the Terminus health decorator with the production Swagger stub', async () => {
    const workspace = resolve(import.meta.dirname, '..');
    const { root } = fixture();
    const entry = join(root, 'health.cjs');
    const require = createRequire(join(workspace, 'package.json'));
    const decorator = require.resolve('@nestjs/terminus/dist/health-check/health-check.decorator.js');
    writeFileSync(entry, `require(${JSON.stringify(decorator)}).HealthCheck();`);
    const bundle = await Bun.build({
      entrypoints: [entry],
      target: 'node',
      format: 'cjs',
      external: ['@nestjs/common'],
      plugins: [
        {
          name: 'production-swagger',
          setup(build) {
            build.onResolve({ filter: /^@nestjs\/swagger$/ }, () => ({ path: join(workspace, 'src/common/production-swagger-stub.ts') }));
          },
        },
      ],
    });
    expect(bundle.success).toBe(true);
    const [artifact] = bundle.outputs;
    if (!artifact) throw new Error('Health probe did not bundle');
    const probe = spawnSync('node', ['--input-type=commonjs'], { cwd: workspace, input: await artifact.text(), encoding: 'utf8' });
    expect(probe.status, probe.stderr).toBe(0);
  });

  it('rejects a private build path inside a runtime asset and removes incomplete output', () => {
    const { root, workspace, output, lockfile } = fixture();
    const alpha = join(root, 'node_modules', 'alpha');
    module(alpha, { name: 'alpha', version: '1.0.0' });
    writeFileSync(join(alpha, 'binding.node'), Buffer.from(`native fixture ${join(homedir(), 'build-only-file')}`));
    expect(() => packageRuntimeDependencies(workspace, output, lockfile, ['alpha'])).toThrow('private build path');
    expect(existsSync(output)).toBe(false);
  });

  it('retains declared packages whose names also identify Node builtins', () => {
    const { root, workspace, output, lockfile } = fixture();
    module(
      join(root, 'node_modules', 'alpha'),
      { name: 'alpha', version: '1.0.0', dependencies: { string_decoder: '*' } },
      "module.exports = require('string_decoder/');",
    );
    module(join(root, 'node_modules', 'string_decoder'), { name: 'string_decoder', version: '1.3.0' });
    const result = packageRuntimeDependencies(workspace, output, lockfile, ['alpha']);
    expect(createRequire(join(root, 'runtime', 'probe.cjs'))('alpha')).toBe('1.3.0');
    expect(result.packages.some((entry) => entry.name === 'string_decoder')).toBe(true);
  });

  it('retains resolved transitive versions instead of flattening incompatible dependencies', () => {
    const { root, workspace, output, lockfile } = fixture();
    const alpha = join(root, 'node_modules', 'alpha');
    module(
      alpha,
      { name: 'alpha', version: '1.0.0', dependencies: { shared: '^2' }, devDependencies: { missingDev: '*' } },
      "module.exports = require('shared');",
    );
    module(join(alpha, 'node_modules', 'shared'), { name: 'shared', version: '2.0.0' });
    module(
      join(root, 'node_modules', 'beta'),
      { name: 'beta', version: '1.0.0', dependencies: { shared: '^1' } },
      "module.exports = require('shared');",
    );
    module(join(root, 'node_modules', 'shared'), { name: 'shared', version: '1.0.0' });
    const result = packageRuntimeDependencies(workspace, output, lockfile, ['alpha', 'beta']);
    const require = createRequire(join(root, 'runtime', 'probe.cjs'));
    expect(require('alpha')).toBe('2.0.0');
    expect(require('beta')).toBe('1.0.0');
    expect(result.packages).toHaveLength(4);
    expect(result.lockfileSha256).toBe(createHash('sha256').update(readFileSync(lockfile)).digest('hex'));
    expect(JSON.parse(readFileSync(join(output, '.orbis-runtime-dependencies.json'), 'utf8'))).toEqual(result);
  });

  it('excludes hidden development directories while preserving runtime assets and allowed hidden directories', () => {
    const { root, workspace, output, lockfile } = fixture();
    const alpha = join(root, 'node_modules', 'alpha');
    module(alpha, { name: 'alpha', version: '1.0.0' }, "module.exports = require('./lib/runtime.js');");
    for (const [file, content] of [
      ['.github/workflows/build.yml', 'excluded'],
      ['lib/.vscode/settings.json', 'excluded'],
      ['.custom-dev/config', 'excluded'],
      ['.well-known/data.json', 'runtime'],
      ['.bin/helper', 'runtime'],
      ['lib/runtime.js', "module.exports = require('fs').readFileSync(require('path').join(__dirname, '../prebuilds/binding.node'), 'utf8');"],
      ['prebuilds/binding.node', 'native runtime fixture'],
      ['.editorconfig', 'excluded'],
      ['LICENSE', 'retained license'],
    ] as const) {
      mkdirSync(resolve(alpha, file, '..'), { recursive: true });
      writeFileSync(join(alpha, file), content);
    }
    packageRuntimeDependencies(workspace, output, lockfile, ['alpha']);
    const packaged = join(output, 'alpha');
    for (const file of ['.github', 'lib/.vscode', '.custom-dev', '.editorconfig']) expect(existsSync(join(packaged, file))).toBe(false);
    for (const file of ['.well-known/data.json', '.bin/helper', 'prebuilds/binding.node', 'LICENSE'])
      expect(existsSync(join(packaged, file))).toBe(true);
    expect(createRequire(join(root, 'runtime', 'probe.cjs'))('alpha')).toBe('native runtime fixture');
  });

  it('links dependency cycles only within the packaged tree', () => {
    const { root, workspace, output, lockfile } = fixture();
    module(join(root, 'node_modules', 'alpha'), { name: 'alpha', version: '1.0.0', dependencies: { beta: '*' } });
    module(join(root, 'node_modules', 'beta'), { name: 'beta', version: '1.0.0', dependencies: { alpha: '*' } });
    packageRuntimeDependencies(workspace, output, lockfile, ['alpha']);
    const loop = join(output, 'alpha', 'node_modules', 'beta', 'node_modules', 'alpha');
    expect(lstatSync(loop).isSymbolicLink()).toBe(true);
    expect(realpathSync(loop)).toBe(realpathSync(join(output, 'alpha')));
  });

  it('skips absent optional dependencies and requires mandatory peers', () => {
    const { root, workspace, output, lockfile } = fixture();
    module(join(root, 'node_modules', 'alpha'), {
      name: 'alpha',
      version: '1.0.0',
      optionalDependencies: { optional: '*' },
      peerDependencies: { peer: '*', 'optional-peer': '*' },
      peerDependenciesMeta: { 'optional-peer': { optional: true } },
    });
    expect(() => packageRuntimeDependencies(workspace, output, lockfile, ['alpha'])).toThrow('alpha → peer');
    expect(existsSync(output)).toBe(false);
    expect(readdirSync(join(root, 'runtime')).some((name) => name.startsWith('.orbis-runtime-'))).toBe(false);
    module(join(root, 'node_modules', 'peer'), { name: 'peer', version: '3.0.0' });
    expect(packageRuntimeDependencies(workspace, output, lockfile, ['alpha']).packages).toHaveLength(2);
  });

  it('refuses an existing destination without changing it', () => {
    const { workspace, output, lockfile } = fixture();
    mkdirSync(output, { recursive: true });
    writeFileSync(join(output, 'keep'), 'unchanged');
    expect(() => packageRuntimeDependencies(workspace, output, lockfile, [])).toThrow('must be new');
    expect(readFileSync(join(output, 'keep'), 'utf8')).toBe('unchanged');
  });

  it('does not package a dependency resolved outside the frozen installation', () => {
    const { root, workspace, output, lockfile } = fixture();
    const outside = fixture().root;
    module(join(outside, 'alpha'), { name: 'alpha', version: '9.0.0' });
    mkdirSync(join(root, 'node_modules'));
    symlinkSync(join(outside, 'alpha'), join(root, 'node_modules', 'alpha'), 'dir');
    expect(() => packageRuntimeDependencies(workspace, output, lockfile, ['alpha'])).toThrow('Missing installed runtime dependency: alpha');
    expect(existsSync(output)).toBe(false);
  });

  it('rejects package symlinks that escape their package', () => {
    const { root, workspace, output, lockfile } = fixture();
    const alpha = join(root, 'node_modules', 'alpha');
    module(alpha, { name: 'alpha', version: '1.0.0' });
    writeFileSync(join(root, 'outside'), 'must not be packaged');
    symlinkSync(join(root, 'outside'), join(alpha, 'escape'));
    expect(() => packageRuntimeDependencies(workspace, output, lockfile, ['alpha'])).toThrow('escaping symlink');
    expect(existsSync(output)).toBe(false);
    expect(readFileSync(join(root, 'outside'), 'utf8')).toBe('must not be packaged');
  });

  it.each([
    '.env',
    '.env.production',
    '.ENV.LOCAL',
    'service.env',
    '.env.example',
    'service.env.sample',
    'env.template',
    'environment.example',
    '.envrc',
    '.npmrc',
    '.netrc',
    'id_rsa',
    'id_ed25519',
  ])('rejects private configuration %s and removes incomplete output', (filename) => {
    const { root, workspace, output, lockfile } = fixture();
    const alpha = join(root, 'node_modules', 'alpha');
    module(alpha, { name: 'alpha', version: '1.0.0' });
    writeFileSync(join(alpha, filename), 'synthetic private configuration');
    expect(() => packageRuntimeDependencies(workspace, output, lockfile, ['alpha'])).toThrow('prohibited configuration file');
    expect(existsSync(output)).toBe(false);
    expect(readdirSync(join(root, 'runtime')).some((name) => name.startsWith('.orbis-runtime-'))).toBe(false);
    expect(readFileSync(join(alpha, filename), 'utf8')).toBe('synthetic private configuration');
  });

  it('rejects configuration hidden behind an otherwise permitted symlink', () => {
    const { root, workspace, output, lockfile } = fixture();
    const alpha = join(root, 'node_modules', 'alpha');
    module(alpha, { name: 'alpha', version: '1.0.0' });
    const hidden = join(alpha, 'node_modules', 'local');
    mkdirSync(hidden, { recursive: true });
    writeFileSync(join(hidden, '.env'), 'synthetic private configuration');
    symlinkSync(join(hidden, '.env'), join(alpha, 'runtime-config'));
    expect(() => packageRuntimeDependencies(workspace, output, lockfile, ['alpha'])).toThrow('prohibited configuration file');
    expect(existsSync(output)).toBe(false);
    expect(readdirSync(join(root, 'runtime')).some((name) => name.startsWith('.orbis-runtime-'))).toBe(false);
  });

  it('checks transitive runtime packages for private configuration too', () => {
    const { root, workspace, output, lockfile } = fixture();
    module(join(root, 'node_modules', 'alpha'), { name: 'alpha', version: '1.0.0', dependencies: { beta: '*' } });
    const beta = join(root, 'node_modules', 'beta');
    module(beta, { name: 'beta', version: '1.0.0' });
    writeFileSync(join(beta, '.env.local'), 'synthetic private configuration');
    expect(() => packageRuntimeDependencies(workspace, output, lockfile, ['alpha'])).toThrow('prohibited configuration file');
    expect(existsSync(output)).toBe(false);
  });

  it('retains ssh2 runtime files and licence without optional local builds or upstream test fixtures', () => {
    const { root, workspace, output, lockfile } = fixture();
    const ssh = join(root, 'node_modules', 'ssh2');
    module(ssh, { name: 'ssh2', version: '1.17.0', optionalDependencies: { 'cpu-features': '*' } });
    writeFileSync(join(ssh, 'LICENSE'), 'retained upstream licence fixture');
    for (const file of [
      'test/fixtures/id_rsa',
      'examples/client.js',
      '.github/workflows/check.yml',
      'lib/protocol/crypto/build/Release/binding.node',
    ]) {
      mkdirSync(resolve(ssh, file, '..'), { recursive: true });
      writeFileSync(join(ssh, file), 'excluded development fixture');
    }
    mkdirSync(join(ssh, 'lib'), { recursive: true });
    writeFileSync(join(ssh, 'lib', 'client.js'), 'module.exports = function Client() {};');
    module(join(root, 'node_modules', 'cpu-features'), { name: 'cpu-features', version: '1.0.0' });
    packageRuntimeDependencies(workspace, output, lockfile, ['ssh2']);
    expect(readFileSync(join(output, 'ssh2', 'LICENSE'), 'utf8')).toBe('retained upstream licence fixture');
    expect(existsSync(join(output, 'ssh2', 'lib', 'client.js'))).toBe(true);
    for (const file of ['test', 'examples', '.github', 'lib/protocol/crypto/build', 'node_modules/cpu-features'])
      expect(existsSync(join(output, 'ssh2', file))).toBe(false);
  });

  it('omits tar-fs development archives while retaining its runtime entry and licence', () => {
    const { root, workspace, output, lockfile } = fixture();
    const tar = join(root, 'node_modules', 'tar-fs');
    module(tar, { name: 'tar-fs', version: '2.1.4' }, 'module.exports = { pack() {}, extract() {} };');
    mkdirSync(join(tar, 'test', 'fixtures'), { recursive: true });
    writeFileSync(join(tar, 'test', 'fixtures', 'invalid.tar'), 'upstream development archive fixture');
    writeFileSync(join(tar, 'LICENSE'), 'retained upstream licence');
    packageRuntimeDependencies(workspace, output, lockfile, ['tar-fs']);
    expect(existsSync(join(output, 'tar-fs', 'test'))).toBe(false);
    expect(readFileSync(join(output, 'tar-fs', 'LICENSE'), 'utf8')).toBe('retained upstream licence');
    const loaded = createRequire(join(root, 'runtime', 'probe.cjs'))('tar-fs');
    expect(typeof loaded.pack).toBe('function');
    expect(typeof loaded.extract).toBe('function');
    expect(existsSync(join(tar, 'test', 'fixtures', 'invalid.tar'))).toBe(true);
  });

  it.each([0, 2])('rejects %i SSH declarations without publishing a partially patched Docker client', (count) => {
    const { root, workspace, output, lockfile } = fixture();
    const docker = join(root, 'node_modules', 'dockerode');
    const modem = join(docker, 'node_modules', 'docker-modem');
    module(docker, { name: 'dockerode', version: '1.0.0', dependencies: { 'docker-modem': '*' } });
    module(modem, { name: 'docker-modem', version: '1.0.0' });
    mkdirSync(join(docker, 'lib'));
    mkdirSync(join(modem, 'lib'));
    const original = "  withSession = require('./session'),";
    writeFileSync(join(docker, 'lib/docker.js'), original);
    writeFileSync(join(modem, 'lib/modem.js'), "  ssh = require('./ssh'),".repeat(count));
    expect(() => packageRuntimeDependencies(workspace, output, lockfile, ['dockerode'])).toThrow('declaration for ssh');
    expect(existsSync(output)).toBe(false);
    expect(readFileSync(join(docker, 'lib/docker.js'), 'utf8')).toBe(original);
  });

  it('loads the installed locked modules and their runtime assets from the standalone output', async () => {
    const { root, output } = fixture();
    const workspace = resolve(import.meta.dirname, '..');
    const result = packageRuntimeDependencies(workspace, output, resolve(workspace, '../../bun.lock'));
    const directories = [output];
    for (const directory of directories) {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.')) expect(['.bin', '.well-known']).toContain(entry.name);
        directories.push(join(directory, entry.name));
      }
    }
    const tarPackages = result.packages.filter((entry) => entry.name === 'tar-fs');
    expect(tarPackages.length).toBeGreaterThan(0);
    for (const entry of tarPackages) {
      expect(existsSync(join(output, entry.path, 'test', 'fixtures', 'invalid.tar'))).toBe(false);
      expect(existsSync(join(output, entry.path, 'test'))).toBe(false);
      expect(existsSync(join(output, entry.path, 'index.js'))).toBe(true);
    }
    const require = createRequire(join(root, 'runtime', 'probe.cjs'));
    const installed = createRequire(join(workspace, 'package.json'));
    for (const name of runtimeDependencies) {
      expect(require(`${name}/package.json`).version).toBe(installed(`${name}/package.json`).version);
      expect(result.packages.find((entry) => entry.path === name)?.version).toBe(installed(`${name}/package.json`).version);
    }
    const argon2 = require('argon2');
    const encoded = await argon2.hash('orbis-runtime-package-check');
    expect(await argon2.verify(encoded, 'orbis-runtime-package-check')).toBe(true);
    expect(await argon2.verify(encoded, 'other-value')).toBe(false);
    await deferredModules(join(root, 'runtime'));
    const nativeNode = spawnSync('node', [join(workspace, 'scripts', 'verify-runtime-dependencies.cjs'), join(root, 'runtime')], {
      encoding: 'utf8',
      timeout: 30000,
    });
    expect(nativeNode.status, nativeNode.stderr).toBe(0);
    expect(JSON.parse(nativeNode.stdout)).toMatchObject({
      nativeHashVerified: true,
      dockerClientVerified: true,
      tarFsRoundTripVerified: true,
      lockfileSha256: result.lockfileSha256,
    });
  });
});
