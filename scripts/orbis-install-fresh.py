#!/usr/bin/env python3
"""Reset controller accounts while retaining installed apps and server storage.

Called only by the stopped-writer replacement transaction, after its verified
backup and unpublished hold check. No signing key or cached credential is
written to the replacement journal.
"""

import hashlib
import hmac
import json
import os
import re
import secrets
import shlex
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
from contextlib import closing
from pathlib import Path


class FreshError(ValueError):
    pass


# Config digests from the official stock 4.12.0 OCI index (amd64 and arm64).
STOCK_412_IMAGES = frozenset({
    "sha256:eafec50a372815ca84d5a501bf479f8a458c00c1bd277ff5536fa6cbcf6810e0",
    "sha256:0b39afdb7a6f9939c52afc20d89fa8919015411d83121e0f1aafedb656a001c6",
})
STOCK_412_INDEX = "sha256:24ec6bbe57f9da03765c6db5bcf7b3914719dba5ec81670ade73d4ae880e5d13"
STOCK_412_MANIFESTS = {
    "amd64": "sha256:b091414c899a18f470fbc64b62e086e2f3a1a7bcb6913df7c607f6cd7e60dcbf",
    "arm64": "sha256:d08eeb69709a5a7c5d1f6d31b98d9b0dba3d59eb18bba4664eafcd8ea89ba62b",
}


def key_hash(key):
    return hashlib.sha256(key.encode()).hexdigest()


def review_digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(',', ':'), ensure_ascii=True).encode('ascii')).hexdigest()


ACCOUNT_QUERY = '''
SELECT jsonb_build_object(
 'users', (SELECT count(*) FROM public."user"),
 'links', (SELECT count(*) FROM public.link),
 'references', (SELECT coalesce(jsonb_agg(conrelid::regclass::text ORDER BY conname), '[]'::jsonb)
   FROM pg_constraint WHERE contype = 'f' AND confrelid = 'public."user"'::regclass),
 'customTriggers', (SELECT count(*) FROM pg_trigger WHERE NOT tgisinternal
   AND tgrelid IN ('public."user"'::regclass, 'public.link'::regclass)),
 'descendants', (SELECT count(*) FROM pg_inherits WHERE inhparent
   IN ('public."user"'::regclass, 'public.link'::regclass)),
 'apps', (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(a) ORDER BY id), '[]'::jsonb)::text, 'UTF8')), 'hex') FROM public.app a),
 'stores', (SELECT encode(sha256(convert_to(coalesce(jsonb_agg(to_jsonb(s) ORDER BY slug), '[]'::jsonb)::text, 'UTF8')), 'hex') FROM public.app_store s)
)
'''
RESET_QUERY = '''
SET statement_timeout = '30s';
SET lock_timeout = '5s';
BEGIN;
LOCK TABLE public.app, public.app_store IN SHARE MODE;
TRUNCATE TABLE ONLY public.link, ONLY public."user" RESTART IDENTITY RESTRICT;
COMMIT;
'''


def accounts(reader, database):
    value = json.loads(reader._read(["exec", database, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "tipi", "-d", "tipi", "-Atqc", ACCOUNT_QUERY]))
    if not isinstance(value, dict) or any(type(value.get(key)) is not int or value[key] < 0 for key in ("users", "links")):
        raise FreshError("Account storage could not be reviewed")
    if value.get("references") != ["link"] or value.get("customTriggers") != 0 or value.get("descendants") != 0:
        raise FreshError("Custom account tables or triggers need a separate Fresh migration review")
    if any(not re.fullmatch(r"[0-9a-f]{64}", str(value.get(key, ""))) for key in ("apps", "stores")):
        raise FreshError("Installed app metadata could not be verified")
    return value


def regular(file, *, optional=False):
    try:
        info = file.lstat()
    except FileNotFoundError:
        if optional:
            return None
        raise FreshError("A required controller state file is missing") from None
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise FreshError("Controller state files must be regular files without additional hard links")
    return info


def environment(root):
    file = root / ".env"
    info = regular(file)
    if info.st_size > 1024 * 1024:
        raise FreshError("The controller environment file exceeds its limit")
    text = file.read_bytes().decode("utf-8")
    matches = list(re.finditer(r"(?m)^[ \t]*(?:export[ \t]+)?JWT_SECRET[ \t]*=[^\r\n]*", text))
    if len(matches) != 1:
        raise FreshError("Fresh migration requires one JWT_SECRET assignment in the controller environment")
    assignment = matches[0].group()
    try:
        parsed = shlex.split(assignment.partition("=")[2], comments=True)
    except ValueError:
        raise FreshError("The controller signing key requires a separate environment review") from None
    if len(parsed) != 1 or not parsed[0] or len(parsed[0]) > 4096:
        raise FreshError("The controller signing key is missing or unsupported")
    return text, parsed[0], matches[0], info


