#!/usr/bin/env python3
"""Inspect local release bytes before any registry or release upload."""

import argparse
import base64
import gzip
import multiprocessing
from concurrent.futures import ProcessPoolExecutor
import hashlib
import importlib.util
import io
import json
import math
import os
import posixpath
import re
import subprocess
import tarfile
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
import zlib
from pathlib import Path


INDEX = 'application/vnd.oci.image.index.v1+json'
MANIFEST = 'application/vnd.oci.image.manifest.v1+json'
CONFIG = 'application/vnd.oci.image.config.v1+json'
LAYERS = {'application/vnd.oci.image.layer.v1.tar': False, 'application/vnd.oci.image.layer.v1.tar+gzip': True}
ATTESTATION = 'application/vnd.in-toto+json'
DIGEST = re.compile(r'sha256:[a-f0-9]{64}')
RELEASE_TAG = re.compile(r'v\d+\.\d+\.\d+(?:-(?:beta|rc)\.\d+)?')
STABLE_DRAFT_WORKFLOW = 'twentylines/orbis/.github/workflows/release.yml@refs/heads/main'
PRIVATE_NAMES = {'agents.md', 'claude.md', 'handoff.md', 'acceptance.md', 'progress.md', '.netrc', '.npmrc'}
PRIVATE_PARTS = {'.orbis-private', '.ssh', '.aws', '.gnupg', '.git'}
RUNTIME_HIDDEN_DIRECTORIES = {'.bin', '.well-known'}
# The pinned public Node image contains this empty npm placeholder.
PUBLIC_EMPTY_FILES = {'usr/local/lib/node_modules/npm/.npmrc'}
KEY_SUFFIXES = {'.key', '.p12', '.pfx', '.jks', '.keystore'}
TRUST_ROOTS = ('etc/ssl/', 'etc/pki/', 'usr/share/ca-certificates/', 'usr/local/share/ca-certificates/')
# Reproducible Compose executable digests from packages/backend/scripts/build-compose.sh.
PUBLIC_BUILD_PATHS = {
    'usr/local/bin/docker-compose': {
        '18ae0873ed87b2049589cc56cd234158da71266f4b2fea36396b0bd183cee8b8',
        '383ee29a4eb1ed1ca38b34933fb0fd3fe14a36643fe5b2feb0034d7c9704f4f4',
    },
    # Exact executables from the immutable official Node index used by Dockerfile.
    # registry-1.docker.io/v2/library/node/manifests/sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400
    'usr/local/bin/node': {
        '95f10abeb6dfff92d41a7decd51fe75f3eb4f57ced46ed4bb43625c70b17b4d7',
        '9c5a4440af7ce2e79b6628844e73f08f064d6eda2c6cb4f870141eb269c744cf',
    },
}
# Alpine's compatibility certificate aliases refer to the public CA bundle.
# github.com/alpinelinux/aports/tree/master/main/ca-certificates
PUBLIC_CERTIFICATE_LINKS = {'etc/ssl1.1/cert.pem': '/etc/ssl/cert.pem'}

# Public APK version/cache markers, not authentication secrets.
# github.com/alpinelinux/apk-tools/blob/v3.0.11/src/app_upgrade.c
# Exact executables from Alpine 3.25.1 and signed 3.25 apk-tools upgrades.
PUBLIC_APK_FILES = {'sbin/apk': {
    # v3.25/main apk-tools-3.0.12-r0, x86_64 and aarch64 respectively.
    '5f2a69b1d2c5cce60246b32208ed7c4dec23225a140a2739a6b2b72bdf0b9504',
    'e1104e8cdecad9b693d56bdac481d62348a0857670d188f3d13d9c3e9400a6e7',
    # v3.25/main apk-tools-3.0.13-r0, x86_64.
    '3b0c74142f4dc9fb9051b8158ef872870ddbf96501197262b729e228329feac7',
    # v3.25/main apk-tools-3.0.14-r0, x86_64 and aarch64 respectively.
    '2450c7b178838b733f9908dfd8305c97d3a73f6f33f34e8256cd76ca8e6a233d',
    '02d17f703f1da34b25fbe04807813bbc944d888fdf083a9bbf11afce78d271ef',
}}
PUBLIC_APK_MARKERS = {b'APK_PREUPGRADE_TOKEN', b'APK_SELFUPGRADE_TOKEN'}

# Public Alpine build roots and literal examples in upstream Node/npm docs.
# These prefixes classify only the path signal; other credential rules still run.
# Public sources: gitlab.alpinelinux.org/alpine/aports,
# github.com/DefinitelyTyped/DefinitelyTyped/tree/master/types/node,
# github.com/lukeed/escalade, github.com/ChALkeR/safer-buffer, github.com/nodejs/nan,
# github.com/npm/cli, github.com/npm/nopt, github.com/nodejs/node-gyp,
# github.com/isomorphic-git/isomorphic-git (published source comments).
PUBLIC_PATH_REFERENCES = tuple(re.compile(value) for value in (
    rb'/(?:home)/buildozer/aports/',
    rb'/(?:home)/user/(?:dir\b|bin\b)',
    rb'/(?:Users)/mjr/work/node/process-args\.js',
    rb'/(?:Users)/lukeed/oss(?:/escalade)?\b',
    rb'/(?:home)/chalker/repo/safer-buffer/example\.unsafe\.js',
    rb'/(?:Users)/ofrobots/\.node-gyp/0\.12\.18/include/node/(?:node|v8)\.h',
    rb'/(?:Users)/claudiahdz/projects/my-cool-pkg\b',
    rb'/(?:home)/knight/src/gyp/trunk/test/lib\b',
    rb'/(?:Users)/isaacs/b/a/z\b',
    rb'/(?:Users)/Will/AppData/Local/Programs/Git/src/utils\b',
))
RULES = {
    'personal-path': re.compile(rb'/(?:Users|home)/(?!node/|bun/|nobody/|root/)[A-Za-z0-9._-]+/'),
    'private-key': re.compile(rb'-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY)-----[\r\n]+[A-Za-z0-9+/=\r\n]{32,32768}-----END \1-----'),
    'github-token': re.compile(rb'(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{60,255})'),
    'cloud-access-key': re.compile(rb'(?<![A-Z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Z0-9])'),
    'service-token': re.compile(rb'(?<![A-Za-z0-9])(?:xox[baprs]-[A-Za-z0-9-]{20,255}|sk_live_[A-Za-z0-9]{20,255}|AIza[A-Za-z0-9_-]{35})'),
    'api-token': re.compile(rb'(?:sk-|hf_|glpat-|npm_|pypi-)[A-Za-z0-9_-]{32,512}'),
    'private-session': re.compile(rb'(?i)(?:cookie|authorization)[\t ]*[:=][\t ]*[\"\']?(?:bearer[\t ]+[A-Za-z0-9._-]{20,}|(?:runtipi|orbis)-sid=[a-f0-9-]{36})'),
    'signed-token': re.compile(rb'(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{10,2048}\.[A-Za-z0-9_-]{10,4096}\.[A-Za-z0-9_-]{20,1024}'),
}
ASSIGNMENT = re.compile(rb'''(?i)(?<![A-Za-z0-9_])(?:(?:jwt|postgres|rabbitmq|database)[_-])?(?:password|passwd|secret|token|api[_-]?key|access[_-]?token|client[_-]?secret)["']?[\t ]*[=:][\t ]*["']([A-Za-z0-9_+/=.!-]{16,256})["']''')
ENVIRONMENT = re.compile(rb'''(?:^|[\x00\r\n" ])(?:[A-Z0-9_]{0,96}(?:PASSWORD|SECRET|TOKEN|API_KEY)[A-Z0-9_]{0,96})=([A-Za-z0-9_+/=.!-]{16,512})''')
CHUNK = 1024 * 1024
WINDOW = 4096
# Literal prefixes are a necessary condition only. Always apply the original
# patterns to hits, including deferred exceptions for pinned upstream files.
SIGNALS = re.compile(rb'/Users/|/home/|-----BEGIN |gh[pousr]_|github_pat_|AKIA|ASIA|xox|sk_live_|AIza|sk-|hf_|glpat-|npm_|pypi-|eyJ|(?i:cookie|authorization|passw|secret|token|api[_-]?key)')
LONG_SIGNAL = re.compile(rb'-----BEGIN |eyJ|/Users/|/home/|(?i:cookie|authorization|passw|secret|token|api[_-]?key)')
MAX_JSON = 8 * 1024 * 1024
MAX_FILE = 2 * 1024**3
MAX_TOTAL = 24 * 1024**3
MAX_ENTRIES = 500_000


