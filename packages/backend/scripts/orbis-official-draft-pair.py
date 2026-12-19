"""Acquire and authenticate the two draft candidates for a disposable rehearsal."""

from base64 import b64decode
import json
import os
from pathlib import Path
import pwd
import re
import subprocess
import sys
import tempfile
from urllib.error import HTTPError
from urllib.request import Request, urlopen


INPUT = Path('/run/orbis-official-draft-input')
REPO = 'twentylines/orbis'
STABLE_FRESH = 'stable-fresh-install'
NIGHTLY_FRESH_RESTORE = 'nightly-fresh-restore'
LOCAL_RECOVERY_FRESH = 'local-recovery-install'
LOCAL_RECOVERY_PAIRED = 'local-recovery-paired-install'
DOCKER_ADOPTION_CASES = ('docker-adoption-single', 'docker-adoption-compose')
STOCK_ADOPTION_CASES = ('stock-412-keep', 'stock-412-fresh', 'stock-412-fresh-rollback')
INSTALLED_STATUS_CASES = ('installed-source-selection-status', 'installed-target-custody-status')
STATUS_SOURCE_SENTINEL_RUNS = {
    ('v0.9.14-beta.1', '47661160996', '113a7aa110d40067f971e4437d225e54857a3e4d'): '47601408069',
    ('v0.9.14-beta.1', '47635480904', 'a56bc38be448f9180c98f1f4843ab13dd1e6ef67'): '47601408069',
    ('v0.9.14-beta.1', '47618237380', 'cdf3e9b6137d55884bad93ab26e654b45ef790b1'): '47601408069',
    ('v0.9.14-beta.1', '47565570878', '6f0ea75944cb18191a2695c52a2b13722cf4fd5e'): '47557271015',
    ('v0.9.14-beta.1', '47528420607', '54a19a23aa26e2cc019ab5f472927532212af95f'): '47527506095',
    ('v0.9.14-beta.1', '47509800711', '1e26d0d5912c4b7eb98d59b25c83bde4fca3d409'): '47496113134',
    ('v0.9.14-beta.1', '47497674246', '62abeaecffc3913df6358425b123d163acbd23b2'): '47496113134',
    ('v0.9.14-beta.1', '47451475378', '8cc206217c0747af9371c06cac0d08dbaf856873'): '47445835977',
    ('v0.9.14-beta.1', '47462157261', 'f4dd2d0d01c9c24b43bd10b4de21eef2a56d782a'): '47461134519',
    ('v0.9.14-beta.1', '47475317196', 'd0f2f17f28fc439f9a6f2ddf696b49975c82a17e'): '47462954071',
    ('v0.9.14-beta.1', '47484092164', 'e7992aca4287d31781f803b35769191476d727fc'): '47462954071',
    ('v0.9.14-beta.1', '47490264354', 'd333e3232b9616cf1f21dc81d6f28f6fe9627cd2'): '47462954071',
}
STATUS_TARGET = ('v0.9.13', '46532154243', 'ef584121caf955d8efc83e6053bf9579c2bcb269')
STAGED_CASES = ('same-runtime-updates', LOCAL_RECOVERY_FRESH, LOCAL_RECOVERY_PAIRED, NIGHTLY_FRESH_RESTORE,
                *DOCKER_ADOPTION_CASES, *STOCK_ADOPTION_CASES)
SAME_RUNTIME_CASES = ('same-runtime-updates', 'public-same-runtime-updates', STABLE_FRESH,
                      NIGHTLY_FRESH_RESTORE, LOCAL_RECOVERY_FRESH, LOCAL_RECOVERY_PAIRED,
                      *DOCKER_ADOPTION_CASES, *STOCK_ADOPTION_CASES, *INSTALLED_STATUS_CASES)