def secret(root):
    return environment(root)[1]


def compose_intent(root, reader):
    command = ["docker", "--context", reader.context, "compose", "--project-name", "runtipi", "-f", str(root / "docker-compose.yml")]
    for file in (root / "user-config/tipi-compose.yml", root / "orbis-compose.yml"):
        if file.is_file():
            command += ["-f", str(file)]
    result = subprocess.run(command + ["config", "--no-interpolate", "--no-env-resolution", "--format", "json"],
                            cwd=root, capture_output=True, text=True, timeout=30, check=False)
    if result.returncode or len(result.stdout) > 8 * 1024 * 1024:
        raise FreshError("Docker Compose could not review the signing-key source")
    core = json.loads(result.stdout).get("services", {}).get("runtipi", {})
    environment = core.get("environment")
    if isinstance(environment, list):
        # Some Compose releases keep sequence form when interpolation is disabled.
        normalized = {}
        for entry in environment:
            if not isinstance(entry, str):
                raise FreshError("Docker Compose returned an invalid controller environment")
            key, separator, value = entry.partition("=")
            if not key or key in normalized:
                raise FreshError("Docker Compose returned an ambiguous controller environment")
            normalized[key] = value if separator else None
        environment = normalized
    if environment is None:
        environment = {}
    if not isinstance(environment, dict):
        raise FreshError("Docker Compose returned an invalid controller environment")
    if "JWT_SECRET" in environment:
        if environment["JWT_SECRET"] not in ("${JWT_SECRET}", "$JWT_SECRET"):
            raise FreshError("A custom signing-key override prevents Fresh migration")
    else:
        files = core.get("env_file", [])
        paths = [item.get("path") if isinstance(item, dict) else item for item in files]
        if paths != [str(root / ".env")]:
            raise FreshError("The controller must load its signing key from the reviewed environment file")


def directory(path):
    if path.is_symlink() or not path.is_dir() or path.resolve(strict=True) != path:
        raise FreshError("Fresh migration needs canonical controller state directories")
    info = path.stat()
    return {"device": info.st_dev, "inode": info.st_ino}


def preference_directories(state):
    for name in ("desktop", "onboarding"):
        target = state / name
        if not target.exists() and not target.is_symlink():
            continue
        directory(target)
        count = 0
        for base, directories, files in os.walk(target):
            for name in directories:
                directory(Path(base) / name)
                count += 1
                if count > 10000:
                    raise FreshError("Account preferences exceed the migration limit")
            for name in files:
                regular(Path(base) / name)
                count += 1
                if count > 10000:
                    raise FreshError("Account preferences exceed the migration limit")


def cache(file, *, clear=False, require_empty=False):
    if type(require_empty) is not bool:
        raise FreshError('Authentication cache verification must be explicit')
    present = regular(file, optional=True) is not None
    sidecars = []
    for suffix in ("-wal", "-shm", "-journal"):
        if regular(Path(str(file) + suffix), optional=True) is not None:
            sidecars.append(suffix)
    if require_empty and sidecars:
        raise FreshError('Authentication cache journals require reconciliation before ownership publication')
    if not present:
        if sidecars:
            raise FreshError("Orphaned authentication cache files need repair before Fresh migration")
        return
    try:
        uri = file.as_uri() + ("?mode=rw" if clear else "?mode=ro")
        with closing(sqlite3.connect(uri, uri=True, timeout=5)) as db:
            if db.execute("PRAGMA quick_check").fetchone() != ("ok",):
                raise FreshError("The controller cache needs repair before Fresh migration")
            tables = db.execute("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").fetchall()
            columns = db.execute("PRAGMA table_info(keyv)").fetchall()
            triggers = db.execute("SELECT count(*) FROM sqlite_master WHERE type='trigger'").fetchone()[0]
            if tables != [("keyv",)] or [item[1] for item in columns] != ["key", "value"] or triggers:
                raise FreshError("An unknown cache format needs a separate Fresh migration review")
            if clear:
                # Read-only WAL checks can create sidecars that block the next ownership check.
                # Let SQLite checkpoint under its own lock. Orbis re-enables WAL on startup.
                db.execute("PRAGMA synchronous=FULL")
                if db.execute("PRAGMA journal_mode=DELETE").fetchone() != ("delete",):
                    raise FreshError("The authentication cache is still in use")
                db.execute("BEGIN IMMEDIATE")
                db.execute("DELETE FROM keyv")
                db.commit()
                if db.execute("SELECT count(*) FROM keyv").fetchone()[0]:
                    raise FreshError("Cached authentication could not be revoked")
            elif require_empty and db.execute("SELECT count(*) FROM keyv").fetchone()[0]:
                raise FreshError('Cached authentication remains after Fresh revocation')
    except sqlite3.Error:
        raise FreshError("The controller authentication cache could not be accessed") from None


