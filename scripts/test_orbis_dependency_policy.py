"""Keep the bundled build tools and workflow references in their reviewed scope."""

import ast
import json
from pathlib import Path
import re
import unittest


ROOT = Path(__file__).resolve().parents[1]
DOCKERFILES = [ROOT / name for name in ('Dockerfile', 'Dockerfile.dev')]


class DependencyPolicyTests(unittest.TestCase):
    def test_frozen_bun_toolchain_has_one_version(self):
        package = json.loads((ROOT / 'package.json').read_text())
        match = re.fullmatch(r'bun@([0-9]+\.[0-9]+\.[0-9]+)', package['packageManager'])
        self.assertIsNotNone(match)
        version = match.group(1)
        self.assertGreaterEqual(tuple(map(int, version.split('.'))), (1, 4, 4))
        setup = ROOT / '.github/actions/install-dependencies/action.yml'
        action = setup.read_text()
        self.assertRegex(action, r'(?m)^\s+bun-version-file: package\.json$')
        self.assertNotRegex(action, r'(?m)^\s+bun-version:')
        self.assertIn('bun install --frozen-lockfile', action)
        self.assertRegex((ROOT / 'bunfig.toml').read_text(), r'(?m)^linker = "isolated"$')
        images = []
        for path in DOCKERFILES:
            self.assertIn('COPY ./bun.lock ./bunfig.toml ./', path.read_text())
            found = re.search(rf'(?m)^ARG BUN_IMAGE="(oven/bun:{re.escape(version)}-alpine@sha256:[a-f0-9]{{64}})"$',
                              path.read_text())
            self.assertIsNotNone(found, path.name)
            images.append(found.group(1))
        self.assertEqual(images[0], images[1])

    def test_compose_downloads_match_both_release_allowlist_hashes(self):
        source = ast.parse((ROOT / 'scripts/release-artifact-privacy.py').read_text())
        allowlist = next(ast.literal_eval(item.value) for item in source.body if isinstance(item, ast.Assign)
                         and any(isinstance(target, ast.Name) and target.id == 'PUBLIC_BUILD_PATHS'
                                 for target in item.targets))
        builds = []
        for path in DOCKERFILES:
            contents = path.read_text()
            version, = re.findall(r'(?m)^ARG DOCKER_COMPOSE_VERSION="v([0-9]+\.[0-9]+\.[0-9]+)"$', contents)
            self.assertGreaterEqual(tuple(map(int, version.split('.'))), (2, 40, 2))
            artifacts = dict(re.findall(r'(docker-compose-linux-(?:aarch64|x86_64)); expected=([a-f0-9]{64})', contents))
            self.assertEqual(set(artifacts), {'docker-compose-linux-aarch64', 'docker-compose-linux-x86_64'})
            self.assertEqual(set(artifacts.values()), allowlist['usr/local/bin/docker-compose'])
            self.assertIn('sha256sum -c -', contents)
            builds.append((version, artifacts))
        self.assertEqual(builds[0], builds[1])

    def test_external_actions_are_pinned(self):
        for path in sorted((ROOT / '.github').rglob('*.yml')):
            for number, line in enumerate(path.read_text().splitlines(), 1):
                entry = re.fullmatch(r'\s*(?:-\s*)?uses:\s*([^#]+)(?:\s*#.*)?', line)
                if entry is None:
                    continue
                action = entry.group(1).strip().strip('"\'')
                if not action.startswith('./'):
                    self.assertRegex(action, r'^[^@\s]+@[a-f0-9]{40}$', f'{path.relative_to(ROOT)}:{number}')


if __name__ == '__main__':
    unittest.main()