def selection(environment):
    harness = environment.get('GITHUB_SHA', '')
    commit = environment.get('DRAFT_RELEASE_COMMIT') or harness
    bridge_tag, target_tag = (environment.get(f'DRAFT_{role}_TAG', '') for role in ('BRIDGE', 'TARGET'))
    bridge_run, target_run = (environment.get(f'DRAFT_{role}_RUN', '') for role in ('BRIDGE', 'TARGET'))
    case = environment.get('DRAFT_UPGRADE_CASE')
    staged = environment.get('DRAFT_STAGED_TARGET', 'false')
    if case in INSTALLED_STATUS_CASES:
        sentinel_run = STATUS_SOURCE_SENTINEL_RUNS.get((bridge_tag, bridge_run, commit))
        if (sentinel_run is None or (target_tag, target_run) != STATUS_TARGET[:2]
                or staged != 'false' or environment.get('DRAFT_SENTINEL_PACKAGE_RUN') != sentinel_run):
            raise ValueError('installed-status-publisher-scope-refused')
    same_runtime = case in SAME_RUNTIME_CASES
    tag_pattern = r'v[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}(?:-(?:beta|rc)\.[0-9]{1,8})?'
    if not (re.fullmatch(r'[a-f0-9]{40}', harness) and re.fullmatch(r'[a-f0-9]{40}', commit)
            and bridge_tag != target_tag and bridge_run != target_run
            and (same_runtime or all('-' in tag for tag in (bridge_tag, target_tag)))
            and (case != STABLE_FRESH or '-' not in target_tag)
            and (case != NIGHTLY_FRESH_RESTORE or '-' in target_tag)
            and staged in ('false', 'true')
            and (case not in (*DOCKER_ADOPTION_CASES, LOCAL_RECOVERY_PAIRED) or staged == 'true')
            and (staged == 'false' or case in STAGED_CASES and '-beta.' in target_tag
                 or (case in (*STAGED_CASES, STABLE_FRESH) and target_run == environment.get('GITHUB_RUN_ID')
                     and environment.get('GITHUB_WORKFLOW_REF') == f'{REPO}/.github/workflows/release.yml@refs/heads/main'))
            and all(re.fullmatch(tag_pattern, tag) for tag in (bridge_tag, target_tag))
            and all(re.fullmatch(r'[1-9][0-9]{0,19}', run) for run in (bridge_run, target_run))):
        raise ValueError('draft-selection-refused')
    bridge_base = '4.12.0' if same_runtime else '4.10.1'
    return commit, ((bridge_tag, bridge_base, int(bridge_run)), (target_tag, '4.12.0', int(target_run)))


def acquire_staged_target(runtime, reader, gh, directory, tag, publication, commit, run):
    require = runtime.require
    publisher = runtime.load('orbis-core-publisher', runtime.SCRIPTS.parent / '.github' / 'scripts')

    def fetch(route, limit):
        return gh('api', route, limit=limit)

    assets = publisher.rehearsal_assets(fetch, directory, commit, run, publication)
    # The test-only API replay presents the attested installation source as a
    # release. Its fixture ref never goes to GitHub or the installed product.
    ref = {'ref': 'refs/tags/' + tag, 'object': {'type': 'commit', 'sha': commit}}
    require(reader.tag_commit(ref, None) == commit, 'staged-ref-fixture-refused')
    (directory / 'ref.json').write_text(json.dumps(ref), encoding='ascii')
    return assets


def acquire_tag_readback(runtime, reader, gh, root, tag, commit):
    def reference(filename, query):
        body = gh('api', f'repos/{REPO}/{query}', limit=16384)
        (root / filename).write_bytes(body)
        return json.loads(body)

    ref = reference('ref.json', f'git/ref/tags/{tag}')
    annotated = None
    if ref.get('object', {}).get('type') == 'tag':
        sha = ref['object'].get('sha')
        runtime.require(type(sha) is str and reader.PLAN.COMMIT.fullmatch(sha), 'tag-object-refused')
        annotated = reference('tag.json', f'git/tags/{sha}')
    runtime.require(reader.tag_commit(ref, annotated) == commit, 'tag-commit-refused')


def acquire_stable_readback(runtime, reader, gh):
    tag, commit, _digest, _base, run = runtime.STABLE
    root = INPUT / 'stable-readback'
    root.mkdir(mode=0o700)

    def keep(name, query, limit):
        body = gh('api', f'repos/{REPO}/{query}', limit=limit)
        (root / name).write_bytes(body)
        return json.loads(body)

    workflow = keep('publisher.json', f'actions/runs/{run}', 512 * 1024)
    runtime.require((workflow.get('head_sha'), workflow.get('conclusion'), workflow.get('path', '').partition('@')[0])
                    == (commit, 'success', '.github/workflows/release.yml'), 'stable-publisher-proof-refused')
    release = keep('metadata.json', f'releases/tags/{tag}', 512 * 1024)
    reader.release_asset(release, tag)
    runtime.require(release.get('prerelease') is False, 'stable-release-visibility-refused')
    acquire_tag_readback(runtime, reader, gh, root, tag, commit)
    selected = keep('commit.json', f'git/commits/{commit}', 65536)
    tree_sha = selected.get('tree', {}).get('sha')
    runtime.require(selected.get('sha') == commit and type(tree_sha) is str
                    and reader.PLAN.COMMIT.fullmatch(tree_sha), 'stable-commit-tree-refused')
    tree = keep('tree.json', f'git/trees/{tree_sha}?recursive=1', 4 * 1024 * 1024)
    runtime.require(tree.get('sha') == tree_sha and tree.get('truncated') is False, 'stable-tree-readback-refused')