def _seal(info):
    return [info.st_dev, info.st_ino, info.st_uid, info.st_gid, info.st_mode,
            info.st_nlink, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def _mount_id(fd):
    if sys.platform != 'linux':
        return None
    with open('/proc/self/fdinfo/' + str(fd), 'rb') as stream:
        body = stream.read(4097)
    matches = re.findall(rb'(?m)^mnt_id:\s*([0-9]+)$', body)
    if len(body) > 4096 or len(matches) != 1:
        raise FreshError("Fresh authentication storage mounts could not be verified")
    return int(matches[0])


def authentication(root, *, clear=False, expected=None):
    """Review/revoke only the known Main passkey file, never recovery material.

    The replacement transaction separately admits/stops all writers and retains a
    verified backup. Unknown entries, changed custody and nested mounts hold the
    stopped installation rather than deleting unreviewed authentication state.
    """
    descriptors = []
    try:
        state = os.open(root / 'state', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
        descriptors.append(state)
        state_info, mount = os.fstat(state), _mount_id(state)
        state_identity = [state_info.st_dev, state_info.st_ino, state_info.st_uid, state_info.st_gid, state_info.st_mode]
        def check_state():
            current = os.open(root / 'state', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC)
            try:
                if (_seal(state_info) != _seal(os.fstat(state)) or _seal(state_info) != _seal(os.fstat(current))
                        or _mount_id(current) != mount):
                    raise FreshError("Authentication storage changed; keep the installation stopped")
            finally:
                os.close(current)
        check_state()
        value = {'state': state_identity, 'mount': mount, 'directory': None, 'passkeys': None}
        try:
            auth = os.open('auth', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC, dir_fd=state)
        except FileNotFoundError:
            if clear and expected != value:
                raise FreshError("Authentication state changed since review; keep the installation stopped")
            check_state()
            return value
        descriptors.append(auth)
        before = os.fstat(auth)
        if (not stat.S_ISDIR(before.st_mode) or stat.S_IMODE(before.st_mode) != 0o700
                or _seal(before) != _seal(os.stat('auth', dir_fd=state, follow_symlinks=False))
                or _mount_id(auth) != _mount_id(state)):
            raise FreshError("Fresh authentication storage requires a separate custody review")
        names = os.listdir(auth)
        if any(name != 'passkeys.json' for name in names):
            raise FreshError("Unknown authentication state needs a separate Fresh migration review")
        value['directory'] = _seal(before)
        if names:
            file = os.open('passkeys.json', os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=auth)
            descriptors.append(file)
            info = os.fstat(file)
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != before.st_uid
                    or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 512 * 1024
                    or _mount_id(file) != _mount_id(auth)):
                raise FreshError("Fresh passkey storage requires a separate custody review")
            total, digest = 0, hashlib.sha256()
            while total <= 512 * 1024:
                block = os.read(file, min(8192, 512 * 1024 + 1 - total))
                if not block:
                    break
                total += len(block)
                digest.update(block)
            if (total != info.st_size or _seal(info) != _seal(os.fstat(file))
                    or _seal(info) != _seal(os.stat('passkeys.json', dir_fd=auth, follow_symlinks=False))):
                raise FreshError("Passkey storage changed during Fresh review")
            value['passkeys'] = {'identity': _seal(info), 'sha256': digest.hexdigest()}
        if (_seal(before) != _seal(os.fstat(auth))
                or _seal(before) != _seal(os.stat('auth', dir_fd=state, follow_symlinks=False))):
            raise FreshError("Authentication state changed during Fresh review")
        if clear:
            if value != expected:
                raise FreshError("Authentication state changed since review; keep the installation stopped")
            check_state()
            if names:
                os.unlink('passkeys.json', dir_fd=auth)
                os.fsync(auth)
            after = os.fstat(auth)
            if (os.listdir(auth) or _seal(after) != _seal(os.stat('auth', dir_fd=state, follow_symlinks=False))
                    or [after.st_dev, after.st_ino, after.st_uid, after.st_gid, after.st_mode]
                    != [before.st_dev, before.st_ino, before.st_uid, before.st_gid, before.st_mode]
                    or _mount_id(auth) != value['mount']):
                raise FreshError("Authentication revocation needs recovery; keep the installation stopped")
            os.fsync(state)
            check_state()
            return {**value, 'directory': _seal(after), 'passkeys': None}
        check_state()
        return value
    except OSError:
        raise FreshError("Authentication revocation needs recovery; keep the installation stopped") from None
    finally:
        for fd in reversed(descriptors):
            os.close(fd)


def cli_credential(volume, *, replace_reviewed=None):
    """Inspect or rotate the one CLI key in a reviewed local Docker volume."""
    path = Path(volume["Source"])
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    name = "cli-secret"
    temporary = None
    created = None
    try:
        if not path.is_absolute() or path.resolve(strict=True) != path:
            raise FreshError("The CLI credential volume path needs review")
        directory_fd = os.open(path, flags)
        try:
            info = os.fstat(directory_fd)
            identity, mount = _seal(info)[:5], _mount_id(directory_fd)
            if stat.S_IMODE(info.st_mode) != 0o700:
                raise FreshError("The CLI credential volume must use private permissions")

            def snapshot(*, prepared=None):
                named = os.open(path, flags)
                try:
                    if _seal(os.fstat(named))[:5] != identity or _mount_id(named) != mount:
                        raise FreshError("The CLI credential volume changed during Fresh migration")
                    # A held directory can retain a pre-write listing on Btrfs.
                    allowed = {name} if prepared is None else {name, prepared}
                    if set(os.listdir(named)) != allowed:
                        raise FreshError("Unexpected CLI credential volume contents need review")
                finally:
                    os.close(named)
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=directory_fd)
                with os.fdopen(fd, "rb") as stream:
                    key_info = os.fstat(stream.fileno())
                    if (not stat.S_ISREG(key_info.st_mode) or key_info.st_nlink != 1 or key_info.st_size != 64
                            or stat.S_IMODE(key_info.st_mode) != 0o600 or key_info.st_uid != info.st_uid
                            or _mount_id(stream.fileno()) != mount):
                        raise FreshError("The CLI credential file needs a separate custody review")
                    body = stream.read(65)
                    key_seal = _seal(key_info)
                    if (not re.fullmatch(rb"[a-f0-9]{64}", body) or _seal(os.fstat(stream.fileno())) != key_seal
                            or _seal(os.stat(name, dir_fd=directory_fd, follow_symlinks=False)) != key_seal):
                        raise FreshError("The CLI credential changed during Fresh migration")
                    return {"directory": identity, "mount": mount, "file": key_seal,
                            "sha256": hashlib.sha256(body).hexdigest()}

            observed = snapshot()
            if replace_reviewed is None:
                return observed
            if observed != replace_reviewed:
                raise FreshError("The CLI credential changed since the protected Fresh review")
            new_key = secrets.token_hex(32)
            new_digest = key_hash(new_key)
            if new_digest == observed["sha256"]:
                raise FreshError("Fresh could not rotate the CLI credential")
            prepared = ".orbis-fresh-cli-" + secrets.token_hex(16)
            fd = os.open(prepared, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                         0o600, dir_fd=directory_fd)
            temporary = prepared
            with os.fdopen(fd, "wb") as stream:
                created = _seal(os.fstat(stream.fileno()))[:2]
                if (os.geteuid(), os.getegid()) != tuple(observed["file"][2:4]):
                    os.fchown(stream.fileno(), *observed["file"][2:4])
                os.fchmod(stream.fileno(), 0o600)
                stream.write(new_key.encode("ascii"))
                stream.flush()
                os.fsync(stream.fileno())
                prepared_identity = _seal(os.fstat(stream.fileno()))
            if (snapshot(prepared=temporary) != observed
                    or _seal(os.stat(temporary, dir_fd=directory_fd, follow_symlinks=False)) != prepared_identity):
                raise FreshError("The CLI credential changed before rotation")
            os.replace(temporary, name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
            temporary = None
            os.fsync(directory_fd)
            rotated = snapshot()
            if rotated["sha256"] != new_digest or rotated["file"][:-1] != prepared_identity[:-1]:
                raise FreshError("Fresh could not verify the rotated CLI credential")
            return rotated
        finally:
            try:
                if temporary is not None and created is not None:
                    try:
                        current = os.stat(temporary, dir_fd=directory_fd, follow_symlinks=False)
                    except FileNotFoundError:
                        pass
                    else:
                        if _seal(current)[:2] == created:
                            os.unlink(temporary, dir_fd=directory_fd)
            finally:
                os.close(directory_fd)
    except OSError:
        raise FreshError("CLI credential rotation needs recovery; preserve the stopped installation") from None


def stock_controller_image(raw):
    image = raw.get("Image")
    if image in STOCK_412_IMAGES:
        return True
    # Docker's containerd store can report an OCI index as the image ID.
    # Bind that ID to the actual platform manifest selected for the container.
    descriptor = raw.get("ImageManifestDescriptor")
    if (image != STOCK_412_INDEX or not isinstance(descriptor, dict)
            or descriptor.get("mediaType") != "application/vnd.oci.image.manifest.v1+json"):
        return False
    platform = descriptor.get("platform")
    if not isinstance(platform, dict) or platform.get("os") != "linux":
        return False
    architecture = platform.get("architecture")
    return isinstance(architecture, str) and architecture in STOCK_412_MANIFESTS and (
        descriptor.get("digest") == STOCK_412_MANIFESTS[architecture]
    )


def stock_generated_key(root, raw, key):
    """Check the mounted key generated after an official stock first boot."""
    if not stock_controller_image(raw) or not re.fullmatch(r"[a-f0-9]{64}", key):
        return False
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC
    try:
        directory_fd = os.open(root / "state", flags | os.O_DIRECTORY)
        try:
            fd = os.open("seed", flags | os.O_NONBLOCK, dir_fd=directory_fd)
            with os.fdopen(fd, "rb") as stream:
                info = os.fstat(stream.fileno())
                mode = stat.S_IMODE(info.st_mode)
                # The stock CLI creates this file as 0644 before applying umask.
                if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size != 64
                        or info.st_uid != os.geteuid() or mode & 0o600 != 0o600 or mode & ~0o644):
                    return False
                seed = stream.read(65)
                if (not re.fullmatch(rb"[a-f0-9]{64}", seed)
                        or _seal(info) != _seal(os.fstat(stream.fileno()))
                        or _seal(info) != _seal(os.stat("seed", dir_fd=directory_fd, follow_symlinks=False))):
                    return False
                return hmac.compare_digest(hmac.digest(seed, b"jwt_secret", "sha256").hex(), key)
        finally:
            os.close(directory_fd)
    except OSError:
        return False


