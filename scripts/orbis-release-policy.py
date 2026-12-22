#!/usr/bin/env python3
"""Shared release channel, downgrade and publisher verification policy."""

from contextlib import contextmanager
from datetime import datetime, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile


MAX_SAFE_INTEGER = 9_007_199_254_740_991
CORE_MANIFEST = "release-manifest.json"
QUALIFIED_CORE_MANIFEST = "qualified-release-manifest.json"
QUALIFIED_CORE_BASE = "4.12.0"
VERSION = re.compile(r"^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-(beta|rc)\.(0|[1-9][0-9]*))?$")
PRERELEASE_RANK = {"beta": 0, "rc": 1, None: 2}


def parse_version(value: object) -> dict[str, object] | None:
    if not isinstance(value, str) or len(value) > 80:
        return None
    match = VERSION.fullmatch(value)
    if not match:
        return None
    numbers = [int(match.group(index)) for index in (1, 2, 3)]
    iteration = int(match.group(5)) if match.group(5) is not None else None
    if any(number > MAX_SAFE_INTEGER for number in numbers) or (iteration is not None and iteration > MAX_SAFE_INTEGER):
        return None
    return {
        "base": ".".join(str(number) for number in numbers),
        "numbers": numbers,
        "prerelease": match.group(4),
        "iteration": iteration,
    }


def parse_published_tag(tag: object) -> dict[str, object] | None:
    return parse_version(tag) if isinstance(tag, str) and tag.startswith("v") else None


def is_published_release_tag(tag: object) -> bool:
    return parse_published_tag(tag) is not None


def ota_minimum(target, minimum=None):
    # Sentinel dev.65 requires the original v1 manifest until a signed Sentinel accepts minimumOtaVersion.
    if minimum is not None:
        return minimum
    return {"v0.9.14": "v0.9.13", "v0.9.15-beta.1": "v0.9.14"}.get(target)


def installer_required(installed, target, minimum=None):
    if version_order(target, installed, published=True) != 1:
        return False
    minimum = ota_minimum(target, minimum)
    return (parse_published_tag(target)["numbers"][0] != parse_published_tag(installed)["numbers"][0]
            or (minimum is not None and version_order(installed, minimum, published=True) not in (0, 1)))


def display_version(parsed: dict[str, object] | None) -> str:
    if parsed is None:
        return "version unavailable"
    stage, iteration = parsed['prerelease'], parsed['iteration']
    if stage is None:
        return str(parsed['base'])
    if stage == 'rc':
        return f"{parsed['base']} GC" + ("" if iteration == 1 else f".{iteration}")
    return f"{parsed['base']} {stage} {iteration}"


def is_stable_release_tag(tag: object) -> bool:
    parsed = parse_published_tag(tag)
    return parsed is not None and parsed["prerelease"] is None


def release_allowed_on_channel(tag: object, channel: object) -> bool:
    parsed = parse_published_tag(tag)
    return parsed is not None and (channel == "nightly" or (channel == "stable" and parsed["prerelease"] is None))


def version_order(first: object, second: object, *, published=False) -> int | None:
    parse = parse_published_tag if published else parse_version
    a, b = parse(first), parse(second)
    if a is None or b is None:
        return None
    for left, right in zip(a["numbers"], b["numbers"]):
        if left != right:
            return -1 if left < right else 1
    a_stage = a["prerelease"]
    b_stage = b["prerelease"]
    stage_delta = PRERELEASE_RANK[a_stage] - PRERELEASE_RANK[b_stage]
    if stage_delta:
        return -1 if stage_delta < 0 else 1
    a_iteration = a["iteration"] or 0
    b_iteration = b["iteration"] or 0
    return (a_iteration > b_iteration) - (a_iteration < b_iteration)


def downgrade_allowed_on_channel(target: object, installed: object, channel: object) -> bool:
    if not release_allowed_on_channel(target, channel):
        return False
    current = parse_version(installed)
    candidate = parse_version(target)
    if current is None or candidate is None or version_order(target, installed) != -1:
        return False
    if candidate["numbers"] < [0, 9, 14] <= current["numbers"]:
        return False
    return candidate["prerelease"] is None or (channel == "nightly" and candidate["base"] == current["base"])


REPOSITORY = 'twentylines/orbis'
REPOSITORY_ID, OWNER_ID = '1419897175', '46835486'
WORKFLOW = REPOSITORY + '/.github/workflows/release.yml'
REF = 'refs/heads/main'
ISSUER = 'https://token.actions.githubusercontent.com'
PREDICATE = 'https://slsa.dev/provenance/v1'
PREFIX = 'https://github.com/' + REPOSITORY
ASSET_NAMES = {'install-orbis.py', 'orbis-installer-manifest.json', 'orbis-installer.tar.gz'}
MANIFESTS = {'release-manifest.json', 'qualified-release-manifest.json'}
COMMIT = re.compile(r'[a-f0-9]{40}')
RUN_ID = re.compile(r'[1-9][0-9]{0,17}')



