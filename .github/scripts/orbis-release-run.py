"""Bind one release dispatch to its exact, native, signed rehearsal results."""
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile
import subprocess
from urllib.error import HTTPError

HERE = Path(__file__).resolve().parent
G = runpy.run_path(str(HERE / 'orbis-ota-release-gate.py'))
gh, need, repo = G['gh'], G['need'], G['REPO']
PAIRED = 'local-recovery-paired-install'


def outputs(**values):
    with open(os.environ['GITHUB_OUTPUT'], 'a') as stream:
        for key, value in values.items():
            need('\n' not in str(value) and '\r' not in str(value), 'Invalid release output.')
            print(f'{key}={value}', file=stream)


def recent(name, commit):
    try:
        route = f'repos/{repo}/actions/workflows/{name}.yml/runs?branch=main&event=push&head_sha={commit}&per_page=1'
        row = json.loads(gh('api', route))['workflow_runs'][0]
        age = datetime.now(timezone.utc) - datetime.fromisoformat(row['created_at'].replace('Z', '+00:00'))
        return (row['path'] == f'.github/workflows/{name}.yml' and row['head_repository']['full_name'] == repo
                and row['head_sha'] == commit and row['head_branch'] == 'main' and row['event'] == 'push'
                and row['status'] == 'completed' and row['conclusion'] == 'success' and 0 <= age.total_seconds() <= 86400)
    except (IndexError, KeyError, ValueError, TypeError, subprocess.SubprocessError):
        return False


def required(tag):
    return G['STABLE_STOCK_REQUIRED'] if '-' not in tag else G['SAME_RUNTIME_REQUIRED']


def plan(tag, commit):
    predecessor = os.environ['PREDECESSOR']
    enabled = os.environ['COMPATIBLE'] == 'true'
    need(enabled == bool(predecessor) and (enabled or os.environ['PUBLISH'] == 'false'),
         'Supply a predecessor tag@run for a coordinated release. Legacy draft modes cannot publish.')
    archive = os.environ.get('ARCHIVED_IMAGE_DIGEST')
    if enabled and archive:
        retired = G['load_script']('release-artifact-privacy').RETIRED_BETA_IMAGES
        need(G['DIGEST'].fullmatch(archive) and ('-' not in tag or retired.get(tag) == archive),
             'Expected an exact archived Stable digest.')
    if enabled:
        bridge, _, run = predecessor.partition('@')
        need(G['TAG'].fullmatch(bridge) and G['RUN'].fullmatch(run), 'Invalid predecessor tag@run.')
        reader = G['load_script']('orbis-release-check')
        need(reader.PLAN.POLICY.version_order(bridge, tag) == -1, 'Expected an earlier predecessor.')
        state = G['workflow'](int(run), G['PUBLISH_WORKFLOW'], bridge)
        need(reader.git_tag_commit(bridge) == state['head_sha'], 'Predecessor publisher mismatch.')
        pin = G['load_script']('orbis-host-upgrade-target').sentinel_identity(
            Path('scripts/orbis-sentinel-install.py').read_bytes())['release']
        packages = runpy.run_path('packages/backend/scripts/orbis-official-paired-publisher.py')['SENTINEL_PACKAGES']
        matches = [key for key, value in packages.items() if value == pin]
        need(len(matches) == 1, 'The paired recovery test needs the pinned Sentinel package run.')
        cases = sorted({case.removesuffix('-arm64') for case in required(tag)} | {PAIRED})
        outputs(bridge_tag=bridge, bridge_run=run, sentinel=matches[0], cases=json.dumps(cases))
    outputs(integration=str(recent('integration-tests', commit)).lower(),
            security=str(recent('source-security', commit)).lower())


def download(name, directory, run=None):
    directory.mkdir(mode=0o700)
    gh('run', 'download', run or os.environ['GITHUB_RUN_ID'], '--repo', repo, '--name', name, '--dir', str(directory))