def review(root, reader, raw, database, *, cli_volume=None):
    mounts = {item["Destination"]: item for item in raw["Mounts"]}
    paths = {"state": root / "state", "cache": root / "cache", "environment": root / ".env"}
    for name, destination in (("state", "/data/state"), ("cache", "/cache"), ("environment", "/data/.env")):
        mount = mounts.get(destination, {})
        if mount.get("Type") != "bind" or mount.get("Source") != str(paths[name]) or mount.get("RW") is not True:
            raise FreshError("Custom controller state mounts need a separate Fresh migration review")
    if any(mount.get('Destination') == '/data/state/auth' or str(mount.get('Destination', '')).startswith('/data/state/auth/')
           for mount in raw['Mounts']):
        raise FreshError("Custom authentication mounts need a separate Fresh migration review")
    paths = {"state": directory(paths["state"]), "cache": directory(paths["cache"])}
    preference_directories(root / "state")
    auth = authentication(root)
    cache(root / "cache/cache.sqlite")
    _, key, _, _ = environment(root)
    signing_keys = [item.partition("=")[2] for item in raw["Config"].get("Env", []) if item.startswith("JWT_SECRET=")]
    if signing_keys and signing_keys != [key] and not (
        signing_keys == [""] and cli_volume is not None and stock_generated_key(root, raw, key)
    ):
        raise FreshError("The running controller uses a different signing key from its environment file")
    compose_intent(root, reader)
    result = {"paths": paths, "accounts": accounts(reader, database), "jwtHash": key_hash(key), "authentication": auth}
    if cli_volume is not None:
        result["cliCredential"] = cli_credential(cli_volume)
    return result


