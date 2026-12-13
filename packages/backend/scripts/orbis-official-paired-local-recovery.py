"""Read-only native Sentinel sign-in checks for the signed disposable rehearsal."""

import base64
from dataclasses import dataclass, field
import hashlib
import http.client
from http.cookies import CookieError, SimpleCookie
import json
import os
from pathlib import Path
import re
import socket
import ssl
import stat

ORIGIN = 'https://localhost:9443'
HOST = 'localhost:9443'
PAGE = '/sentinel/recovery/'
API = PAGE + 'api/v1'
COOKIE = '__Host-orbis-sentinel-'
ROOT_STATE = Path('/var/lib/orbis-sentinel/recovery')
CASE = 'local-recovery-paired-install'
STAGED_ASSETS = {'core': 'qualified-release-manifest.json', 'launcher': 'install-orbis.py',
                 'manifest': 'orbis-installer-manifest.json', 'archive': 'orbis-installer.tar.gz'}
MAX_BODY = 32 * 1024
TOKEN = re.compile(r'[A-Za-z0-9_-]{43}')
HASH = re.compile(r'[a-f0-9]{64}')
VERSION = re.compile(r'[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?')
STATES = {'unknown', 'healthy', 'unavailable', 'updating', 'recovering'}


def _sha(body):
    return hashlib.sha256(body).hexdigest()


def _exact(value, keys):
    return type(value) is dict and value.keys() == keys


def _matches(pattern, value):
    return type(value) is str and pattern.fullmatch(value) is not None


def _token(value):
    if not _matches(TOKEN, value):
        return False
    return base64.urlsafe_b64encode(base64.urlsafe_b64decode(value + '=')).decode().rstrip('=') == value


def _key(value):
    return type(value) is str and value.startswith('orbis-recovery-') and _token(value[15:])


def _json(body):
    def unique(items):
        result = dict(items)
        if len(result) != len(items):
            raise ValueError('Ambiguous JSON')
        return result

    return json.loads(body, object_pairs_hook=unique)


def _response_cookies(runtime, values, *, active, cleared=()):
    decoded = {}
    for value in values:
        cookie = SimpleCookie()
        cookie.load(value)
        runtime.require(len(cookie) == 1, 'paired-local-recovery-cookie-refused')
        name, item = next(iter(cookie.items()))
        suffix = name.removeprefix(COOKIE)
        keep = suffix in active
        runtime.require(name == COOKIE + suffix and suffix in (*active, *cleared) and suffix not in decoded
                        and item['secure'] is True and item['path'] == '/' and item['samesite'] == 'Strict'
                        and not item['domain'] and bool(item['httponly']) == (suffix != 'csrf')
                        and item['max-age'] == ('3600' if keep else '0')
                        and (_token(item.value) if keep else item.value == ''),
                        'paired-local-recovery-cookie-refused')
        decoded[suffix] = item.value
    runtime.require(decoded.keys() == set((*active, *cleared)), 'paired-local-recovery-cookie-refused')
    return {name: decoded[name] for name in active}


@dataclass(repr=False)
class _Response:
    status: int
    values: list = field(repr=False)
    body: bytes = field(repr=False)
    leaf: str


def _request(runtime, context, method, path, *, jar, data=None, csrf=None, expected_leaf=None):
    body = json.dumps(data, separators=(',', ':')).encode() if data is not None else b''
    headers = [f'{method} {path} HTTP/1.1', f'Host: {HOST}', 'Connection: close']
    if jar:
        headers.append('Cookie: ' + '; '.join(f'{COOKIE}{name}={value}' for name, value in jar.items()))
    if data is not None:
        headers.extend((f'Origin: {ORIGIN}', 'Content-Type: application/json', f'Content-Length: {len(body)}'))
    if csrf is not None:
        headers.append(f'X-Orbis-Sentinel-CSRF: {csrf}')
    with socket.create_connection(('127.0.0.1', 9443), timeout=6) as raw:
        with context.wrap_socket(raw, server_hostname='localhost') as wire:
            certificate = wire.getpeercert(binary_form=True)
            runtime.require(certificate, 'paired-local-recovery-certificate-refused')
            leaf = _sha(certificate)
            runtime.require(expected_leaf is None or leaf == expected_leaf,
                            'paired-local-recovery-certificate-refused')
            wire.sendall(('\r\n'.join(headers) + '\r\n\r\n').encode('ascii') + body)
            response = http.client.HTTPResponse(wire)
            try:
                response.begin()
                lengths = response.headers.get_all('Content-Length', [])
                runtime.require(len(lengths) == 1 and re.fullmatch(r'[0-9]{1,5}', lengths[0])
                                and int(lengths[0]) <= MAX_BODY and not response.chunked
                                and response.getheader('Cache-Control') == 'no-store'
                                and response.getheader('Content-Encoding') is None
                                and response.getheader('Location') is None,
                                'paired-local-recovery-framing-refused')
                reply = response.read(MAX_BODY + 1)
                kind = 'text/html' if path == PAGE else 'application/json'
                runtime.require(len(reply) == int(lengths[0])
                                and response.headers.get_content_type() == kind,
                                'paired-local-recovery-framing-refused')
                return _Response(response.status, response.headers.get_all('Set-Cookie', []), reply, leaf)
            finally:
                response.close()


