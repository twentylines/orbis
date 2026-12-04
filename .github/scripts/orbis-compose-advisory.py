"""Bind the reviewed Go parser finding to the exact effective Compose executable."""

import hashlib
import json
from pathlib import Path
import re
import sys
import tarfile

# The official v5.8.1 Linux binaries have symbol tables and contain no x/net/html
# symbols. GO-2026-6860 identifies the parser as the affected package.
COMPOSE_BINARIES = {
    'amd64': 'cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359',
    'arm64': 'e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce',
}
TARGET = 'usr/local/bin/docker-compose'
ADVISORY = 'CVE-2026-78661'


def reviewed_layer(layout, manifest, report, arch):
    findings = [item for result in report['Results']
                if result.get('Target') == TARGET and result.get('Type') == 'gobinary'
                for item in result.get('Vulnerabilities', [])
                if (item.get('VulnerabilityID'), item.get('PkgName'), item.get('InstalledVersion')) ==
                (ADVISORY, 'golang.org/x/net', 'v0.60.0')]
    if len(findings) != 1:
        return ''
    layer = findings[0].get('Layer', {}).get('Digest', '')
    if not re.fullmatch(r'sha256:[a-f0-9]{64}', layer) or layer not in {item['digest'] for item in manifest['layers']}:
        return ''
    with tarfile.open(layout / 'blobs' / 'sha256' / layer.split(':')[1], 'r:*') as archive:
        matches = [member for member in archive if member.name.removeprefix('./') == TARGET]
        if len(matches) != 1 or not matches[0].isreg() or not 0 < matches[0].size <= 128 * 1024 * 1024:
            return ''
        with archive.extractfile(matches[0]) as stream:
            if hashlib.file_digest(stream, 'sha256').hexdigest() == COMPOSE_BINARIES[arch]:
                return layer
    return ''


if __name__ == '__main__':
    layout, manifest, report, arch = sys.argv[1:]
    print(reviewed_layer(Path(layout), json.loads(Path(manifest).read_bytes()), json.loads(Path(report).read_bytes()), arch))
