"""Rescan the images pinned by the live installer, without running any release code."""
import argparse
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('installer_site', ROOT / 'scripts/publish-installer-site.py')
SITE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(SITE)
BOOT = SITE.BOOT
POLICY = SITE.POLICY
IMAGE = 'ghcr.io/twentylines/orbis'


def resolve(channel, work):
    catalog = json.loads(BOOT.fetch(BOOT.CHANNEL_METADATA_URL, 16384))
    _, pin, _, launcher, identity = BOOT.select_verified_channel_launcher(catalog, channel)
    base = SITE.BASE + 'download/' + pin['tag'] + '/'
    raw = BOOT.fetch_release_manifest(base)
    installer = BOOT.fetch(base + BOOT.MANIFEST, SITE.LIMITS[BOOT.MANIFEST])
    archive = BOOT.fetch(base + BOOT.ARCHIVE, SITE.LIMITS[BOOT.ARCHIVE])
    manifest, _ = BOOT.verify_source_package(installer, identity, archive)
    if BOOT.sha(raw) != manifest['releaseManifestSha256']:
        raise ValueError('Core manifest differs from the pinned installer')
    release = json.loads(raw)
    if (release.get('schema') != 'orbis.release.v1' or release.get('image') != IMAGE
            or any(release.get(key) != pin[key] for key in ('tag', 'commit'))
            or not re.fullmatch(r'sha256:[a-f0-9]{64}', release.get('digest', ''))):
        raise ValueError('Unexpected public release identity')
    # The original Stable channel predates mandatory publisher attestations.
    if POLICY.require_signature(pin['tag'], POLICY.version_order):
        assets = {POLICY.CORE_MANIFEST: raw, BOOT.MANIFEST: installer,
                  BOOT.ARCHIVE: archive, 'install-orbis.py': launcher}
        POLICY.prepare_proof(work, shutil.which('gh'), BOOT.fetch, assets, pin['commit'])
    return release


def summarize(channel, release, receipt):
    platforms = receipt['platforms']
    if (receipt['schema'] != 'orbis.image-security.v1' or receipt['imageDigest'] != release['digest']
            or sorted(item['architecture'] for item in platforms) != ['amd64', 'arm64']):
        raise ValueError('Incomplete scan or incorrect image identity')
    # Public run summaries contain counts only. The gate already excludes reviewed
    # exceptions from its actionable count. Never publish the raw package report.
    lines = [f"### {channel.title()} {release['tag']}", '', f"`{release['digest']}`", '',
             'Linux | High or critical package findings | Applicable with a fix',
             '--- | --- | ---']
    failed = False
    for item in platforms:
        arch = item['architecture']
        total = item['knownHighOrCritical']
        count = item['actionableHighOrCritical']
        if type(total) is not int or type(count) is not int or not 0 <= count <= total:
            raise ValueError('Invalid package finding counts')
        lines.append(f"{arch} | {total} | {count}")
        if count:
            failed = True
            print(f"::error::{channel.title()} {release['tag']} linux/{arch} has {count} high or critical "
                  "package findings with a fix. See the run summary.")
        elif set(item['advisoryIds']) - set(item['notApplicableAdvisoryIds']):
            print(f"::warning::{channel.title()} linux/{arch} has high or critical advisories without a fix.")
    summary = '\n'.join(lines)
    if 'GITHUB_STEP_SUMMARY' in os.environ:
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a') as output:
            print(summary, file=output)
    else:
        print(summary)
    return failed


def scan(channel, work):
    release = resolve(channel, work)
    print(f"Scanning {channel} {release['tag']} {release['digest']}", flush=True)
    archive = work / 'image.tar'
    manifest = work / 'manifest.json'
    manifest.write_text(json.dumps(release))
    subprocess.run(['skopeo', 'copy', '--quiet', '--all', '--preserve-digests', '--retry-times', '3',
                    f"docker://{IMAGE}@{release['digest']}", f'oci-archive:{archive}'], check=True)
    # The release gate writes a redacted receipt even when it rejects an image.
    result = subprocess.run(['bash', '.github/scripts/orbis-image-security.sh', archive, manifest, work / 'report'],
                            cwd=ROOT, env={**os.environ, 'TMPDIR': str(work)})
    receipt = work / 'report/receipt.json'
    if not receipt.is_file():
        raise RuntimeError('Image scan did not finish. No security result is available.')
    failed = summarize(channel, release, json.loads(receipt.read_bytes()))
    return result.returncode or int(failed)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('channel', choices=['stable', 'nightly'])
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as directory:
        raise SystemExit(scan(args.channel, Path(directory)))
