"""Bounded image recipes; metadata checks do not qualify native restore execution."""
import importlib.util
from pathlib import Path
import unittest


spec = importlib.util.spec_from_file_location('pg_execution_profile_tests', Path(__file__).with_name('orbis-host-core-pg-profiles.py'))
P = importlib.util.module_from_spec(spec)
spec.loader.exec_module(P)


def image(major):
    return {'Id': P.PG14_AMD64_IMAGE if major == 14 else P.PG17_ARM64_IMAGE, 'Os': 'linux',
            'Architecture': 'amd64' if major == 14 else 'arm64',
            'Config': {'Volumes': {'/var/lib/postgresql/data': {}}}}


class ExecutionProfileTests(unittest.TestCase):
    def test_exact_two_profiles_and_base_shape(self):
        for major, identifier, owner in [(14, 'pg14-debian-amd64.v1', 999), (17, 'pg17-alpine-arm64.v1', 70)]:
            with self.subTest(major=major):
                profile = P.execution_image_profile(image(major))
                self.assertEqual(set(profile), P.BASE_FIELDS)
                self.assertEqual(profile['profileId'], identifier)
                self.assertEqual((profile['major'], profile['uid'], profile['gid']), (major, owner, owner))
                self.assertEqual(P.image_for_profile(profile), image(major))

    def test_unknown_image_platform_volume_and_missing_config_refuse(self):
        for major in (14, 17):
            for changes in ({'Id': 'postgres:14'}, {'Id': 'sha256:' + 'f' * 64}, {'Os': 'darwin'},
                            {'Architecture': 'amd64' if major == 17 else 'arm64'}, {'Config': None},
                            {'Config': {}}, {'Config': {'Volumes': {'/var/lib/postgresql/data': {}, '/other': {}}}}):
                with self.subTest(major=major, changes=changes), self.assertRaises(ValueError):
                    P.execution_image_profile(image(major) | changes)
        for value in (None, [], 'postgres:14'):
            with self.subTest(value=value), self.assertRaises(ValueError):
                P.execution_image_profile(value)

    def test_exact_installer_postgres_identities_are_available_to_recovery_only(self):
        identities = {
            'amd64': ('sha256:aa90e97ee862e558111d34cfb8b2c4bec768c2b039fb791341686928560263b3',
                       'sha256:79bd7c99e923138f136f8009d6bffa66e21e9d4fda5c0c561b00fc9c90cfe537'),
            'arm64': ('sha256:0b2882c46a2b8d8e148431b333394348cf4d7f15aec6df7f17d51dc641e56cfa',
                       'sha256:25a89970a83255ae96484d709005bb35aa71f7455f941bc1634514f31c5d5c62'),
        }
        for architecture, platform_ids in identities.items():
            for image_id in (P.PG17_ARM64_IMAGE, *platform_ids):
                observed = image(17) | {'Id': image_id, 'Architecture': architecture}
                profile = P.recovery_image_profile(observed)
                self.assertEqual(profile, {'profileId': f'pg17-alpine-{architecture}.v1', 'imageId': image_id,
                                           'os': 'linux', 'architecture': architecture, 'major': 17, 'uid': 70, 'gid': 70})
                if architecture == 'amd64' or image_id != P.PG17_ARM64_IMAGE:
                    with self.assertRaises(ValueError):
                        P.binary_for(profile, 'postgres')
            other = 'arm64' if architecture == 'amd64' else 'amd64'
            for value in (image(17) | {'Id': platform_ids[0], 'Architecture': other},
                          image(17) | {'Id': 'sha256:' + 'f' * 64, 'Architecture': architecture}):
                with self.subTest(value=value), self.assertRaises(ValueError):
                    P.recovery_image_profile(value)
        self.assertEqual(P.recovery_image_profile(image(14)), P.execution_image_profile(image(14)))

    def test_profile_identity_changes_refuse_before_binary_selection(self):
        profile = P.execution_image_profile(image(14))
        for key, value in [('major', 17), ('major', True), ('uid', 70), ('gid', 0), ('architecture', 'arm64'),
                           ('profileId', 'pg14-debian-arm64.v1'), ('profileId', []), ('imageId', P.PG17_ARM64_IMAGE)]:
            with self.subTest(key=key, value=value), self.assertRaises(ValueError):
                P.binary_for(profile | {key: value}, 'postgres')

    def test_fixed_tools_cannot_select_path_or_options(self):
        for major, directory in [(14, '/usr/lib/postgresql/14/bin'), (17, '/usr/local/bin')]:
            profile = P.execution_image_profile(image(major))
            for tool in P.TOOLS:
                self.assertEqual(P.binary_for(profile, tool), directory + '/' + tool)
            for tool in ('../sh', 'bash', '--help', '/usr/bin/postgres', None, []):
                with self.subTest(tool=tool), self.assertRaises(ValueError):
                    P.binary_for(profile, tool)

    def test_returned_parameters_cannot_mutate_registry(self):
        first = P.execution_image_profile(image(14));first['uid'] = 0
        self.assertEqual(P.execution_image_profile(image(14))['uid'], 999)
        with self.assertRaises(TypeError):
            P._PROFILES['pg14-debian-amd64.v1']['uid'] = 0
        with self.assertRaises(TypeError):
            P._PROFILES['invented'] = {}

    def test_locale_sets_are_immutable_and_14_is_exact(self):
        locales = P.locales_for(P.execution_image_profile(image(14)))
        self.assertEqual(locales, {'C', 'C.utf8', 'en_US.utf8', 'POSIX'})
        with self.assertRaises(AttributeError):
            locales.add('C.UTF-8')


if __name__ == '__main__':
    unittest.main()