def verify_native_sign_in(runtime, ca_pem, recovery_key, *, sentinel_version, expected_leaf=None):
    """Sign in and revoke the resulting session. Return only the verified TLS leaf digest."""
    runtime.require(_key(recovery_key) and _matches(VERSION, sentinel_version)
                    and (expected_leaf is None or _matches(HASH, expected_leaf)),
                    'paired-local-recovery-fixture-input-refused')
    try:
        # Trust only the exported localhost CA for this proof, with hostname checking enabled.
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.load_verify_locations(cadata=ca_pem)
        jar, leaf = {}, expected_leaf

        def request(method, path, status, *, data=None, csrf=None, active=(), cleared=(), allow_omitted_clears=False):
            nonlocal leaf
            reply = _request(runtime, context, method, path, jar=jar, data=data, csrf=csrf, expected_leaf=leaf)
            runtime.require(reply.status == status and (leaf is None or reply.leaf == leaf),
                            'paired-local-recovery-response-refused')
            leaf = reply.leaf
            if allow_omitted_clears and not jar and len(reply.values) == len(active):
                # The public edge forwards the binding alone when this browser has no session.
                cleared = ()
            jar.update(_response_cookies(runtime, reply.values, active=active, cleared=cleared))
            for name in cleared:
                jar.pop(name, None)
            return reply.body if path == PAGE else _json(reply.body)

        page = request('GET', PAGE, 200, active=('binding',), cleared=('session', 'csrf'),
                       allow_omitted_clears=True)
        runtime.require(b'/sentinel/recovery-assets/recovery.js' in page, 'paired-local-recovery-page-refused')
        request('GET', API + '/status', 401)
        options = request('GET', API + '/options', 200)
        runtime.require(_exact(options, {'password', 'recoveryKey', 'passkey', 'totp'})
                        and options['recoveryKey'] is True, 'paired-local-recovery-enrollment-refused')
        challenge = request('POST', API + '/challenge', 200, data={'method': 'recovery-key'})
        runtime.require(_exact(challenge, {'challenge', 'expiresAtMs'}) and _token(challenge['challenge'])
                        and type(challenge['expiresAtMs']) is int and challenge['expiresAtMs'] > 0,
                        'paired-local-recovery-challenge-refused')
        try:
            login = request('POST', API + '/login', 200,
                            data={'challenge': challenge['challenge'], 'credentials': {
                                'method': 'recovery-key', 'recoveryKey': recovery_key}},
                            active=('session', 'csrf'))
            runtime.require(login == {'authenticated': True}, 'paired-local-recovery-login-refused')
            reply = request('GET', API + '/session', 200)
            runtime.require(_exact(reply, {'authenticated', 'method', 'expiresAtMs'})
                            and reply['authenticated'] is True and reply['method'] == 'recovery-key'
                            and type(reply['expiresAtMs']) is int and reply['expiresAtMs'] > 0,
                            'paired-local-recovery-session-refused')
            status = request('GET', API + '/status', 200)
            runtime.require(_exact(status, {'schema', 'protocolVersion', 'components'})
                            and status['schema'] == 'orbis-sentinel.status.v1'
                            and type(status['protocolVersion']) is int and status['protocolVersion'] == 1
                            and _exact(status['components'], {'orbis', 'sentinel'}),
                            'paired-local-recovery-status-refused')
            for component in status['components'].values():
                runtime.require(_exact(component, {'installedVersion', 'availableVersion', 'state'})
                                and component['state'] in STATES
                                and all(component[name] is None or _matches(VERSION, component[name])
                                        for name in ('installedVersion', 'availableVersion')),
                                'paired-local-recovery-status-refused')
            runtime.require(status['components']['sentinel']['installedVersion'] == sentinel_version,
                            'paired-local-recovery-status-refused')
        finally:
            if 'session' in jar and 'csrf' in jar:
                previous_session = jar['session']
                reply = request('POST', API + '/logout', 200, data={}, csrf=jar['csrf'],
                                active=('binding',), cleared=('session', 'csrf'))
                runtime.require(reply == {'authenticated': False}, 'paired-local-recovery-logout-refused')

        # Re-send the old cookie once to establish server-side revocation.
        jar['session'] = previous_session
        reply = request('GET', API + '/session', 200, cleared=('session', 'csrf'))
        runtime.require(reply == {'authenticated': False}, 'paired-local-recovery-logout-refused')
        request('GET', API + '/status', 401)
        return leaf
    except runtime.Refused:
        raise
    except (OSError, ValueError, TypeError, UnicodeError, CookieError, http.client.HTTPException):
        raise runtime.Refused('paired-local-recovery-https-refused') from None