def rotate_secret(root, *, before_replace=None, private=False):
    text, _, match, info = environment(root)
    key = secrets.token_hex(64)
    value = text[:match.start()] + "JWT_SECRET=" + key + text[match.end():]
    descriptor, name = tempfile.mkstemp(prefix=".orbis-fresh-env-", dir=root)
    temporary = Path(name)
    try:
        os.fchmod(descriptor, 0o600)
        os.fchown(descriptor, info.st_uid, info.st_gid)
        with os.fdopen(descriptor, "w") as stream:
            stream.write(value)
            stream.flush()
            os.fsync(stream.fileno())
        shutil.copystat(root / ".env", temporary, follow_symlinks=False)
        fd = os.open(temporary, os.O_RDONLY)
        try:
            if private:
                os.fchmod(fd, 0o600)
            os.fsync(fd)
        finally:
            os.close(fd)
        if before_replace is not None:
            # The protected caller records the exact prepared inode and digest
            # before any revocation write. The key itself stays in this file.
            prepared = _seal(regular(temporary))
            before_replace(temporary, key_hash(key))
            if (_seal(regular(temporary)) != prepared or temporary.read_bytes().decode('utf-8') != value
                    or _seal(regular(root / '.env')) != _seal(info)
                    or (root / '.env').read_bytes().decode('utf-8') != text):
                raise FreshError('Signing-key rotation changed after its protected review')
        os.replace(temporary, root / ".env")
        fd = os.open(root, os.O_RDONLY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    finally:
        temporary.unlink(missing_ok=True)
    return key_hash(key)


def reset(root, reader, database, reviewed, *, before_rotation=None, cli_volume=None):
    if {name: directory(root / name) for name in ("state", "cache")} != reviewed["paths"]:
        raise FreshError("Controller state directories changed since review")
    preference_directories(root / "state")
    if 'authentication' not in reviewed or authentication(root) != reviewed['authentication']:
        raise FreshError("Authentication state changed since review; keep the installation stopped")
    before = accounts(reader, database)
    if cli_volume is not None and (before_rotation is None or "cliCredential" not in reviewed
                                   or cli_credential(cli_volume) != reviewed["cliCredential"]):
        raise FreshError("The CLI credential needs a protected Fresh review before reset")
    if cli_volume is None and "cliCredential" in reviewed:
        raise FreshError("The reviewed CLI credential volume is missing")
    # Revoke all credential forms before account IDs can be reused.
    rotated = rotate_secret(root, before_replace=before_rotation, private=cli_volume is not None)
    cli = cli_credential(cli_volume, replace_reviewed=reviewed["cliCredential"]) if cli_volume is not None else None
    cache(root / "cache/cache.sqlite", clear=True)
    cleared_auth = authentication(root, clear=True, expected=reviewed['authentication'])
    for name in ("desktop", "onboarding"):
        target = root / "state" / name
        if target.exists():
            shutil.rmtree(target)
    fd = os.open(root / "state", os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)
    if authentication(root) != cleared_auth:
        raise FreshError("Authentication revocation needs recovery; keep the installation stopped")
    command = ["docker", "--context", reader.context, "exec", database, "psql", "-X", "-v", "ON_ERROR_STOP=1", "-U", "tipi", "-d", "tipi", "-Atqc", RESET_QUERY]
    result = subprocess.run(command, capture_output=True, timeout=45, check=False,
                            pass_fds=(reader.lock_fd,) if getattr(reader, "lock_fd", None) is not None else ())
    if result.returncode:
        raise FreshError("Fresh account reset failed; recover the stopped installation")
    after = accounts(reader, database)
    if authentication(root) != cleared_auth:
        raise FreshError("Authentication revocation needs recovery; keep the installation stopped")
    if after["users"] or after["links"] or any(before[name] != after[name] for name in ("apps", "stores")):
        raise FreshError("Fresh migration did not preserve the installed app metadata")
    if rotated == reviewed["jwtHash"]:
        raise FreshError("The controller signing key was not rotated")
    result = {"accountsRemoved": before["users"], "linksRemoved": before["links"], "jwtHash": rotated, "apps": after["apps"], "stores": after["stores"], "cacheRevoked": True, "passkeysRevoked": True, "reviewSha256": review_digest(reviewed), "authenticationSha256": review_digest(cleared_auth)}
    if cli is not None:
        if cli_credential(cli_volume) != cli:
            raise FreshError("The CLI credential changed during Fresh account reset")
        result["cliCredential"] = cli
    return result
