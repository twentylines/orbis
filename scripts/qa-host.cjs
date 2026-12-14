const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { parsePrivate } = require('./qa-files.cjs');

module.exports = function hostChecks(dockerContext, installRoot, hash) {
  function readDocker(args) {
    assert.ok(['ps', 'inspect'].includes(args[0]), 'Only read-only Docker inspection is permitted');
    const result = spawnSync('docker', ['--context', dockerContext, ...args], { encoding: 'utf8', timeout: 30000, maxBuffer: 1024 * 1024 });
    assert.ok(!result.error && result.status === 0, 'Owned Docker inspection failed');
    return result.stdout;
  }

  function verifyCore(image) {
    const ids = readDocker(['ps', '-q', '--filter', 'label=com.docker.compose.service=runtipi']).trim().split('\n').filter(Boolean);
    assert.equal(ids.length, 1, 'Exactly one running core is required in the owned Docker context');
    const format =
      '{"image":{{json .Config.Image}},"imageId":{{json .Image}},"running":{{json .State.Running}},"paused":{{json .State.Paused}},"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}null{{end}},"mounts":{{json .Mounts}},"ports":{{json .NetworkSettings.Ports}}}';
    const core = parsePrivate(readDocker(['inspect', '--format', format, ids[0]]), 'Owned core inspection');
    assert.equal(core.image, image, 'Owned core image differs from the expected published image');
    assert.match(core.imageId, /^sha256:[a-f0-9]{64}$/, 'Owned core image identity is invalid');
    const imageDigests = parsePrivate(
      readDocker(['inspect', '--type', 'image', '--format', '{{json .RepoDigests}}', core.imageId]),
      'Owned image digests',
    );
    assert.ok(Array.isArray(imageDigests) && imageDigests.includes(image), 'Running image does not contain the pinned published digest');
    assert.ok(core.running && !core.paused && core.health === 'healthy', 'Owned core must be running, unpaused and healthy');
    const loopbackBinds = Object.values(core.ports || {})
      .flat()
      .filter((binding) => binding?.HostPort === '18080');
    assert.ok(
      loopbackBinds.length > 0 && loopbackBinds.every((binding) => ['127.0.0.1', '::1'].includes(binding.HostIp)),
      'Owned HTTP binding must remain loopback18080',
    );
    for (const [destination, relative] of Object.entries({
      '/data/.env': '.env',
      '/data/apps': 'apps',
      '/data/repos': 'repos',
      '/data/user-config': 'user-config',
      '/data/state': 'state',
      '/app-data': 'app-data',
    })) {
      const mounts = core.mounts.filter((mount) => mount.Destination === destination);
      assert.ok(
        mounts.length === 1 && mounts[0].Type === 'bind' && mounts[0].Source === path.join(installRoot, relative),
        'Core bind ownership does not match the owned rehearsal root',
      );
    }
    assert.equal(
      core.mounts.filter((mount) => /^\/(?:data\/(?:apps|repos|user-config|state)|app-data)\//.test(mount.Destination)).length,
      0,
      'Unexpected owned-tree mount override',
    );
    return { idHash: hash(ids[0]), image: core.image, imageId: core.imageId, healthy: true, ownedBinds: true };
  }

  return { readDocker, verifyCore };
};