def acquire_sentinel(runtime, transport, root, pin, run, *, api_token=None):
    """Rebuild the pinned bytes and retain the public attestation for draft-only replay."""
    require = runtime.require
    asset = transport.sentinel_asset_name(pin)
    repo = transport.SENTINEL_REPO
    api = f'https://api.github.com/repos/{repo}'

    def read_json(url, limit):
        request = Request(url, headers={'Accept': 'application/vnd.github+json'})
        try:
            response = urlopen(request, timeout=25)
        except HTTPError as error:
            if not api_token or error.code not in (403, 429):
                raise
            error.close()
            # Limit the repository credential to this original GitHub API request.
            request.add_unredirected_header('Authorization', 'Bearer ' + api_token)
            response = urlopen(request, timeout=25)
        with response:
            data = response.read(limit + 1)
            require(len(data) <= limit, 'sentinel-preview-response-too-large')
            return json.loads(data)

    source_commit, checksum = pin['sourceCommit'], pin['sha256']
    publisher = read_json(f'{api}/actions/runs/{run}', 512 * 1024)
    require(publisher.get('id') == int(run) and publisher.get('head_sha') == source_commit
            and publisher.get('head_repository', {}).get('full_name') == repo
            and publisher.get('head_branch') == 'main' and publisher.get('status') == 'completed'
            and publisher.get('conclusion') == 'success'
            and publisher.get('event') in ('push', 'workflow_dispatch')
            and publisher.get('path', '').partition('@')[0] == '.github/workflows/package.yml'
            and type(publisher.get('run_attempt')) is int and publisher['run_attempt'] > 0,
            'sentinel-preview-publisher-refused')
    invocation = f'https://github.com/{repo}/actions/runs/{run}/attempts/{publisher["run_attempt"]}'
    attestations = read_json(f'{api}/attestations/sha256:{checksum}', 4 * 1024 * 1024)['attestations']
    selected = []
    for entry in attestations:
        bundle = entry['bundle']
        statement = json.loads(b64decode(bundle['dsseEnvelope']['payload'], validate=True))
        if statement.get('predicate', {}).get('runDetails', {}).get('metadata', {}).get('invocationId') == invocation:
            selected.append(bundle)
    # The installed publisher verifier still authenticates the signature, signer and source pin.
    require(len(selected) == 1, 'sentinel-preview-attestation-refused')

    owner = os.geteuid()
    command_prefix = []
    if owner == 0:
        builder = pwd.getpwnam('nobody')
        owner = builder.pw_uid
        command_prefix = ['/usr/bin/setpriv', '--reuid', str(owner), '--regid', str(builder.pw_gid),
                          '--clear-groups', '--no-new-privs', '--']
    # Keep the build outside the protected replay directory. Only the pinned
    # archive bytes and the attestation are copied into the root-owned input.
    with tempfile.TemporaryDirectory(prefix='sentinel-source-', dir=root.parent.parent) as clean:
        directory = Path(clean)
        if command_prefix:
            os.chown(directory, owner, builder.pw_gid)
        env = {'PATH': '/usr/bin:/bin', 'LC_ALL': 'C.UTF-8', 'TMPDIR': str(directory),
               'HOME': str(directory), 'GIT_CONFIG_GLOBAL': '/dev/null',
               'GIT_CONFIG_NOSYSTEM': '1', 'GIT_TERMINAL_PROMPT': '0'}

        def command(*args):
            result = subprocess.run([*command_prefix, *args], env=env, cwd=directory,
                                    capture_output=True, timeout=90, umask=0o077)
            require(result.returncode == 0 and len(result.stdout) <= 65536, 'sentinel-preview-build-refused')
            return result.stdout

        command('/usr/bin/git', 'init', '--quiet')
        command('/usr/bin/git', 'fetch', '--quiet', '--no-tags', '--depth', '1',
                f'https://github.com/{repo}.git', source_commit)
        require(command('/usr/bin/git', 'rev-parse', 'FETCH_HEAD').decode().strip() == source_commit,
                'sentinel-preview-source-refused')
        command('/usr/bin/git', 'checkout', '--quiet', '--detach', source_commit)
        command(sys.executable, '-I', '-B', 'packaging/build_release.py', '--output', str(directory))
        archive = transport.read(directory / asset, transport.SENTINEL_ARCHIVE_LIMIT, owner=owner)
        require(runtime.sha(archive) == checksum, 'sentinel-preview-digest-refused')
    root.mkdir(mode=0o700)
    (root / asset).write_bytes(archive)
    (root / 'pin.json').write_text(json.dumps(pin))
    (root / (asset + '.sigstore.json')).write_text(json.dumps(selected[0]) + '\n')


