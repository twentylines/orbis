const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { verifyNodeSecurity, verifyBusyBoxVersion, verifyAlpineBusyBoxSecurity } = require('./verify-node-security.cjs');

test('rejects the previously shipped runtime and versions before the security release', () => {
  for (const version of ['22.23.4', '22.21.1', '22.23.3', '22.9.99', '22.0.0']) {
    assert.throws(() => verifyNodeSecurity(version), /requires Node.js 22.23.5/);
  }
});

test('accepts the patched release and subsequent patches on the supported line', () => {
  for (const version of ['22.23.5', 'v22.23.5', '22.23.6', '22.24.0']) {
    assert.equal(verifyNodeSecurity(version).securityBaseline, '22.23.5');
  }
});

test('does not assume another major release has the same security floor', () => {
  for (const version of ['20.99.99', '24.22.1', '26.12.1']) {
    assert.throws(() => verifyNodeSecurity(version), /requires Node.js 22.23.5/);
  }
});

test('rejects unverified prerelease and malformed versions', () => {
  for (const version of ['', '22', '22.23', '22.23.5-rc.1', '22.23.5-extra', 'anything']) {
    assert.throws(() => verifyNodeSecurity(version), /Cannot verify/);
  }
});

test('verifies the Node.js process executing these tests', () => {
  assert.equal(verifyNodeSecurity().node, process.versions.node);
});

test('requires Alpine fixes for both BusyBox advisories on each supported branch', () => {
  for (const bad of ['1.36.1-r99', '1.37.0-r32', '1.37.0-r33', '1.37.1-r0', '1.38.0-r9', '1.38.0-r11']) {
    assert.throws(() => verifyBusyBoxVersion('busybox', bad), /CVE-2026-38754 and CVE-2026-124747/);
  }
  for (const ok of ['1.37.0-r34', '1.37.0-r35', '1.38.0-r12', '1.38.0-r13', '1.38.1-r0']) {
    assert.equal(verifyBusyBoxVersion('busybox', ok), ok);
  }
  assert.throws(() => verifyBusyBoxVersion('busybox', '1.38.0'), /Cannot verify/);
});

test('checks every installed BusyBox subpackage, including stale or missing splits', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbis-apk-db-'));
  try {
    const db = path.join(dir, 'installed');
    const patched = { busybox: '1.38.0-r13', 'busybox-binsh': '1.38.0-r13', ssl_client: '1.38.0-r13' };
    const write = (packages) =>
      fs.writeFileSync(
        db,
        Object.entries(packages)
          .map(([pkg, version]) => `P:${pkg}\nV:${version}\n`)
          .join('\n'),
      );
    write(patched);
    assert.deepEqual(verifyAlpineBusyBoxSecurity(db), patched);
    for (const pkg of Object.keys(patched)) {
      write({ ...patched, [pkg]: '1.38.0-r9' });
      assert.throws(() => verifyAlpineBusyBoxSecurity(db), /CVE-2026-124747/);
      const { [pkg]: _omitted, ...remaining } = patched;
      write(remaining);
      assert.throws(() => verifyAlpineBusyBoxSecurity(db), /Missing required Alpine package/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