def evidence(work, tag, public, original=None):
    run, attempt = os.environ['GITHUB_RUN_ID'], os.environ['GITHUB_RUN_ATTEMPT']

    def receipt(case):
        arch = 'arm64' if case.endswith('-arm64') else 'amd64'
        base = case.removesuffix('-arm64')
        prefix = 'ota' if base == G['SAME_RUNTIME_PUBLIC'] else 'ota-staged'
        directory = work / case
        if original and prefix == 'ota' and not original['public_verified']:
            download(f'orbis-ota-rehearsal-{run}-{attempt}', directory)
        else:
            source, number = (str(original['id']), original['run_attempt']) if original else (run, attempt)
            download(f'orbis-{prefix}-rehearsal-{source}-{number}-{base}-{arch}', directory, source)
        body = directory / 'rehearsal.json'
        need(list(directory.iterdir()) == [body] and not body.is_symlink() and 0 < body.stat().st_size <= 4096,
             'Invalid rehearsal receipt.')
        return json.loads(body.read_bytes())

    cases = required(tag)
    receipts = [G['validate_receipt'](receipt(case), case) for case in sorted(cases - G['STOCK_REQUIRED'])]
    if public:
        case = G['SAME_RUNTIME_PUBLIC']
        receipts.append(G['validate_receipt'](receipt(case), case))
    pair = G['validate_pair'](receipts, cases)
    for case in sorted(cases & G['STOCK_REQUIRED']):
        G['validate_stock_receipt'](case, pair, original or {'head_sha': os.environ['GITHUB_SHA']}, lambda: receipt(case))
    for arch in ('amd64', 'arm64'):
        proof = receipt(PAIRED + ('-arm64' if arch == 'arm64' else ''))
        need(proof == dict(case=PAIRED, architecture=arch, commit=pair['commit'], target=pair['target']),
             'The paired recovery receipt differs from the release.')
    return pair


def recover(work, tag, harness, review):
    """Retry public discovery without rebuilding or changing the released tag."""
    need(G['RUN'].fullmatch(os.environ['PUBLISHER']), 'Expected a release publisher.')
    run = int(os.environ['PUBLISHER'])
    fetch = lambda route: gh('api', route)
    reader = G['load_script']('orbis-release-check')
    commit = reader.git_tag_commit(tag)
    G['run']('git', 'merge-base', '--is-ancestor', commit, harness)
    state = G['load_publisher']().promoted_release(
        fetch, json.loads(fetch(f'repos/{repo}/actions/runs/{run}')), commit, run, stable='-' not in tag)
    pair = evidence(work, tag, review, state)
    need((pair['commit'], pair['target']['tag'], pair['target']['publisher']) == (commit, tag, run),
         'Recovery does not match the published release.')
    if not review:
        channels = reader.read_json('https://twentylines.github.io/orbis/channels.json', 16384)['channels']
        outputs(commit=commit, bridge=pair['bridge']['tag'], bridge_run=pair['bridge']['publisher'],
                stable=channels['stable']['tag'], public_verified=str(state['public_verified']).lower())
        return
    verify_public(work, pair, state, reader, harness)


def public_catalogue(target, reader):
    tag = target['tag']
    route = f'repos/{repo}/releases/tags/{tag}'
    try:
        return reader.read_json(f'https://api.github.com/{route}', 1024 * 1024)
    except HTTPError as exc:
        if exc.code not in (403, 429):
            raise
    # A shared runner can exhaust the anonymous API quota. Check public downloads directly.
    for name, limit in G['release_assets']('target').items():
        data, _ = reader.read_url(f'https://github.com/{repo}/releases/download/{tag}/{name}', limit)
        need('sha256:' + hashlib.sha256(data).hexdigest() == target['assets'][name],
             'Anonymous download differs from qualification.')
    return json.loads(gh('api', route))


def verify_public(work, pair, state, reader, harness):
    target, commit = pair['target'], pair['commit']
    tag = target['tag']
    need(json.loads(gh('api', f'repos/{repo}/git/ref/heads/main'))['object']['sha'] == harness, 'Main advanced.')
    G['require_ancestor'](pair['sourceCommit'], commit, G['run'])
    G['release'](pair['bridge'], pair['sourceCommit'], '4.12.0', False, work / 'bridge', reader)
    G['verify_public_sentinel'](commit, reader)
    latest = json.loads(gh('api', f'repos/{repo}/releases/latest'))['tag_name']
    G['release'](target, commit, '4.12.0', False, work / 'target', reader, require_attestation=True, active=state)
    expected = tag if '-' not in tag else os.environ['PREVIOUS_STABLE']
    need(latest == expected, 'Unexpected Stable release pointer.')
    catalogue = public_catalogue(target, reader)
    need(catalogue['tag_name'] == tag and catalogue['draft'] is False and catalogue['prerelease'] is ('-' in tag)
         and len(catalogue['assets']) == 4 and {i['name']: i['digest'] for i in catalogue['assets']} == target['assets'],
         'Anonymous release readback differs from qualification.')
    outputs(approval=json.dumps(dict(schema='orbis.installer-qualified-approval.v1', tag=tag,
                                     commit=commit, digest=target['digest'])))