def verify_claims(records, expected, commit, run, attempt, *, now, maximum_age):
    if not isinstance(records, list) or len(records) != 1:
        raise ValueError('Expected one verified Core release attestation.')
    verified = records[0]['verificationResult']
    certificate = verified['signature']['certificate']
    if run is None and attempt is None:
        identity = re.fullmatch(re.escape(PREFIX) + r'/actions/runs/([1-9][0-9]{0,17})/attempts/([1-9][0-9]{0,17})',
                                certificate.get('runInvocationURI', ''))
        if identity is None:
            raise ValueError('Unknown publisher invocation.')
        run, attempt = identity.groups()
    workflow_uri = 'https://github.com/' + WORKFLOW + '@' + REF
    required = {
        'issuer': ISSUER, 'sourceRepositoryURI': PREFIX, 'sourceRepositoryIdentifier': REPOSITORY_ID,
        'sourceRepositoryOwnerIdentifier': OWNER_ID, 'sourceRepositoryDigest': commit, 'sourceRepositoryRef': REF,
        'buildSignerURI': workflow_uri, 'buildConfigURI': workflow_uri, 'buildSignerDigest': commit,
        'buildConfigDigest': commit, 'runnerEnvironment': 'github-hosted', 'buildTrigger': 'workflow_dispatch',
        'runInvocationURI': f'{PREFIX}/actions/runs/{run}/attempts/{attempt}',
    }
    if any(certificate.get(key) != value for key, value in required.items()):
        raise ValueError('Attestation does not match the fixed Core publisher.')
    statement = verified['statement']
    if statement['_type'] != 'https://in-toto.io/Statement/v1' or statement['predicateType'] != PREDICATE:
        raise ValueError('Unexpected Core attestation statement.')
    signed = statement['subject']
    if len(signed) != len(expected) or {item['name']: item['digest'] for item in signed} != expected:
        raise ValueError('Attestation does not cover the exact Core release assets.')
    times = [datetime.fromisoformat(item['timestamp'].replace('Z', '+00:00')) for item in verified['verifiedTimestamps']
             if item.get('type') == 'Tlog']
    if not any(stamped.tzinfo is not None and -120 <= (now - stamped).total_seconds()
               and (maximum_age is None or (now - stamped).total_seconds() <= maximum_age) for stamped in times):
        raise ValueError('Attestation timestamp is outside the approved publishing window.')




def verifier_environment(work):
    work = Path(work)
    return {
        'PATH': os.defpath, 'HOME': str(work), 'TMPDIR': str(work), 'GH_HOST': 'github.com',
        'XDG_CACHE_HOME': str(work / 'cache'), 'XDG_STATE_HOME': str(work / 'state'),
        'XDG_DATA_HOME': str(work / 'data'), 'XDG_CONFIG_HOME': str(work / 'config'),
        'GH_CONFIG_DIR': str(work / 'config'),
        'GH_PROMPT_DISABLED': '1', 'GH_NO_UPDATE_NOTIFIER': '1', 'GH_NO_EXTENSION_UPDATE_NOTIFIER': '1',
    }


def release_verification_args(verifier, manifest, commit, source):
    return [str(verifier), 'attestation', 'verify', str(manifest), *source, '--repo', REPOSITORY,
            '--signer-workflow', WORKFLOW, '--source-digest', commit, '--signer-digest', commit,
            '--source-ref', REF, '--cert-oidc-issuer', ISSUER, '--predicate-type', PREDICATE,
            '--deny-self-hosted-runners', '--format', 'json']


def run_verifier(command, work, *, maximum=2 * 1024 * 1024, environment=None):
    with tempfile.TemporaryFile(dir=work) as output:
        subprocess.run(command, env=environment if environment is not None else verifier_environment(work),
                       cwd=work, stdout=output, stderr=subprocess.DEVNULL, stdin=subprocess.DEVNULL,
                       check=True, timeout=60)
        output.seek(0)
        result = output.read(maximum + 1)
    if not 0 < len(result) <= maximum:
        raise ValueError('Verification output exceeded its limit or was empty.')
    return result


FIRST_SIGNED_RELEASE = 'v0.9.14-beta.1'
BUNDLE_LIMIT = 4 * 1024 * 1024
ROOT_LIMIT = 1024 * 1024