class Rejected(ValueError):
    pass


def reject(rule, location='artifact'):
    # Location counters identify the stream without echoing sensitive names or bytes.
    raise Rejected(f'{rule} at {location}')


def sha(data):
    return hashlib.sha256(data).hexdigest()


def file_hash(path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size > MAX_TOTAL:
        reject('unsafe-input')
    with path.open('rb') as stream:
        result = hashlib.sha256()
        for chunk in iter(lambda: stream.read(CHUNK), b''):
            result.update(chunk)
    return result.hexdigest()


def normalized(name):
    if not isinstance(name, str) or '\\' in name or '\x00' in name or name.startswith('/'):
        reject('unsafe-archive-path')
    parts = name.split('/')
    if '..' in parts:
        reject('unsafe-archive-path')
    return posixpath.normpath(name).removeprefix('./')


def private_path(name, directory=False):
    path = normalized(name)
    if path == '.':
        return False
    pieces = path.lower().split('/')
    base = pieces[-1]
    folders = path.split('/') if directory else path.split('/')[:-1]
    if any(piece.startswith('.') and piece not in RUNTIME_HIDDEN_DIRECTORIES for piece in folders):
        return True
    if path in PUBLIC_EMPTY_FILES:
        return False
    if base.startswith('.wh.'):
        return private_path('/'.join(pieces[:-1] + [base[4:]])) if base != '.wh..wh..opq' else False
    if (set(pieces) & PRIVATE_PARTS or base in PRIVATE_NAMES or '.private.' in base or
            base == '.env' or base.startswith('.env.') or base.endswith('.env') or '.env.' in base or
            base.startswith(('id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa')) or
            Path(base).suffix in KEY_SUFFIXES):
        return True
    return base.endswith('.pem') and not path.startswith(TRUST_ROOTS)


PREFIXES = {
    'personal-path': (b'/users/', b'/home/'), 'private-key': (b'-----begin ',),
    'github-token': (b'gh',), 'cloud-access-key': (b'akia', b'asia'),
    'service-token': (b'xox', b'sk_live_', b'aiza'),
    'api-token': (b'sk-', b'hf_', b'glpat-', b'npm_', b'pypi-'),
    'private-session': (b'cookie', b'authorization'), 'signed-token': (b'eyj',),
}


class Content:
    def __init__(self, location, defer=()):
        self.location = location
        self.tail = b''
        self.offset = 0
        self.deferred = {rule: set() for rule in defer}

    def feed(self, chunk):
        value = self.tail + chunk
        # PEM bodies alone can reach 32 KiB. Preserve the legacy overlap
        # for long JWTs, whitespace, paths and key delimiters across reads.
        overlap = 65536 if LONG_SIGNAL.search(value, max(0, len(value) - 65536)) else WINDOW
        if not SIGNALS.search(value):
            self.tail = value[-overlap:]
            self.offset += len(chunk)
            return
        lower = value.lower()
        for rule, pattern in RULES.items():
            if not any(key in lower for key in PREFIXES[rule]):
                continue
            if rule == 'personal-path':
                continue
            if rule in self.deferred:
                for match in pattern.finditer(value):
                    self.deferred[rule].add((self.offset - len(self.tail) + match.start(), self.offset - len(self.tail) + match.end()))
                    if len(self.deferred[rule]) > 10000:
                        reject('content-signal-limit', self.location)
            elif pattern.search(value):
                reject(rule, self.location)
        for pattern in (ASSIGNMENT, ENVIRONMENT):
            if not any(key in lower for key in (b'passw', b'secret', b'token', b'api')):
                continue
            for match in pattern.finditer(value):
                token = match[1]
                entropy = -sum((token.count(c) / len(token)) * math.log2(token.count(c) / len(token)) for c in set(token))
                if entropy >= 3.5:
                    name = match[0].split(b'=', 1)[0].lstrip(b'\x00\r\n" ')
                    if pattern is ENVIRONMENT and name in PUBLIC_APK_MARKERS and 'apk-upgrade-marker' in self.deferred:
                        self.deferred['apk-upgrade-marker'].add((self.offset - len(self.tail) + match.start(), self.offset - len(self.tail) + match.end()))
                        if len(self.deferred['apk-upgrade-marker']) > 10000:
                            reject('content-signal-limit', self.location)
                    else:
                        reject('credential-assignment', self.location)
        self.personal_paths(value, self.offset - len(self.tail), final=False)
        self.tail = value[-overlap:]
        self.offset += len(chunk)

    def personal_paths(self, value, offset, final):
        for match in RULES['personal-path'].finditer(value):
            if not final and len(value) - match.end() < 256:
                continue
            # An HTTP URL path named "home" is not an absolute filesystem home.
            if re.search(rb'https?://[A-Za-z0-9.-]+(?:/[A-Za-z0-9._~-]+)*$', value[max(0, match.start() - 256):match.start()]):
                continue
            if any(pattern.match(value, match.start()) for pattern in PUBLIC_PATH_REFERENCES):
                continue
            if 'personal-path' not in self.deferred:
                reject('personal-path', self.location)
            self.deferred['personal-path'].add((offset + match.start(), offset + match.end()))
            if len(self.deferred['personal-path']) > 10000:
                reject('content-signal-limit', self.location)

    def finish(self):
        self.personal_paths(self.tail, self.offset - len(self.tail), final=True)


class Budget:
    def __init__(self):
        self.bytes = 0
        self.entries = 0

    def entry(self):
        self.entries += 1
        if self.entries > MAX_ENTRIES:
            reject('archive-limit')

    def add(self, amount):
        self.bytes += amount
        if self.bytes > MAX_TOTAL:
            reject('decompressed-size-limit')


class CheckedReader:
    def __init__(self, source, content, budget):
        self.source, self.content, self.budget = source, content, budget

    def read(self, size=-1):
        if size < 0:
            reject('unbounded-read')
        chunk = self.source.read(size)
        self.budget.add(len(chunk))
        self.content.feed(chunk)
        if not chunk:
            self.content.finish()
        return chunk


def scan_stream(stream, location, budget):
    scanner = Content(location)
    while chunk := stream.read(CHUNK):
        budget.add(len(chunk))
        scanner.feed(chunk)
    scanner.finish()


def public_certificates(data):
    blocks = re.findall(rb'-----BEGIN CERTIFICATE-----\s*([A-Za-z0-9+/=\s]+?)\s*-----END CERTIFICATE-----', data)
    if not blocks:
        return False
    remaining = re.sub(rb'-----BEGIN CERTIFICATE-----\s*[A-Za-z0-9+/=\s]+?\s*-----END CERTIFICATE-----', b'', data)
    if remaining.strip():
        return False
    try:
        return all(base64.b64decode(re.sub(rb'\s', b'', block), validate=True).startswith(b'\x30') for block in blocks)
    except ValueError:
        return False


class Prefixed:
    def __init__(self, prefix, source):
        self.prefix, self.source = prefix, source

    def read(self, size):
        if size < 0:
            reject('unbounded-read')
        before, self.prefix = self.prefix[:size], self.prefix[size:]
        return before + self.source.read(size - len(before))


def tar_header(prefix):
    if len(prefix) != tarfile.BLOCKSIZE:
        return False
    try:
        tarfile.TarInfo.frombuf(prefix, 'utf-8', 'surrogateescape')
    except tarfile.HeaderError:
        return False
    return True


def scan_body(stream, location, budget, depth, *, checked=False):
    if depth > 3:
        reject('nested-archive-limit', location)
    prefix = stream.read(512)
    body = Prefixed(prefix, stream)
    if prefix.startswith((b'\xfd7zXZ\x00', b'BZh', b'\x28\xb5\x2f\xfd', b'7z\xbc\xaf\x27\x1c', b'Rar!')):
        reject('unsupported-nested-archive', location)
    if prefix.startswith(b'\x1f\x8b'):
        # A gzip payload may be a tar or a single compressed file.
        decoded = gzip.GzipFile(fileobj=body)
        scan_body(decoded, location + '.gzip', budget, depth + 1)
    elif prefix.startswith(b'PK\x03\x04'):
        with tempfile.TemporaryFile() as copied:
            size = 0
            while chunk := body.read(CHUNK):
                size += len(chunk)
                if size > MAX_FILE:
                    reject('nested-archive-limit', location)
                copied.write(chunk)
            copied.seek(0)
            with zipfile.ZipFile(copied) as archive:
                for number, member in enumerate(archive.infolist()):
                    budget.entry()
                    entry = f'{location}.zip{number}'
                    if member.file_size > MAX_FILE or member.flag_bits & 1:
                        reject('nested-archive-limit', entry)
                    if private_path(member.filename, member.is_dir()):
                        reject('private-file', entry)
                    metadata = Content(entry)
                    metadata.feed(member.filename.encode())
                    metadata.finish()
                    if not member.is_dir():
                        with archive.open(member) as source:
                            scan_body(source, entry, budget, depth + 1)
    elif tar_header(prefix):
        scan_tar(body, location + '.tar', budget, depth=depth + 1)
    elif checked:
        # CheckedReader already inspected the decoded tar including padding.
        # Still charge the old member budget and compute its diagnostic hash.
        budget.add(len(prefix))
        while chunk := stream.read(CHUNK):
            budget.add(len(chunk))
    else:
        scan_stream(body, location, budget)


class MemberReader:
    def __init__(self, source):
        self.source = source
        self.bytes = 0
        self.digest = hashlib.sha256()
        self.failed = False
        self.prefix = b''

    def read(self, size):
        if size < 0:
            reject('unbounded-read')
        try:
            chunk = self.source.read(size)
        except Exception:
            self.failed = True
            raise
        self.bytes += len(chunk)
        self.digest.update(chunk)
        self.prefix += chunk[:max(0, 512 - len(self.prefix))]
        return chunk

    def rejection_identity(self, size, location, budget):
        if self.failed:
            return None
        while self.bytes < size:
            chunk = self.read(min(CHUNK, size - self.bytes))
            budget.add(len(chunk))
            if not chunk:
                return None
        if self.bytes != size:
            return None
        return {'memberSha256': self.digest.hexdigest(), 'memberBytes': size, 'memberCounter': location}


def gzip_layers(stream, location):
    """Check all gzip headers including concatenated members, then decode with CRC checks."""
    pending = b''
    while True:
        pending = pending.lstrip(b'\0')
        if not pending:
            pending = stream.read(CHUNK)
            if not pending:
                return
            continue
        data = bytearray(pending)
        def ensure(end):
            while len(data) < end:
                chunk = stream.read(CHUNK)
                if not chunk or len(data) > MAX_JSON:
                    reject('invalid-gzip-header', location)
                data.extend(chunk)
        ensure(10)
        flags = data[3]
        if data[:3] != b'\x1f\x8b\x08' or flags & 224:
            reject('invalid-gzip-header', location)
        end = 10
        if flags & 4:
            ensure(12)
            end = 12 + int.from_bytes(data[10:12], 'little')
            ensure(end)
        for flag in (8, 16):
            if flags & flag:
                while data.find(b'\0', end) == -1:
                    ensure(len(data) + 1)
                end = data.index(0, end) + 1
        header = Content(location)
        header.feed(bytes(data[:end]))
        header.finish()
        decoder = zlib.decompressobj(31)
        pending = data
        while not decoder.eof:
            if not pending:
                pending = stream.read(CHUNK)
                if not pending:
                    reject('truncated-gzip-layer', location)
            yield decoder.decompress(pending, CHUNK)
            pending = decoder.unconsumed_tail
        pending = decoder.unused_data


class DecodedLayer(io.RawIOBase):
    def __init__(self, stream, location):
        self.parts = gzip_layers(stream, location)
        self.pending = b''

    def readable(self):
        return True

    def readinto(self, buffer):
        while not self.pending:
            self.pending = next(self.parts, None)
            if self.pending is None:
                return 0
        count = min(len(buffer), len(self.pending))
        buffer[:count] = self.pending[:count]
        self.pending = self.pending[count:]
        return count


def scan_tar(source, location, budget, compressed=False, depth=0):
    if depth > 3:
        reject('nested-archive-limit', location)
    decoded = io.BufferedReader(DecodedLayer(source, location), CHUNK) if compressed else source
    raw = Content(location, defer={'personal-path', 'apk-upgrade-marker'})
    checked = CheckedReader(decoded, raw, budget)
    public_ranges = []
    public_marker_ranges = []
    member_ranges = []
    with tarfile.open(fileobj=checked, mode='r|', bufsize=CHUNK) as archive:
        for number, member in enumerate(archive):
            budget.entry()
            if member.size > MAX_FILE or member.size < 0 or member.issparse():
                reject('archive-limit', location)
            entry = f'{location}.entry{number}'
            name = normalized(member.name)
            public_certificate_link = member.issym() and PUBLIC_CERTIFICATE_LINKS.get(name) == member.linkname
            if private_path(name, member.isdir()) and not public_certificate_link:
                reject('private-file', entry)
            metadata = Content(entry)
            metadata.feed(json.dumps({'name': member.name, 'link': member.linkname, 'pax': member.pax_headers}).encode())
            metadata.finish()
            if member.issym() or member.islnk():
                target = member.linkname
                if target.startswith('/'):
                    target = normalized(target[1:])
                elif member.issym():
                    target = normalized(posixpath.normpath(posixpath.join(posixpath.dirname(name), target)))
                else:
                    target = normalized(target)
                if private_path(target):
                    reject('private-link', entry)
            elif member.isfile():
                source = archive.extractfile(member)
                if source is None:
                    reject('missing-archive-body', entry)
                stream = MemberReader(source)
                try:
                    if name in PUBLIC_EMPTY_FILES:
                        if member.size != 0:
                            reject('private-file', entry)
                    elif name.endswith('.pem'):
                        if member.size > MAX_JSON or not public_certificates(stream.read(MAX_JSON + 1)):
                            reject('non-public-certificate', entry)
                    elif name in PUBLIC_BUILD_PATHS:
                        digest = hashlib.sha256()
                        content = Content(entry, defer={'personal-path'})
                        while chunk := stream.read(CHUNK):
                            digest.update(chunk)
                            content.feed(chunk)
                        content.finish()
                        if digest.hexdigest() not in PUBLIC_BUILD_PATHS[name]:
                            reject('upstream-file-identity-mismatch', entry)
                        public_ranges.append((member.offset_data, member.offset_data + member.size))
                    elif name in PUBLIC_APK_FILES:
                        digest = hashlib.sha256()
                        content = Content(entry, defer={'apk-upgrade-marker'})
                        while chunk := stream.read(CHUNK):
                            digest.update(chunk)
                            content.feed(chunk)
                        content.finish()
                        if digest.hexdigest() not in PUBLIC_APK_FILES[name]:
                            reject('upstream-file-identity-mismatch', entry)
                        public_marker_ranges.append((member.offset_data, member.offset_data + member.size))
                    else:
                        # Every historical member is read, including nested compressed content.
                        scan_body(stream, entry, budget, depth, checked=True)
                except Rejected as error:
                    try:
                        identity = stream.rejection_identity(member.size, entry, budget)
                    except (OSError, ValueError, tarfile.TarError, EOFError):
                        identity = None
                    if identity is not None and not hasattr(error, 'artifact'):
                        error.artifact = identity
                    raise
                if stream.bytes == member.size:
                    kind = ('gzip' if stream.prefix.startswith(b'\x1f\x8b') else
                            'zip' if stream.prefix.startswith(b'PK\x03\x04') else
                            'tar' if tar_header(stream.prefix) else 'plain')
                    member_ranges.append((member.offset_data, member.offset_data + member.size,
                                          {'memberSha256': stream.digest.hexdigest(), 'memberBytes': member.size,
                                           'memberCounter': entry, 'memberEncoding': kind}))
            elif not member.isdir():
                reject('unsupported-archive-entry', entry)
    # Tar readers stop at the end marker; scan any remaining decoded bytes too.
    while checked.read(CHUNK):
        pass
    for rule, ranges, reason in (('personal-path', public_ranges, 'personal-path'),
                                 ('apk-upgrade-marker', public_marker_ranges, 'credential-assignment')):
        for left, right in sorted(raw.deferred[rule]):
            if any(start <= left and right <= end for start, end in ranges):
                continue
            error = Rejected(f'{reason} at {location}')
            error.artifact = {'rawOffset': left, 'rawEnd': right}
            for start, end, identity in member_ranges:
                if start <= left and right <= end:
                    error.artifact.update(identity, memberOffset=left - start)
                    break
            raise error


class Image:
    def __init__(self, path):
        self.path = path
        self.archive = tarfile.open(path, mode='r:')
        self.files = {}
        for member in self.archive:
            name = normalized(member.name)
            if member.isdir():
                continue
            if not member.isfile() or member.issparse() or name in self.files or member.size > MAX_FILE:
                reject('invalid-oci-entry')
            if name not in {'oci-layout', 'index.json', 'manifest.json'} and not re.fullmatch(r'blobs/sha256/[a-f0-9]{64}', name):
                reject('unexpected-oci-entry')
            self.files[name] = member
            if len(self.files) > 4096:
                reject('oci-entry-limit')
        self.used = set()
        self.layers = {}
        self.platforms = set()
        self.runtipi_bases = set()

    def close(self):
        self.archive.close()

    def read(self, name, limit=MAX_JSON):
        member = self.files.get(name)
        if member is None or member.size > limit:
            reject('missing-or-large-oci-metadata')
        stream = self.archive.extractfile(member)
        if stream is None:
            reject('missing-oci-body')
        return stream.read(limit + 1)

    def blob(self, descriptor):
        if not isinstance(descriptor, dict) or not DIGEST.fullmatch(str(descriptor.get('digest', ''))):
            reject('invalid-oci-descriptor')
        digest = descriptor['digest']
        name = 'blobs/sha256/' + digest[7:]
        member = self.files.get(name)
        if member is None or type(descriptor.get('size')) is not int or descriptor['size'] != member.size or descriptor.get('urls'):
            reject('incomplete-oci-descriptor')
        self.used.add(name)
        return name

    def document(self, descriptor):
        name = self.blob(descriptor)
        data = self.read(name)
        if 'sha256:' + sha(data) != descriptor['digest']:
            reject('oci-digest-mismatch')
        return json.loads(data)

    def identity(self, tag, commit, platform=None):
        if json.loads(self.read('oci-layout')) != {'imageLayoutVersion': '1.0.0'}:
            reject('unsupported-oci-layout')
        index = json.loads(self.read('index.json'))
        roots = index.get('manifests')
        if index.get('schemaVersion') != 2 or not isinstance(roots, list) or len(roots) != 1 or roots[0].get('mediaType') != INDEX:
            reject('ambiguous-oci-root')
        root = self.document(roots[0])
        self.walk(root, tag, commit, set(), 0)
        if self.platforms != ({platform} if platform else {'linux/amd64', 'linux/arm64'}):
            reject('unsupported-image-platforms')
        if set(self.files) - {'oci-layout', 'index.json', 'manifest.json'} != self.used:
            reject('unreferenced-oci-blob')
        return roots[0]['digest']

    def walk(self, index, tag, commit, ancestry, depth):
        if depth > 4 or not isinstance(index, dict) or index.get('schemaVersion') != 2 or index.get('mediaType') != INDEX:
            reject('invalid-image-index')
        descriptors = index.get('manifests')
        if not isinstance(descriptors, list) or not 1 <= len(descriptors) <= 32:
            reject('invalid-image-index')
        for descriptor in descriptors:
            name = self.blob(descriptor)
            if name in ancestry:
                reject('recursive-image-index')
            document = self.document(descriptor)
            if descriptor.get('mediaType') == INDEX:
                self.walk(document, tag, commit, ancestry | {name}, depth + 1)
                continue
            if descriptor.get('mediaType') != MANIFEST or document.get('schemaVersion') != 2 or document.get('mediaType') != MANIFEST:
                reject('unsupported-image-manifest')
            config = document.get('config')
            if not isinstance(config, dict) or config.get('mediaType') not in {CONFIG, 'application/vnd.oci.empty.v1+json'}:
                reject('unsupported-image-config')
            configuration = self.document(config)
            platform = descriptor.get('platform', {})
            attestation = descriptor.get('annotations', {}).get('vnd.docker.reference.type') == 'attestation-manifest'
            if attestation:
                if platform != {'architecture': 'unknown', 'os': 'unknown'}:
                    reject('invalid-attestation-platform')
            else:
                label = f"{platform.get('os')}/{platform.get('architecture')}"
                if label not in {'linux/amd64', 'linux/arm64'} or label in self.platforms:
                    reject('unsupported-image-platforms')
                if configuration.get('os') != platform['os'] or configuration.get('architecture') != platform['architecture']:
                    reject('image-config-platform-mismatch')
                labels = configuration.get('config', {}).get('Labels', {})
                if labels.get('org.opencontainers.image.revision') != commit or labels.get('org.opencontainers.image.version') != tag:
                    reject('image-source-identity-mismatch')
                if labels.get('io.orbis.credential-writer-protocol') != 'orbis.credentials.v1':
                    reject('image-recovery-writer-protocol-mismatch')
                self.runtipi_bases.add(labels.get('io.orbis.runtipi-compatibility', '4.10.1'))
                self.platforms.add(label)
            layers = document.get('layers')
            if not isinstance(layers, list) or len(layers) > 256:
                reject('invalid-image-layers')
            for layer in layers:
                name = self.blob(layer)
                media = layer.get('mediaType')
                if media not in ({ATTESTATION} if attestation else set(LAYERS)):
                    reject('unsupported-image-layer')
                if name in self.layers and self.layers[name] != media:
                    reject('conflicting-layer-type')
                self.layers[name] = media

    def scan(self, budget):
        # Reopen the archive in each worker. Sharing a tar file descriptor
        # would race its seek position. Keep library and small scans serial.
        if __name__ != '__main__' or self.path.stat().st_size < 16 * CHUNK:
            return self.scan_blobs(budget)
        context = multiprocessing.get_context('spawn')
        totals = context.Array('q', [budget.bytes, budget.entries])
        with ProcessPoolExecutor(max_workers=min(4, os.cpu_count() or 1), mp_context=context,
                                 initializer=init_workers, initargs=(self.path, self.layers, totals)) as pool:
            jobs = sorted(enumerate(sorted(self.files)), key=lambda item: -self.files[item[1]].size)
            for _ in pool.map(scan_blob, jobs):
                pass
        budget.bytes, budget.entries = totals[:]

    def scan_blobs(self, budget, only=None):
        for number, (name, member) in enumerate(sorted(self.files.items())):
            if only is not None and name != only:
                continue
            location = f'oci.blob{number}'
            stream = self.archive.extractfile(member)
            if stream is None:
                reject('missing-oci-body', location)
            scanner = Content(location)
            digest = hashlib.sha256()
            for chunk in iter(lambda: stream.read(CHUNK), b''):
                budget.add(len(chunk))
                if self.layers.get(name) not in LAYERS:
                    scanner.feed(chunk)
                digest.update(chunk)
            scanner.finish()
            if name.startswith('blobs/') and digest.hexdigest() != name.rsplit('/', 1)[1]:
                reject('oci-digest-mismatch', location)
            media = self.layers.get(name)
            if media in LAYERS:
                source = self.archive.extractfile(member)
                try:
                    scan_tar(source, location + '.layer', budget, LAYERS[media])
                except Rejected as error:
                    if hasattr(error, 'artifact'):
                        error.artifact['layerDigest'] = 'sha256:' + name.rsplit('/', 1)[1]
                    raise


class SharedBudget:
    def __init__(self, totals):
        self.totals = totals

    def add(self, amount):
        with self.totals.get_lock():
            self.totals[0] += amount
            if self.totals[0] > MAX_TOTAL:
                reject('decompressed-size-limit')

    def entry(self):
        with self.totals.get_lock():
            self.totals[1] += 1
            if self.totals[1] > MAX_ENTRIES:
                reject('archive-limit')


def init_workers(path, layers, totals):
    global worker_image, worker_budget
    worker_image = Image(path)
    worker_image.layers = layers
    worker_budget = SharedBudget(totals)


def scan_blob(job):
    worker_image.scan_blobs(worker_budget, only=job[1])


def merge_platforms(directory, archive, tag, commit):
    """Combine immutable, same-attempt platform artifacts without rebuilding layers."""
    descriptors, reports, seen = [], [], set()
    security = archive.parent / 'image-security'
    security.mkdir(mode=0o700)
    budget = Budget()
    with tarfile.open(archive, 'x:') as output:
        for directory_name in ('blobs', 'blobs/sha256'):
            directory_info = tarfile.TarInfo(directory_name)
            directory_info.type = tarfile.DIRTYPE
            directory_info.mode = 0o755
            output.addfile(directory_info)
        def write(name, value):
            body = json.dumps(value, sort_keys=True, separators=(',', ':')).encode()
            scanner = Content('merged-index')
            scanner.feed(body)
            scanner.finish()
            budget.add(len(body))
            info = tarfile.TarInfo(name or 'blobs/sha256/' + sha(body))
            info.size = len(body)
            output.addfile(info, io.BytesIO(body))
            return {'mediaType': INDEX, 'digest': 'sha256:' + sha(body), 'size': len(body)}

        for arch in ('amd64', 'arm64'):
            root = directory / arch
            source = root / 'image.oci.tar'
            image = Image(source)
            try:
                platform = 'linux/' + arch
                digest = image.identity(tag, commit, platform)
                receipt = json.loads((root / 'privacy.json').read_bytes())
                expected = dict(imageDigest=digest, archiveSha256=file_hash(source), tag=tag,
                                commit=commit, platforms=[platform], passed=True)
                if (any(receipt.get(k) != v for k, v in expected.items())
                        or any(type(receipt[k]) is not int or receipt[k] <= 0 for k in ('bytes', 'entries'))):
                    reject('platform-receipt-mismatch')
                budget.add(receipt['bytes'])
                budget.entries += receipt['entries']
                if budget.entries > MAX_ENTRIES:
                    reject('archive-limit')
                index = image.document(json.loads(image.read('index.json'))['manifests'][0])
                descriptors.extend(index['manifests'])
                platform_manifest, = [d for d in index['manifests'] if d.get('platform', {}).get('architecture') == arch]
                result = json.loads((root / 'image-security/receipt.json').read_bytes())
                report, = result['platforms']
                sbom = root / 'image-security' / (arch + '.cdx.json')
                if (result['schema'] != 'orbis.image-security.v1' or result['imageDigest'] != digest
                        or result['scannerVersion'] != '0.77.0' or report['architecture'] != arch
                        or report['manifestDigest'] != platform_manifest['digest']
                        or report['sbomDigest'] != 'sha256:' + file_hash(sbom)
                        or report['actionableHighOrCritical'] != 0):
                    reject('platform-security-mismatch')
                reports.append(report)
                (security / sbom.name).write_bytes(sbom.read_bytes())
                for name in sorted(image.used - {'blobs/sha256/' + digest[7:]} - seen):
                    member = image.files[name]
                    info = tarfile.TarInfo(name)
                    info.size = member.size
                    output.addfile(info, image.archive.extractfile(member))
                    seen.add(name)
            finally:
                image.close()
        root = write(None, dict(schemaVersion=2, mediaType=INDEX, manifests=descriptors))
        write('index.json', dict(schemaVersion=2, manifests=[root]))
        write('oci-layout', dict(imageLayoutVersion='1.0.0'))
    merged = Image(archive)
    try:
        if merged.identity(tag, commit) != root['digest']:
            reject('merged-index-mismatch')
        for name in merged.used:
            stream = merged.archive.extractfile(merged.files[name])
            if hashlib.file_digest(stream, 'sha256').hexdigest() != name.split('/')[-1]:
                reject('merged-blob-mismatch')
    finally:
        merged.close()
    (security / 'receipt.json').write_text(json.dumps(dict(
        schema='orbis.image-security.v1', imageDigest=root['digest'], scannerVersion='0.77.0', platforms=reports)))
    return dict(archiveSha256=file_hash(archive), bytes=budget.bytes, entries=budget.entries,
                imageDigest=root['digest'], tag=tag, commit=commit)


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), Path(__file__).with_name(name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def installer_files(manifest_path, installer, notes, digest, tag, commit, budget, runtipi_bases, repository=None):
    build = load('orbis-installer-bundle')
    plan = load('orbis-release-plan')
    release_bytes = manifest_path.read_bytes()
    release = plan.validate_manifest(json.loads(release_bytes))
    if release['tag'] != tag or release['commit'] != commit or release['digest'] != digest:
        reject('installer-image-identity-mismatch')
    if runtipi_bases != {release['runtipiCompatibility'].removeprefix('v')}:
        reject('image-runtipi-compatibility-mismatch')
    repository = repository or Path(__file__).resolve().parent.parent
    source = build.committed_files(repository, commit)
    expected = build.build(source, release_bytes, repository=repository)
    proof = json.loads(expected[build.MANIFEST]).get('gitSourceProof')
    if proof is not None:
        launcher = load('orbis-host-upgrade-launcher')
        schema, _ = build.source_contract(source)
        launcher.authenticate_embedded_tree(proof, commit, build.sources(source, schema=schema))
        commit_body, trees = launcher.read_git_source_proof(proof)
        scan_stream(io.BytesIO(commit_body), 'installer.proof.commit', budget)
        for body in trees.values():
            for name in launcher.git_tree_entries(body):
                if private_path(name.decode('utf-8')):
                    reject('private-path', 'installer.proof.tree')
    if installer.is_symlink() or {file.name for file in installer.iterdir()} != set(expected):
        reject('unexpected-installer-assets')
    result = {}
    for number, (name, data) in enumerate(expected.items()):
        path = installer / name
        if path.is_symlink() or not path.is_file() or path.read_bytes() != data:
            reject('installer-source-mismatch', f'installer.asset{number}')
        scan_stream(io.BytesIO(data), f'installer.asset{number}', budget)
        if name.endswith('.tar.gz'):
            scan_tar(io.BytesIO(data), 'installer.archive', budget, True)
        result[name] = sha(data)
    for location, file in [('release.manifest', manifest_path), ('release.notes', notes)]:
        if file.is_symlink() or not file.is_file() or file.stat().st_size > MAX_JSON:
            reject('unsafe-release-file', location)
        with file.open('rb') as stream:
            scan_stream(stream, location, budget)
        result[location] = file_hash(file)
    return result


def github_json(path, token, body=None, missing=False):
    request = urllib.request.Request(
        'https://api.github.com/repos/twentylines/orbis/' + path,
        data=json.dumps(body).encode() if body is not None else None,
        headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json', 'Content-Type': 'application/json'},
    )
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            if response.status != (201 if body is not None else 200):
                reject('git-reference-unverified')
            return json.loads(response.read(16384))
    except urllib.error.HTTPError as error:
        status = error.code
        error.close()
        if missing and status == 404:
            return None
        reject('git-reference-unverified')


def require_draft_source(tag, commit):
    if os.environ.get('GITHUB_REF') != 'refs/heads/main' or os.environ.get('GITHUB_SHA') != commit:
        reject('release-dispatch-must-use-main')
    if not RELEASE_TAG.fullmatch(tag):
        reject('invalid-release-identity')
    if '-' not in tag and (
        os.environ.get('GITHUB_EVENT_NAME') != 'workflow_dispatch'
        or os.environ.get('GITHUB_WORKFLOW_REF') != STABLE_DRAFT_WORKFLOW
        or os.environ.get('RUNTIPI_COMPATIBILITY') != '4.12.0'
    ):
        reject('stable-draft-requires-qualified-release-dispatch')


def ensure_release_tag(tag, commit, token, create):
    if create:
        require_draft_source(tag, commit)
        main = github_json('git/ref/heads/main', token)
        target = main.get('object', {})
        if main.get('ref') != 'refs/heads/main' or target.get('type') != 'commit' or target.get('sha') != commit:
            reject('main-advanced-before-publication')
    # GitHub can fail after creating the tag, so read it back before every retry.
    for delay in (5, 15, 30, None):
        ref = github_json('git/ref/tags/' + tag, token, missing=True)
        if ref is not None:
            break
        if not create:
            reject('release-tag-missing')
        try:
            ref = github_json('git/refs', token, {'ref': 'refs/tags/' + tag, 'sha': commit})
            break
        except Rejected:
            if delay is None:
                raise
            time.sleep(delay)
    if ref.get('ref') != 'refs/tags/' + tag:
        reject('release-tag-mismatch')
    target = ref.get('object', {})
    for _ in range(4):
        if target.get('type') != 'tag':
            break
        value = target.get('sha')
        if not isinstance(value, str) or not re.fullmatch(r'[a-f0-9]{40}', value):
            reject('release-tag-mismatch')
        target = github_json('git/tags/' + value, token).get('object', {})
    if target.get('type') != 'commit' or target.get('sha') != commit:
        reject('release-tag-mismatch')


def candidate_registry_tag(tag, candidate_ref):
    if candidate_ref is None:
        if re.fullmatch(r'v\d+\.\d+\.\d+-rc\.\d+', tag):
            return tag
    elif ((re.fullmatch(r'v\d+\.\d+\.\d+-(?:beta|rc)\.\d+', tag)
           or RELEASE_TAG.fullmatch(tag) and os.environ.get('GITHUB_WORKFLOW_REF') == STABLE_DRAFT_WORKFLOW
           and os.environ.get('GITHUB_EVENT_NAME') == 'workflow_dispatch')
          and re.fullmatch(r'orbis-build-[1-9][0-9]{0,19}-[1-9][0-9]{0,9}', candidate_ref)):
        run = os.environ.get('GITHUB_RUN_ID')
        attempt = os.environ.get('GITHUB_RUN_ATTEMPT')
        if candidate_ref == f'orbis-build-{run}-{attempt}':
            return candidate_ref
    reject('invalid-candidate-publication')


# Unreleased images whose version is being reused. A beta may replace only its exact entry.
RETIRED_BETA_IMAGES = {
    'v0.9.15-beta.1': 'sha256:6b081499d9522f359377af56a1783be93cdc2c922d34f727f4e1f96f14b89c5d',
}


def verify_archived_image(digest, headers):
    request = urllib.request.Request(f'https://ghcr.io/v2/twentylines/orbis/manifests/{digest}', headers=headers)
    with urllib.request.urlopen(request, timeout=15) as response:
        if response.headers.get('Docker-Content-Digest') != digest or 'sha256:' + sha(response.read(4 * 1024 * 1024 + 1)) != digest:
            reject('archived-registry-index-mismatch')


def publish_image(oci, digest, tag, authfile, commit, create_tag=False, candidate=False, candidate_ref=None,
                  archived_image_digest=None, promote=False):
    if promote and (candidate or not create_tag or (
            archived_image_digest is not None and '-' in tag and RETIRED_BETA_IMAGES.get(tag) != archived_image_digest)):
        reject('invalid-image-promotion')
    if (candidate and create_tag) or (not candidate and candidate_ref is not None):
        reject('invalid-candidate-publication')
    if archived_image_digest is not None and (
            candidate or not create_tag or not DIGEST.fullmatch(archived_image_digest) or archived_image_digest == digest
            or os.environ.get('GITHUB_EVENT_NAME') != 'workflow_dispatch'
            or os.environ.get('GITHUB_WORKFLOW_REF') != STABLE_DRAFT_WORKFLOW):
        reject('invalid-archived-image-replacement')
    registry_tag = candidate_registry_tag(tag, candidate_ref) if candidate else tag
    if not authfile or authfile.is_symlink() or not authfile.is_file():
        reject('missing-registry-authentication')
    token = os.environ.get('GH_TOKEN')
    if not token:
        reject('missing-release-authentication')
    request = urllib.request.Request(
        f'https://api.github.com/repos/twentylines/orbis/releases/tags/{registry_tag}',
        headers={'Authorization': 'Bearer ' + token, 'Accept': 'application/vnd.github+json'},
    )
    try:
        with urllib.request.urlopen(request, timeout=15):
            reject('release-already-exists')
    except urllib.error.HTTPError as error:
        error.close()
        if error.code != 404:
            reject('release-absence-unverified')
    with urllib.request.urlopen('https://ghcr.io/token?scope=repository:twentylines/orbis:pull&service=ghcr.io', timeout=15) as response:
        pull_token = json.loads(response.read(16384))['token']
    headers = {'Authorization': 'Bearer ' + pull_token, 'Accept': INDEX}
    request = urllib.request.Request(f'https://ghcr.io/v2/twentylines/orbis/manifests/{registry_tag}', method='HEAD', headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            if archived_image_digest is None:
                reject('registry-tag-already-exists')
            if response.headers.get('Docker-Content-Digest') not in {archived_image_digest, digest}:
                reject('archived-registry-tag-mismatch')
    except urllib.error.HTTPError as error:
        error.close()
        if error.code != 404:
            reject('registry-absence-unverified')
        if archived_image_digest is not None:
            reject('archived-registry-tag-missing')
    if archived_image_digest is not None:
        verify_archived_image(archived_image_digest, headers)
    if candidate:
        if os.environ.get('GITHUB_REF') != 'refs/heads/main' or os.environ.get('GITHUB_SHA') != commit:
            reject('candidate-must-use-main')
        main = github_json('git/ref/heads/main', token)
        target = main.get('object', {})
        if main.get('ref') != 'refs/heads/main' or target.get('type') != 'commit' or target.get('sha') != commit:
            reject('main-advanced-before-publication')
        if github_json('git/ref/tags/' + registry_tag, token, missing=True) is not None:
            reject('candidate-git-tag-already-exists')
    else:
        ensure_release_tag(tag, commit, token, create_tag)
    target = f'docker://ghcr.io/twentylines/orbis:{registry_tag}'
    source = f'docker://ghcr.io/twentylines/orbis@{digest}' if promote else 'oci-archive:' + str(oci.resolve())
    result = subprocess.run(
        ['skopeo', 'copy', '--all', '--preserve-digests', '--authfile', str(authfile), source, target],
        capture_output=True,
    )
    if result.returncode:
        reject('registry-copy-failed')
    published = subprocess.run(['skopeo', 'inspect', '--raw', '--authfile', str(authfile), target], capture_output=True)
    if published.returncode or 'sha256:' + sha(published.stdout) != digest:
        reject('published-index-digest-mismatch')
    if archived_image_digest is not None:
        verify_archived_image(archived_image_digest, headers)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=['draft-scope', 'identity', 'scan', 'verify', 'publish', 'publish-candidate'])
    parser.add_argument('--oci', type=Path)
    parser.add_argument('--merge-platforms', type=Path)
    parser.add_argument('--assembled', type=Path)
    parser.add_argument('--platform', choices=['linux/amd64', 'linux/arm64'])
    parser.add_argument('--tag', required=True)
    parser.add_argument('--commit', required=True)
    parser.add_argument('--manifest', type=Path)
    parser.add_argument('--installer', type=Path)
    parser.add_argument('--notes', type=Path)
    parser.add_argument('--report', type=Path)
    parser.add_argument('--github-output', type=Path)
    parser.add_argument('--registry-auth', type=Path)
    parser.add_argument('--create-tag', action='store_true')
    parser.add_argument('--candidate-ref')
    parser.add_argument('--archived-image-digest')
    args = parser.parse_args(argv)
    image = None
    stage = 'image-read'
    try:
        if args.candidate_ref is not None and args.mode != 'publish-candidate':
            reject('invalid-candidate-publication')
        if args.archived_image_digest is not None and (args.mode != 'publish' or not args.create_tag):
            reject('invalid-archived-image-replacement')
        if args.mode == 'publish-candidate':
            if args.create_tag:
                reject('invalid-candidate-publication')
            candidate_registry_tag(args.tag, args.candidate_ref)
        if not RELEASE_TAG.fullmatch(args.tag) or not re.fullmatch(r'[a-f0-9]{40}', args.commit):
            reject('invalid-release-identity')
        if args.mode == 'draft-scope':
            require_draft_source(args.tag, args.commit)
            print(json.dumps({'mode': args.mode, 'tag': args.tag, 'commit': args.commit, 'passed': True}, sort_keys=True))
            return 0
        if args.oci is None:
            reject('missing-image-archive')
        if args.merge_platforms:
            if args.mode != 'identity' or args.platform or not args.report:
                reject('invalid-merge-mode')
            args.report.write_text(json.dumps(merge_platforms(args.merge_platforms, args.oci, args.tag, args.commit)))
        archive_sha = file_hash(args.oci)
        image = Image(args.oci)
        stage = 'image-identity'
        if args.platform and args.mode not in ('identity', 'scan'):
            reject('single-platform-publication-refused')
        digest = image.identity(args.tag, args.commit, args.platform)
        result = {'imageDigest': digest, 'archiveSha256': archive_sha, 'tag': args.tag, 'commit': args.commit,
                  'platforms': sorted(image.platforms)}
        if args.platform and args.mode == 'scan':
            if not args.report:
                reject('missing-scan-input')
            budget = Budget()
            image.scan(budget)
            if file_hash(args.oci) != archive_sha:
                reject('scanned-artifact-changed')
            if args.manifest or args.installer or args.notes:
                if not all([args.manifest, args.installer, args.notes]):
                    reject('missing-scan-input')
                installer_files(args.manifest, args.installer, args.notes, digest, args.tag, args.commit, budget, image.runtipi_bases)
            result.update(passed=True, bytes=budget.bytes, entries=budget.entries)
            args.report.write_text(json.dumps(result))
        elif args.mode != 'identity':
            if not all([args.manifest, args.installer, args.notes, args.report]):
                reject('missing-scan-input')
            budget = Budget()
            if args.mode == 'scan':
                stage = 'image-content'
                if args.assembled:
                    merged = json.loads(args.assembled.read_bytes())
                    if (merged['archiveSha256'] != archive_sha or merged['imageDigest'] != digest
                            or merged['commit'] != args.commit or merged['tag'] != args.tag
                            or args.platform or not 0 < merged['entries'] <= MAX_ENTRIES
                            or not 0 < merged['bytes'] <= MAX_TOTAL):
                        reject('assembled-image-changed')
                    budget.add(merged['bytes'])
                    budget.entries = merged['entries']
                else:
                    image.scan(budget)
            stage = 'installer-assets'
            artifacts = installer_files(args.manifest, args.installer, args.notes, digest, args.tag, args.commit, budget, image.runtipi_bases)
            stage = 'artifact-identity'
            if file_hash(args.oci) != archive_sha:
                reject('scanned-artifact-changed')
            result.update(artifacts=artifacts, passed=True)
            if args.mode in {'verify', 'publish', 'publish-candidate'}:
                stage = 'scan-receipt'
                prior = json.loads(args.report.read_bytes())
                if prior != result:
                    reject('scanned-artifact-changed')
            else:
                args.report.write_text(json.dumps(result, sort_keys=True, indent=2) + '\n')
                args.report.chmod(0o600)
            if args.mode == 'publish':
                stage = 'image-publication'
                if args.create_tag and '-' not in args.tag and image.runtipi_bases != {'4.12.0'}:
                    reject('stable-draft-requires-qualified-runtime')
                publish_image(args.oci, digest, args.tag, args.registry_auth, args.commit, args.create_tag,
                              archived_image_digest=args.archived_image_digest)
            elif args.mode == 'publish-candidate':
                stage = 'image-publication'
                publish_image(args.oci, digest, args.tag, args.registry_auth, args.commit,
                              candidate=True, candidate_ref=args.candidate_ref)
        if args.github_output:
            with args.github_output.open('a') as output:
                output.write(f'digest={digest}\n')
        print(json.dumps({'mode': args.mode, **result}, sort_keys=True))
        return 0
    except Rejected as error:
        result = {'passed': False, 'error': str(error)}
        if hasattr(error, 'artifact'):
            result['artifact'] = error.artifact
        print(json.dumps(result))
        return 1
    except (OSError, ValueError, TypeError, KeyError, AttributeError, tarfile.TarError, zipfile.BadZipFile, EOFError, zlib.error) as error:
        print(json.dumps({'passed': False, 'error': 'invalid-or-unreadable-artifact', 'stage': stage, 'exception': type(error).__name__}))
        return 1
    finally:
        if image:
            image.close()


if __name__ == '__main__':
    raise SystemExit(main())