def _protected_file(runtime, path, maximum):
    runtime.require(path.is_absolute() and path.resolve(strict=True) == path,
                    'paired-local-recovery-private-file-refused')
    for parent in path.parents:
        info = parent.stat()
        runtime.require(info.st_uid == 0 and not info.st_mode & 0o022,
                        'paired-local-recovery-private-file-refused')
    runtime.require(stat.S_IMODE(path.parent.stat().st_mode) == 0o700,
                    'paired-local-recovery-private-file-refused')
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
    with os.fdopen(os.open(path, flags), 'rb') as handle:
        before = os.fstat(handle.fileno())
        runtime.require(stat.S_ISREG(before.st_mode) and before.st_uid == 0 and before.st_nlink == 1
                        and stat.S_IMODE(before.st_mode) == 0o600 and 0 < before.st_size <= maximum,
                        'paired-local-recovery-private-file-refused')
        body = handle.read(maximum + 1)
        def identity(value):
            return (value.st_dev, value.st_ino, value.st_mode, value.st_uid, value.st_nlink,
                    value.st_size, value.st_mtime_ns, value.st_ctime_ns)
        runtime.require(len(body) == before.st_size and identity(os.fstat(handle.fileno())) == identity(before)
                        and identity(path.lstat()) == identity(before),
                        'paired-local-recovery-private-file-refused')
        return body


def _paired_publication(runtime, target, release, expected_assets):
    runtime.require(_exact(release, {'phase', 'operationId', 'publicationSha256'})
                    and release['phase'] == 'paired-published' and _matches(HASH, release['operationId'])
                    and _matches(HASH, release['publicationSha256']), 'paired-local-recovery-publication-refused')
    operation = release['operationId']
    directory = ROOT_STATE / 'bootstrap' / operation
    proof = _json(_protected_file(runtime, directory / 'paired-publication.json', 16384))
    runtime.require(_exact(proof, {'schema', 'planSha256', 'ready', 'published'})
                    and proof['schema'] == 'orbis.sentinel-bootstrap-publication-proof.v1',
                    'paired-local-recovery-publication-refused')
    published = proof['published']
    runtime.require(type(published) is dict and published.get('schema') == 'orbis.sentinel-bootstrap-published.v1'
                    and published.get('operationId') == operation
                    and _sha(json.dumps(published, sort_keys=True, separators=(',', ':')).encode())
                        == release['publicationSha256'], 'paired-local-recovery-publication-refused')
    plan_body = _protected_file(runtime, directory / 'plan.json', 16384)
    review_body = _protected_file(runtime, directory / 'review-plan.json', 65536)
    plan, review = _json(plan_body), _json(review_body)
    publisher = review['publisher']
    runtime.require(_sha(plan_body) == proof['planSha256'] and plan['reviewSha256'] == _sha(review_body)
                    and plan['operationId'] == operation and review['operationId'] == operation
                    and review['origin'] == ORIGIN and review['root'] == str(runtime.ROOT) and review['context'] == 'default'
                    and review['installationId'] == published['installationId']
                    and _exact(publisher, {'operationId', 'receiptSha256'})
                    and all(_matches(HASH, value) for value in publisher.values()),
                    'paired-local-recovery-publication-refused')
    receipt_path = ROOT_STATE.parent / 'source-publication' / publisher['operationId'] / 'receipt.json'
    body = _protected_file(runtime, receipt_path, 1024 * 1024)
    receipt = _json(body)
    complete = _json(_protected_file(runtime, receipt_path.parent / 'complete.json', 4096))
    runtime.require(complete == {'schema': 'orbis.host-source-staged-complete.v1',
                                 'operationId': publisher['operationId'], 'planSha256': receipt['planSha256'],
                                 'receiptSha256': publisher['receiptSha256']},
                    'paired-local-recovery-publication-refused')
    core = receipt['associatedCore']
    staged_assets = receipt['staged']['assets']
    runtime.require(set(staged_assets) == STAGED_ASSETS.keys()
                    and all(expected_assets[name] == 'sha256:' + staged_assets[part]['sha256']
                            for part, name in STAGED_ASSETS.items())
                    and _sha(body) == publisher['receiptSha256']
                    and receipt['schema'] == 'orbis.host-source-staged-receipt.v1'
                    and receipt['policy'] == 'orbis.attested-staged-installer.v1'
                    and receipt['staged']['run'] == str(target[4])
                    and (core['tag'], core['commit'], core['digest']) == target[:3],
                    'paired-local-recovery-publication-refused')