def qualify(work, tag, commit, public):
    run = int(os.environ['GITHUB_RUN_ID'])
    attempt = os.environ['GITHUB_RUN_ATTEMPT']
    publisher = G['load_publisher']()
    fetch = lambda route: gh('api', route)
    state = publisher.active_publication(fetch, json.loads(fetch(f'repos/{repo}/actions/runs/{run}')), commit, run, os.environ)
    pair = evidence(work, tag, public)
    bridge, target = pair['bridge'], pair['target']
    need((pair['commit'], target['tag'], target['publisher'], target['digest']) == (commit, tag, run, os.environ['DIGEST'])
         and f"{bridge['tag']}@{bridge['publisher']}" == os.environ['PREDECESSOR'], 'Rehearsal identity mismatch.')
    reader = G['load_script']('orbis-release-check')
    if public:
        return verify_public(work, pair, state, reader, commit)
    G['require_ancestor'](pair['sourceCommit'], commit, G['run'])
    G['release'](bridge, pair['sourceCommit'], '4.12.0', False, work / 'bridge', reader)
    G['verify_public_sentinel'](commit, reader)
    need(json.loads(fetch(f'repos/{repo}/git/ref/heads/main'))['object']['sha'] == commit, 'Main advanced.')
    latest = json.loads(fetch(f'repos/{repo}/releases/latest'))['tag_name']
    stable = '-' not in tag
    assets = work / 'assets'
    assets.mkdir()
    def bounded(route, limit):
        data = fetch(route)
        need(len(data) <= limit, 'Oversized rehearsal artifact.')
        return data
    signed = publisher.rehearsal_assets(bounded, assets, commit, run, state)
    need({item['name']: item['digest'] for item in signed} == target['assets'], 'Signed release assets changed.')
    manifest = reader.PLAN.validate_manifest(json.loads((assets / publisher.STAGED_MANIFEST).read_bytes()))
    need((manifest['tag'], manifest['commit'], manifest['digest'], manifest['runtipiCompatibility'], manifest['image'])
         == (tag, commit, target['digest'], '4.12.0', f'ghcr.io/{repo}'), 'Signed image identity mismatch.')
    floor = manifest.get('minimumOtaVersion')
    if tag in ('v0.9.14', 'v0.9.15-beta.1'):
        need(floor is None, 'Sentinel dev.65 requires the original v1 manifest.')
        floor = reader.PLAN.POLICY.ota_minimum(tag)
    need(floor == bridge['tag'], 'OTA minimum does not match the tested predecessor.')
    download(f'orbis-notes-{run}-{attempt}', work / 'notes')
    notes = work / 'notes/release-notes.md'
    need(hashlib.sha256(notes.read_bytes()).hexdigest() == os.environ['NOTES_SHA'], 'Release notes changed.')
    if os.environ['PUBLISH'] != 'true':
        print('All staged cases and signed artifacts verified. No public promotion requested.')
        return
    need(G['TAG'].fullmatch(latest) and '-' not in latest, 'Invalid Stable pointer.')
    if stable:
        need(latest == bridge['tag'], 'The installed rehearsal must start from the current Stable release.')
        need(reader.PLAN.POLICY.version_order(latest, tag) == -1, 'Stable must advance.')
    elif '-beta.' in tag:
        G['verify_next_beta_publication'](tag)
    privacy = G['load_script']('release-artifact-privacy')
    privacy.publish_image(None, target['digest'], tag, Path(os.environ['DOCKER_CONFIG']) / 'config.json',
                          commit, create_tag=True, promote=True, archived_image_digest=os.environ.get('ARCHIVED_IMAGE_DIGEST') or None)
    flags = [] if stable else ['--prerelease']
    gh('release', 'create', tag, *map(str, sorted(assets.iterdir())), '--verify-tag', '--draft', '--latest=false',
       '--title', 'Orbis ' + os.environ['DISPLAY_VERSION'], '--notes-file', str(notes), *flags)
    G['release'](target, commit, '4.12.0', True, work / 'target', reader, require_attestation=True, active=state)
    need(json.loads(fetch(f'repos/{repo}/git/ref/heads/main'))['object']['sha'] == commit, 'Main advanced.')
    flags = ['--prerelease=false', '--latest=true'] if stable else ['--prerelease', '--latest=false']
    gh('release', 'edit', tag, '--draft=false', *flags)
    outputs(previous_stable=latest)


if __name__ == '__main__':
    mode, = sys.argv[1:]
    tag, commit = os.environ['RELEASE_TAG'], os.environ['GITHUB_SHA']
    need(G['TAG'].fullmatch(tag) and G['SHA'].fullmatch(commit) and G['run']('git', 'rev-parse', 'HEAD').decode().strip() == commit,
         'Release checkout mismatch.')
    if mode in ('recover-plan', 'recover-verify'):
        with tempfile.TemporaryDirectory() as work:
            recover(Path(work), tag, commit, mode == 'recover-verify')
    elif mode == 'plan':
        plan(tag, commit)
    else:
        need(mode in ('qualify', 'public'), 'Unknown release step.')
        with tempfile.TemporaryDirectory() as work:
            qualify(Path(work), tag, commit, mode == 'public')
