#!/usr/bin/env python3
"""Verify the Sentinel toolkit fetched by the Core installer before a release build."""

import hashlib
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import re
import sys
from urllib.request import Request, urlopen


SCRIPTS = Path(__file__).resolve().parents[2] / 'scripts'
SPEC = spec_from_file_location('orbis_upgrade_launcher', SCRIPTS / 'orbis-host-upgrade-launcher.py')
assert SPEC and SPEC.loader
LAUNCHER = module_from_spec(SPEC)
SPEC.loader.exec_module(LAUNCHER)
REPOSITORY = 'https://raw.githubusercontent.com/twentylines/orbis-sentinel'
REQUIRED = {'LICENSE', 'activate_release.py', 'bootstrap_verifier.py', 'stage_release.py', 'verify_release.py'}


def read_source(url, size):
    request = Request(url, headers={'User-Agent': 'Orbis-release-toolkit-preflight/1'})
    with urlopen(request, timeout=12) as response:
        return response.read(size + 1)


def verify_toolkit(installer, fetch=read_source):
    source = LAUNCHER.literal(installer, 'TOOLKIT_COMMIT')
    toolkit = LAUNCHER.literal(installer, 'TOOLKIT')
    if (type(source) is not str or not re.fullmatch(r'[0-9a-f]{40}', source)
            or type(toolkit) is not dict or not REQUIRED <= toolkit.keys() or len(toolkit) > 16):
        raise ValueError('Invalid Sentinel installer toolkit selection.')
    for name, pin in toolkit.items():
        if (type(name) is not str
                or (name != 'LICENSE' and not re.fullmatch(r'[a-z][a-z0-9_]{0,60}\.py', name))
                or type(pin) is not tuple or len(pin) != 2):
            raise ValueError('Invalid Sentinel installer toolkit entry.')
        size, digest = pin
        if (type(size) is not int or not 0 < size <= 1024 * 1024
                or type(digest) is not str or not re.fullmatch(r'[0-9a-f]{64}', digest)):
            raise ValueError(f'Invalid Sentinel installer toolkit pin for {name}.')
        file = name if name == 'LICENSE' else 'packaging/' + name
        try:
            body = fetch(f'{REPOSITORY}/{source}/{file}', size)
        except OSError as error:
            raise ValueError(f'Could not read the pinned Sentinel toolkit file {name}.') from error
        if len(body) != size or hashlib.sha256(body).hexdigest() != digest:
            raise ValueError(f'Sentinel toolkit pin for {name} differs from source commit {source}.')
    return len(toolkit)


def main():
    try:
        checked = verify_toolkit((SCRIPTS / 'orbis-sentinel-install.py').read_bytes())
    except (OSError, SyntaxError, TypeError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    print(f'Verified all {checked} Sentinel toolkit files at the pinned source commit.')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