def verify_outage(runtime, local_recovery, target, generation, *, key_file, operator_session, paired_release, result):
    """Adapt the existing disposable outage guard after verifying an exact paired baseline."""
    expected_assets = result.get('draftAssetDigests', {}).get(target[0], {})
    runs = result.get('draftPublisherRuns')
    runtime.require(os.environ.get('GITHUB_ACTIONS') == 'true' and os.environ.get('RUNNER_ENVIRONMENT') == 'github-hosted'
                    and os.environ.get('GITHUB_REPOSITORY') == runtime.REPO
                    and os.environ.get('DRAFT_UPGRADE_CASE') == CASE and os.environ.get('DRAFT_STAGED_TARGET') == 'true'
                    and runtime.ROOT == runtime.WORK / 'server'
                    and result.get('draftRehearsal') == CASE and result.get('draftStagedTarget') is True
                    and result.get('draftTargetDigest') == target[2] and _matches(HASH, generation)
                    and type(runs) is list and runs[-1:] == [target[4]]
                    and type(expected_assets) is dict and expected_assets.keys() == set(STAGED_ASSETS.values()),
                    'paired-local-recovery-rehearsal-scope-refused')
    try:
        runtime.require(key_file.is_relative_to(runtime.WORK) and not key_file.is_relative_to(runtime.ROOT),
                        'paired-local-recovery-fixture-input-refused')
        _paired_publication(runtime, target, paired_release, expected_assets)
        runtime.build(operator_session, target)
        runtime.require(runtime.check_host(target)['job'] is None, 'paired-local-recovery-baseline-refused')
        access, _ = runtime.http('GET', '/api/system/sentinel/recovery-access', cookie=operator_session)
        runtime.require(access == {'state': 'configured', 'portalUrl': ORIGIN + PAGE, 'unitState': 'active',
                                   'enrollment': 'activated'}, 'paired-local-recovery-baseline-refused')
        recovery_key = _protected_file(runtime, key_file, 128).decode('ascii').removesuffix('\n')
        runtime.require(_key(recovery_key), 'paired-local-recovery-fixture-input-refused')
        version = runtime.sentinel_pin(target)['version']
    except runtime.Refused:
        raise
    except (OSError, ValueError, KeyError, TypeError):
        raise runtime.Refused('paired-local-recovery-baseline-refused') from None

    pinned_leaf = None

    def probe(ca):
        nonlocal pinned_leaf
        pinned_leaf = verify_native_sign_in(runtime, ca, recovery_key, sentinel_version=version, expected_leaf=pinned_leaf)
        return pinned_leaf

    local_recovery.verify_paired_transport(runtime, generation, result, probe)
    local_recovery.wait_for_restored_controller(runtime, result)
    runtime.require(runtime.check_host(target)['job'] is None, 'paired-local-recovery-restoration-refused')
    result['localRecoveryPairedSignInVerified'] = True