class PublisherVerificationError(ValueError):
    """A bounded error safe to show without copying verifier output."""


@contextmanager
def _publisher_step(message):
    try:
        yield
    except (AttributeError, KeyError, OSError, TypeError, ValueError, subprocess.SubprocessError):
        raise PublisherVerificationError(message) from None


def require_signature(tag, version_order):
    order = version_order(tag, FIRST_SIGNED_RELEASE)
    if order is None:
        raise ValueError('Unknown release version for Core publisher verification.')
    return order >= 0


def _json_line_bundles(response):
    records = json.loads(response)['attestations']
    if not isinstance(records, list) or not 1 <= len(records) <= 10:
        raise ValueError('Core release publisher proof is unavailable.')
    bundles = [item.get('bundle') for item in records]
    if any(not isinstance(item, dict) or not item for item in bundles):
        raise ValueError('Core release publisher proof is invalid.')
    body = b''.join((json.dumps(item, separators=(',', ':'), allow_nan=False) + '\n').encode() for item in bundles)
    if len(body) > BUNDLE_LIMIT:
        raise ValueError('Core release publisher proof exceeded its limit.')
    return body


def _trusted_roots(verifier, work):
    result = run_verifier([str(verifier), 'attestation', 'trusted-root'], work, maximum=ROOT_LIMIT)
    roots = [json.loads(line) for line in result.splitlines() if line.strip()]
    if not 1 <= len(roots) <= 4 or not any(isinstance(root, dict) and root.get('tlogs') for root in roots):
        raise ValueError('Sigstore public transparency trust is unavailable.')
    return result


def _write_proof(path, body):
    descriptor = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
    with os.fdopen(descriptor, 'wb') as stream:
        stream.write(body)
        stream.flush()
        os.fsync(stream.fileno())


def verify_retained(work, verifier, assets, commit, *, now=None):
    if not COMMIT.fullmatch(commit) or assets.keys() != (ASSET_NAMES | {'release-manifest.json'}):
        raise ValueError('Unexpected verified Core target identity.')
    manifest = work / 'release-manifest.json'
    if manifest.read_bytes() != assets['release-manifest.json']:
        raise ValueError('The retained Core manifest changed.')
    roots = work / 'trust-root.jsonl'
    bundle = work / 'attestations.jsonl'
    args = release_verification_args(verifier, manifest, commit,
                                     ['--bundle', str(bundle), '--custom-trusted-root', str(roots)])
    records = json.loads(run_verifier(args, work))
    if not isinstance(records, list) or not 1 <= len(records) <= 10:
        raise ValueError('Core publisher verification returned no valid proof.')
    expected = {name: {'sha256': hashlib.sha256(body).hexdigest()} for name, body in assets.items()}
    for record in records:
        for name in MANIFESTS:
            wanted = {key: value for key, value in expected.items() if key != 'release-manifest.json'}
            wanted[name] = expected['release-manifest.json']
            try:
                verify_claims([record], wanted, commit, None, None, now=now or datetime.now(timezone.utc), maximum_age=None)
            except (KeyError, TypeError, ValueError):
                continue
            return
    raise ValueError('The authenticated Core publisher did not attest to these exact assets.')


def prepare_proof(work, verifier, fetch, assets, commit):
    manifest = assets['release-manifest.json']
    digest = hashlib.sha256(manifest).hexdigest()
    url = f'https://api.github.com/repos/{REPOSITORY}/attestations/sha256:{digest}?per_page=10'
    with _publisher_step('The signed release proof could not be downloaded or read.'):
        bundle = _json_line_bundles(fetch(url, BUNDLE_LIMIT))
    with _publisher_step('The public signing trust could not be verified.'):
        roots = _trusted_roots(verifier, work)
    with _publisher_step('The signed release proof could not be retained.'):
        for name, body in {'attestations.jsonl': bundle, 'trust-root.jsonl': roots, 'release-manifest.json': manifest}.items():
            _write_proof(work / name, body)
    with _publisher_step('The release assets did not pass signature verification.'):
        verify_retained(work, verifier, assets, commit)


def prepare_component_proof(work, cache, bootstrap, fetch, assets, commit):
    with bootstrap.Directory(work, private=True) as directory:
        for name in ('toolkit', 'inputs', 'tmp', 'cache', 'config', 'state', 'data'):
            directory.mkdir(name)
        with _publisher_step('The pinned release verifier could not be prepared.'):
            verifier, files = bootstrap._prepare_verifier(work, cache)
            bootstrap._check_files(files)
        prepare_proof(work, verifier, fetch, assets, commit)
        with _publisher_step('The release verifier files changed during verification.'):
            bootstrap._check_files(files)
            directory.check()
