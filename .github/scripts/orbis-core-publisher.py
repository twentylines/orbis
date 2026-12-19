#!/usr/bin/env python3
"""Verify a Core release attestation before publishing the exact reviewed files."""
import argparse
from datetime import datetime, timezone
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
from zipfile import ZipFile

from importlib.util import module_from_spec, spec_from_file_location

SPEC = spec_from_file_location('orbis_core_attestation', Path(__file__).resolve().parents[2] / 'scripts' / 'orbis-release-policy.py')
POLICY = module_from_spec(SPEC)
SPEC.loader.exec_module(POLICY)
STAGED_MANIFEST = 'qualified-release-manifest.json'
STAGED_LIMITS = {STAGED_MANIFEST: 16384, 'install-orbis.py': 1024 * 1024,
                 'orbis-installer-manifest.json': 65536, 'orbis-installer.tar.gz': 64 * 1024 * 1024}


def identity(details):
    return (details.st_dev, details.st_ino, details.st_mode, details.st_size, details.st_uid,
            details.st_nlink, details.st_ctime_ns, details.st_mtime_ns)


def subjects(directory):
    names = set(os.listdir(directory))
    if names - POLICY.MANIFESTS != POLICY.ASSET_NAMES or len(names & POLICY.MANIFESTS) != 1:
        raise ValueError('Unexpected Core release asset set.')
    values = {}
    for name in sorted(names):
        file = directory / name
        with os.fdopen(os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
            before = os.fstat(stream.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or not 0 < before.st_size <= 128 * 1024 * 1024:
                raise ValueError('Invalid release asset.')
            digest = hashlib.sha256()
            while block := stream.read(1024 * 1024):
                digest.update(block)
            if identity(os.fstat(stream.fileno())) != identity(before) or identity(file.lstat()) != identity(before):
                raise ValueError('Release asset changed during verification.')
            values[name] = {'sha256': digest.hexdigest()}
    return values


def verified_attestations(manifest, commit, work, *, bundle=None):
    gh = shutil.which('gh')
    if gh is None:
        raise ValueError('GitHub attestation verifier is unavailable.')
    with tempfile.TemporaryDirectory(dir=work) as temporary:
        environment = POLICY.verifier_environment(temporary)
        source = ['--bundle', str(bundle)] if bundle is not None else ['--limit', '10']
        if bundle is None:
            environment['GH_TOKEN'] = os.environ['GH_TOKEN']
        command = POLICY.release_verification_args(gh, manifest, commit, source)
        return json.loads(POLICY.run_verifier(command, temporary, environment=environment))


def promoted_release(fetch, publication, commit, run, *, stable=False, require_public=False):
    """Accept only a failed Nightly public check or a failed installer check after public verification."""
    repo = POLICY.REPOSITORY
    if not (publication.get('status') == 'completed' and publication.get('conclusion') == 'failure'
            and publication.get('id') == run and publication.get('event') == 'workflow_dispatch'
            and publication.get('path') == '.github/workflows/release.yml'
            and publication.get('head_sha') == commit and publication.get('head_branch') == 'main'
            and publication.get('head_repository', {}).get('full_name') == repo
            and publication.get('run_attempt') == 1):
        raise ValueError('not-a-recoverable-promotion')
    page = json.loads(fetch(f'repos/{repo}/actions/runs/{run}/attempts/1/jobs?per_page=100'))
    jobs = {job['name']: job for job in page['jobs']}
    required = {'assemble-and-attest', 'promote'}
    required.update(f'rehearse ({arch}, {case}) / qualify' for arch in ('amd64', 'arm64')
                    for case in ('local-recovery-paired-install', 'same-runtime-updates'))
    public = 'public-verify / qualify'
    verified = jobs.get(public, {}).get('conclusion') == 'success'
    failed = 'installer-approval' if verified else public
    if stable:
        required.update(f'candidate-download ({arch})' for arch in ('amd64', 'arm64'))
        required.update(f'rehearse ({arch}, {case}) / qualify' for arch in ('amd64', 'arm64')
                        for case in ('stable-fresh-install', 'stock-412-fresh', 'stock-412-keep', 'stock-412-fresh-rollback'))
    if stable or require_public:
        required.add(public)
    if (len(jobs) != page['total_count'] or len(jobs) != len(page['jobs'])
            or any(j['run_id'] != run or j['head_sha'] != commit or j['status'] != 'completed' for j in jobs.values())
            or any(jobs.get(name, {}).get('conclusion') != 'success' for name in required)
            or {name for name, j in jobs.items() if j['conclusion'] not in ('success', 'skipped')} != {failed}
            or jobs[failed]['conclusion'] != 'failure'
            or (verified and jobs.get('deploy-installer', {}).get('conclusion') != 'skipped')):
        raise ValueError('unverified-previous-promotion')
    return {**publication, 'public_verified': verified, 'updated_at': jobs['assemble-and-attest']['completed_at']}


def active_publication(fetch, publication, commit, run, environment):
    """Only the caller's completed signing job can supply an in-flight release."""
    attempt = publication.get('run_attempt')
    repo = POLICY.REPOSITORY
    path = '.github/workflows/release.yml'
    if not (publication.get('status') == 'in_progress' and publication.get('conclusion') is None
            and publication.get('event') == 'workflow_dispatch' and publication.get('id') == run
            and publication.get('path', '').split('@')[0] == path and publication.get('head_sha') == commit
            and publication.get('head_branch') == 'main' and publication.get('head_repository', {}).get('full_name') == repo
            and environment.get('GITHUB_SHA') == commit and environment.get('GITHUB_REPOSITORY') == repo
            and environment.get('GITHUB_REF') == 'refs/heads/main' and environment.get('GITHUB_EVENT_NAME') == 'workflow_dispatch'
            and environment.get('GITHUB_WORKFLOW_REF') == f'{repo}/{path}@refs/heads/main'
            and environment.get('GITHUB_RUN_ID') == str(run) and type(attempt) is int and attempt > 0
            and environment.get('GITHUB_RUN_ATTEMPT') == str(attempt)
            and environment.get('RUNNER_ENVIRONMENT') == 'github-hosted'):
        raise ValueError('active-release-scope-refused')
    page = json.loads(fetch(f'repos/{repo}/actions/runs/{run}/attempts/{attempt}/jobs?per_page=100'))
    jobs = [job for job in page['jobs'] if job['name'] == 'assemble-and-attest']
    if (page['total_count'] != len(page['jobs']) or len(jobs) != 1 or jobs[0]['run_id'] != run
            or jobs[0]['head_sha'] != commit or jobs[0]['status'] != 'completed' or jobs[0]['conclusion'] != 'success'):
        raise ValueError('release-assembly-unverified')
    # The run's updated_at can predate signing while other jobs are active.
    return {**publication, 'updated_at': jobs[0]['completed_at']}


def verify_published(manifest, expected, commit, run, publication):
    started = datetime.fromisoformat(publication['run_started_at'].replace('Z', '+00:00'))
    finished = datetime.fromisoformat(publication['updated_at'].replace('Z', '+00:00'))
    attempt = str(publication['run_attempt'])
    if (not POLICY.COMMIT.fullmatch(commit) or not POLICY.RUN_ID.fullmatch(run) or not POLICY.RUN_ID.fullmatch(attempt)
            or started.tzinfo is None or finished.tzinfo is None or finished < started):
        raise ValueError('Invalid publisher completion window.')
    records = verified_attestations(manifest, commit, manifest.parent)
    if not isinstance(records, list) or not 1 <= len(records) <= 10:
        raise ValueError('Expected a bounded set of verified Core release attestations.')
    for record in records:
        try:
            POLICY.verify_claims([record], expected, commit, run, attempt, now=finished,
                          maximum_age=(finished - started).total_seconds() + 120)
        except (KeyError, TypeError, ValueError):
            continue
        return
    raise ValueError('No valid attestation covers the qualified Core publisher and assets.')


def rehearsal_assets(fetch, directory, commit, run, publication):
    """Acquire the four attested installer files from one rehearsal publisher."""
    repository = POLICY.REPOSITORY
    attempt = publication.get('run_attempt')
    if (type(attempt) is not int or not 0 < attempt < 10**9 or publication.get('id') != run
            or publication.get('head_branch') != 'main' or publication.get('head_sha') != commit
            or publication.get('head_repository', {}).get('full_name') != repository):
        raise ValueError('staged-publisher-scope-refused')
    name = f'orbis-signed-rehearsal-{run}-{attempt}'
    listing = json.loads(fetch(f'repos/{repository}/actions/runs/{run}/artifacts?name={name}', 65536))
    artifacts = listing['artifacts']
    if listing.get('total_count') != 1 or len(artifacts) != 1:
        raise ValueError('staged-artifact-count-refused')
    artifact, = artifacts
    identifier, length = artifact.get('id'), artifact.get('size_in_bytes')
    owner = artifact.get('workflow_run', {})
    maximum = sum(STAGED_LIMITS.values()) + 65536
    if (artifact.get('name') != name or artifact.get('expired') is not False
            or type(identifier) is not int or identifier <= 0 or type(length) is not int or not 0 < length <= maximum
            or owner.get('id') != run or owner.get('head_sha') != commit or owner.get('head_branch') != 'main'
            or not owner.get('head_repository_id') == owner.get('repository_id') == publication['head_repository']['id']):
        raise ValueError('staged-artifact-identity-refused')
    archive = fetch(f'repos/{repository}/actions/artifacts/{identifier}/zip', length)
    if len(archive) != length or artifact.get('digest') != 'sha256:' + hashlib.sha256(archive).hexdigest():
        raise ValueError('staged-artifact-digest-refused')
    assets = []
    with ZipFile(BytesIO(archive)) as package:
        entries = package.infolist()
        if len(entries) != len(STAGED_LIMITS) or {entry.filename for entry in entries} != STAGED_LIMITS.keys():
            raise ValueError('staged-artifact-members-refused')
        for entry in entries:
            filename = entry.filename
            if stat.S_IFMT(entry.external_attr >> 16) not in (0, stat.S_IFREG) or not 0 < entry.file_size <= STAGED_LIMITS[filename]:
                raise ValueError('staged-artifact-file-refused')
            body = package.read(entry)
            if len(body) != entry.file_size:
                raise ValueError('staged-artifact-size-refused')
            with (directory / filename).open('xb') as output:
                output.write(body)
            assets.append({'name': filename, 'size': len(body), 'digest': 'sha256:' + hashlib.sha256(body).hexdigest()})
    expected = subjects(directory)
    verify_published(directory / STAGED_MANIFEST, expected, commit, str(run), publication)
    if subjects(directory) != expected:
        raise ValueError('staged-verified-assets-changed')
    return assets


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--assets', type=Path, required=True)
    parser.add_argument('--bundle', type=Path, required=True)
    parser.add_argument('--commit', required=True)
    parser.add_argument('--run', required=True)
    parser.add_argument('--attempt', required=True)
    args = parser.parse_args()
    try:
        if not POLICY.COMMIT.fullmatch(args.commit) or not POLICY.RUN_ID.fullmatch(args.run) or not POLICY.RUN_ID.fullmatch(args.attempt):
            raise ValueError('Invalid publisher identity.')
        work = Path(os.environ['RELEASE_DIR']).resolve(strict=True)
        assets = args.assets.resolve(strict=True)
        bundle = args.bundle.resolve(strict=True)
        if (assets.parent != work or not bundle.is_relative_to(work / 'tmp') or args.bundle.is_symlink()
                or not 0 < bundle.stat().st_size <= 4 * 1024 * 1024):
            raise ValueError('Attestation files must stay within the release workspace.')
        files = subjects(assets)
        manifest, = files.keys() & POLICY.MANIFESTS
        records = verified_attestations(assets / manifest, args.commit, work / 'tmp', bundle=bundle)
        POLICY.verify_claims(records, files, args.commit, args.run, args.attempt,
                      now=datetime.now(timezone.utc), maximum_age=1800)
        if subjects(assets) != files:
            raise ValueError('Reviewed Core release assets changed.')
    except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
        parser.exit(1, 'Core release publisher verification failed.\n')
    print('Publisher verified for all four Core release assets.')


if __name__ == '__main__':
    main()