def released_predecessor(runtime, checkout, source, target):
    """Use the same pinned history boundary as release and installer promotion."""
    if source == target:
        return False

    def run(_git, *args):
        subprocess.run(['/usr/bin/git', '-c', f'safe.directory={checkout}', *args],
                       cwd=checkout, check=True, capture_output=True, timeout=15)

    try:
        runtime.load('orbis-release-watermark').require_ancestor(source, target, run)
    except subprocess.CalledProcessError:
        return False
    return True


def acquire(runtime, environment):
    require = runtime.require
    require(os.getuid() == os.geteuid() == 0
            and environment.get('GITHUB_ACTIONS') == 'true'
            and environment.get('RUNNER_ENVIRONMENT') == 'github-hosted'
            and environment.get('GITHUB_REPOSITORY') == REPO
            and environment.get('GITHUB_REF') == 'refs/heads/main'
            and environment.get('GH_TOKEN')
            and not os.path.lexists(runtime.WORK) and not os.path.lexists(runtime.HOST), 'draft-acquisition-scope-refused')
    commit, drafts = selection(environment)
    checkout = Path(__file__).resolve().parents[3]
    if commit != environment['GITHUB_SHA']:
        history = subprocess.run(['/usr/bin/git', '-c', f'safe.directory={checkout}', 'merge-base',
                                 '--is-ancestor', commit, environment['GITHUB_SHA']],
                                 cwd=checkout, check=False, capture_output=True, timeout=15)
        require(history.returncode == 0, 'draft-source-is-not-harness-ancestor')
    case = environment.get('DRAFT_UPGRADE_CASE')
    public_target = case in (runtime.PUBLIC_DISCOVERY_CASE, runtime.SAME_RUNTIME_PUBLIC)
    staged_target = environment.get('DRAFT_STAGED_TARGET') == 'true'
    staged_source = case in INSTALLED_STATUS_CASES
    sentinel_run = environment.get('DRAFT_SENTINEL_PACKAGE_RUN', '')
    require(not sentinel_run or (not public_target and re.fullmatch(r'[1-9][0-9]{0,19}', sentinel_run)),
            'sentinel-preview-draft-scope-refused')
    publisher_proof = runtime.load('orbis-official-paired-publisher', Path(__file__).parent)
    transport = runtime.load('orbis-official-draft-transport', Path(__file__).parent)
    paired_package = publisher_proof.SENTINEL_PACKAGES.get(sentinel_run)
    if case == LOCAL_RECOVERY_PAIRED:
        require(staged_target and paired_package is not None,
                'paired-publisher-sentinel-preview-refused')
    same_runtime = case in SAME_RUNTIME_CASES
    reader = runtime.load('orbis-release-check')
    boot = runtime.load('install-orbis')
    launcher = runtime.load('orbis-host-upgrade-launcher')

    def gh(*args, limit=1024 * 1024):
        result = subprocess.run(['gh', *args], check=False, capture_output=True, timeout=90)
        require(result.returncode == 0 and len(result.stdout) <= limit, 'draft-acquisition-request-refused')
        return result.stdout

    os.umask(0o077)
    INPUT.mkdir(mode=0o700)
    if environment.get('DRAFT_UPGRADE_CASE') in runtime.DRAFT_STABLE_CASES:
        acquire_stable_readback(runtime, reader, gh)
    pins = []
    for index, (tag, base, run) in enumerate(drafts):
        published_same_runtime = same_runtime and index == (1 if staged_source else 0)
        is_draft = not (public_target and index == 1 or published_same_runtime)
        staged_asset = (staged_target and index == 1) or (staged_source and index == 0)
        run_info = json.loads(gh('api', f'repos/{REPO}/actions/runs/{run}'))
        selected_commit = run_info.get('head_sha') if published_same_runtime else commit
        require(type(selected_commit) is str and re.fullmatch(r'[a-f0-9]{40}', selected_commit),
                'draft-publisher-commit-refused')
        if published_same_runtime:
            require(not staged_source or selected_commit == STATUS_TARGET[2], 'installed-status-target-commit-refused')
            require(run_info.get('head_branch') == 'main' and run_info.get('head_repository', {}).get('full_name') == REPO,
                    'released-source-publisher-refused')
            require(released_predecessor(runtime, checkout, selected_commit, commit),
                    'released-source-is-not-candidate-ancestor')
        if (index == 1 and case == 'public-same-runtime-updates' and '-' in tag
                and environment.get('GITHUB_WORKFLOW_REF') == f'{REPO}/.github/workflows/installer-recovery.yml@refs/heads/main'):
            verifier = runtime.load('orbis-core-publisher', runtime.SCRIPTS.parent / '.github' / 'scripts')
            run_info = verifier.promoted_release(lambda route: gh('api', route), run_info, selected_commit, run)
        elif published_same_runtime and run_info.get('conclusion') == 'failure':
            verifier = runtime.load('orbis-core-publisher', runtime.SCRIPTS.parent / '.github' / 'scripts')
            run_info = verifier.promoted_release(lambda route: gh('api', route, limit=8 * 1024 * 1024),
                                                  run_info, selected_commit, run, stable='-' not in tag, require_public=True)
        elif index == 1 and (staged_asset or public_target) and run_info.get('status') == 'in_progress':
            verifier = runtime.load('orbis-core-publisher', runtime.SCRIPTS.parent / '.github' / 'scripts')
            run_info = verifier.active_publication(lambda route: gh('api', route, limit=8 * 1024 * 1024),
                                                   run_info, selected_commit, run, environment)
        else:
            require((run_info.get('head_sha'), run_info.get('conclusion'), run_info.get('event'),
                     run_info.get('path', '').partition('@')[0])
                    == (selected_commit, 'success', 'workflow_dispatch', '.github/workflows/release.yml'), 'draft-publisher-proof-refused')
        directory = INPUT / tag
        directory.mkdir()
        if staged_asset:
            assets = acquire_staged_target(runtime, reader, gh, directory, tag, run_info, selected_commit, run)
        else:
            require(reader.git_tag_commit(tag) == selected_commit, 'draft-tag-commit-refused')
            release = json.loads(gh('release', 'view', tag, '--repo', REPO, '--json', 'tagName,isDraft,isPrerelease,assets'))
            assets = release['assets']
            require((release['tagName'], release['isDraft'], release['isPrerelease']) == (tag, is_draft, '-' in tag),
                    'draft-asset-metadata-refused')
        limits = runtime.release_asset_limits(assets, base)
        require(is_draft or runtime.QUALIFIED_CORE_MANIFEST in limits, 'public-qualified-manifest-required')
        for item in assets:
            name = item['name']
            require(type(item['size']) is int and 0 < item['size'] <= limits[name]
                    and runtime.DIGEST.fullmatch(item['digest']), 'draft-asset-size-refused')
        if not staged_asset:
            acquire_tag_readback(runtime, reader, gh, directory, tag, selected_commit)
            gh('release', 'download', tag, '--repo', REPO, '--dir', str(directory),
               *(argument for name in sorted(limits) for argument in ('--pattern', name)))
        files = {}
        for item in assets:
            name = item['name']
            path = directory / name
            path.chmod(0o600)
            body = path.read_bytes()
            require(len(body) == item['size'] and 'sha256:' + runtime.sha(body) == item['digest'],
                    'draft-asset-hash-refused')
            files[runtime.CORE_MANIFEST if name == runtime.QUALIFIED_CORE_MANIFEST else name] = body
        manifest = reader.PLAN.validate_manifest(json.loads(files['release-manifest.json']))
        require((manifest['image'], manifest['tag'], manifest['commit'], manifest['runtipiCompatibility'],
                 manifest['installationProtocol'])
                == (runtime.IMAGE, tag, selected_commit, base, 'orbis.installation-state.v1'), 'draft-core-identity-refused')
        identity = launcher.literal(files['install-orbis.py'], 'EXPECTED_RELEASE')
        require(identity == {'tag': tag, 'commit': selected_commit, 'manifestSha256': runtime.sha(files[boot.MANIFEST])},
                'draft-installer-selection-refused')
        custody, closure = boot.verify_source_package(files[boot.MANIFEST], identity, files[boot.ARCHIVE])
        launcher.authenticate_embedded_tree(custody[launcher.GIT_PROOF_FIELD], selected_commit, closure)
        require(custody['releaseManifestSha256'] == runtime.sha(files['release-manifest.json'])
                and boot._render_installer('release', identity, closure['scripts/install-orbis.py']) == files['install-orbis.py'],
                'draft-source-custody-refused')
        if index == (0 if staged_source else 1) and sentinel_run:
            component = runtime.load('orbis-host-upgrade-target')
            pin = component.sentinel_identity(closure['scripts/orbis-sentinel-install.py'])['release']
            if case == LOCAL_RECOVERY_PAIRED:
                require(pin == paired_package, 'paired-publisher-sentinel-preview-refused')
            acquire_sentinel(runtime, transport, INPUT / 'sentinel', pin, sentinel_run, api_token=environment['GH_TOKEN'])
        digest = manifest['digest']
        token = reader.read_json(f'{reader.GHCR}/token?scope=repository:{REPO}:pull&service=ghcr.io', 16384)['token']
        body, headers = reader.read_url(f'{reader.GHCR}/v2/{REPO}/manifests/{digest}', 1024 * 1024,
            {'Accept': ', '.join(sorted(reader.INDEX_TYPES)), 'Authorization': 'Bearer ' + token})
        indexed = next((value for name, value in headers.items() if name.lower() == 'docker-content-digest'), None)
        require(reader.verify_index(body, indexed, digest) == ['linux/amd64', 'linux/arm64'],
                'draft-registry-index-refused')
        # The public API response is a deliberately synthetic fixture. The
        # registry, commit lookup, all asset bodies and installer stay authentic.
        (directory / 'metadata.json').write_text(json.dumps({'tag_name': tag, 'draft': False, 'prerelease': '-' in tag,
            'assets': [{'name': item['name'], 'size': item['size'], 'digest': item['digest'],
                'browser_download_url': f'https://github.com/{REPO}/releases/download/{tag}/{item["name"]}'}
                for item in assets]}))
        pins.append((tag, selected_commit, digest, base, run))
        paired_bundle = None
        if index == 1 and case == LOCAL_RECOVERY_PAIRED:
            paired_bundle = publisher_proof.acquire(runtime, INPUT / 'paired-publisher', gh, assets, pins[-1],
                                                    run_info['run_attempt'])
        if boot.requires_release_publisher(tag) and not (public_target and index == 1):
            # The isolated installer still verifies this detached signature and
            # gets its trust roots independently. Do not give it acquisition credentials.
            bundle = paired_bundle if paired_bundle is not None else publisher_proof.fetch_bundle(
                runtime, gh, assets, pins[-1], run_info['run_attempt'])
            body = json.dumps({'attestations': [{'bundle': json.loads(bundle)}]}, separators=(',', ':')).encode()
            require(0 < len(body) <= transport.CORE_PUBLISHER_LIMIT, 'draft-core-publisher-response-refused')
            with (directory / transport.CORE_PUBLISHER_RESPONSE).open('xb') as output:
                output.write(body)
    # Keep the target off the replay map so the installed Core and Host must
    # resolve the real public release during the post-publication proof.
    (INPUT / 'tags.json').write_text(json.dumps([item[0] for item in (pins[:1] if public_target else pins)]))
    (INPUT / 'pins.json').write_text(json.dumps(pins))


def pins(transport):
    commit, drafts = selection(os.environ)
    directory = transport.private_directory(INPUT)
    pins = json.loads(transport.read(directory / 'pins.json', 4096))
    transport.require(type(pins) is list and len(pins) == len(drafts))
    case = os.environ.get('DRAFT_UPGRADE_CASE')
    same_runtime = case in SAME_RUNTIME_CASES
    for index, (item, (tag, base, run)) in enumerate(zip(pins, drafts, strict=True)):
        transport.require(type(item) is list and len(item) == 5 and item[0] == tag
                          and item[3:] == [base, run] and type(item[2]) is str
                          and re.fullmatch(r'sha256:[a-f0-9]{64}', item[2]))
        source = item[1]
        if case in INSTALLED_STATUS_CASES and index == 1:
            transport.require(source == STATUS_TARGET[2])
        elif same_runtime and case not in INSTALLED_STATUS_CASES and index == 0:
            transport.require(type(source) is str and re.fullmatch(r'[a-f0-9]{40}', source) and source != commit)
        else:
            transport.require(source == commit)
    return tuple(tuple(item) for item in pins)
