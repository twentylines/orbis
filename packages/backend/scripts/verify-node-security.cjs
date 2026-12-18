const assert = require('node:assert/strict');
const fs = require('node:fs');

const minimum = [22, 23, 5];
const busyboxPackages = ['busybox', 'busybox-binsh', 'ssl_client'];
const busyboxMinimum = [1, 38, 0, 12];

const verifyNodeSecurity = (version = process.versions.node) => {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version);
  assert.ok(match, 'Cannot verify the Node.js security version');
  const [major, minor, patch] = match.slice(1).map(Number);
  assert.ok(
    major === minimum[0] && (minor > minimum[1] || (minor === minimum[1] && patch >= minimum[2])),
    `Orbis requires Node.js 22.23.5 or a newer Node.js 22 release; found ${version}. See the November 2026 Node.js security advisory.`,
  );
  return { node: version, securityBaseline: minimum.join('.') };
};

const parseApkVersion = (version) => {
  const match = /^(\d+)\.(\d+)\.(\d+)-r(\d+)$/.exec(version);
  assert.ok(match, `Cannot verify Alpine BusyBox package version: ${version}`);
  return match.slice(1).map(Number);
};

const versionAtLeast = (actual, floor) => {
  for (let i = 0; i < floor.length; i += 1) {
    if (actual[i] !== floor[i]) return actual[i] > floor[i];
  }
  return true;
};

const verifyBusyBoxVersion = (pkg, version) => {
  const parsed = parseApkVersion(version);
  assert.ok(
    versionAtLeast(parsed, busyboxMinimum) || (version.startsWith('1.37.0-') && parsed[3] >= 34),
    `Orbis requires patched ${pkg} (1.37.0-r34 backport or >= 1.38.0-r12) for CVE-2026-38754 and CVE-2026-124747; found ${version}.`,
  );
  return version;
};

const verifyAlpineBusyBoxSecurity = (installedPath = '/lib/apk/db/installed') => {
  const contents = fs.readFileSync(installedPath, 'utf8');
  const installed = {};
  for (const stanza of contents.split(/\n\n+/)) {
    let name = null;
    let version = null;
    for (const line of stanza.split('\n')) {
      if (line.startsWith('P:')) name = line.slice(2);
      else if (line.startsWith('V:')) version = line.slice(2);
    }
    if (name && version && busyboxPackages.includes(name)) installed[name] = version;
  }
  const verified = {};
  for (const pkg of busyboxPackages) {
    assert.ok(installed[pkg], `Missing required Alpine package in ${installedPath}: ${pkg}`);
    verified[pkg] = verifyBusyBoxVersion(pkg, installed[pkg]);
  }
  return verified;
};

module.exports = { verifyNodeSecurity, verifyBusyBoxVersion, verifyAlpineBusyBoxSecurity };

if (require.main === module) {
  try {
    const result = verifyNodeSecurity();
    if (process.argv.includes('--verify-alpine')) {
      result.busybox = verifyAlpineBusyBoxSecurity();
    }
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
