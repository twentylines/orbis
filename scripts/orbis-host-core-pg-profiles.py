"""Closed PostgreSQL execution recipes; metadata selection grants no restore authority."""
from types import MappingProxyType


PG17_ARM64_IMAGE = 'sha256:b0f9560a2de083e2cc7382e75f808c7381a32852a7ec49117deedb300e552b24'
PG14_AMD64_IMAGE = 'sha256:d462928b1898dd74b749ef486797968828c1e7fc9befb5e5ca03a33bfbc32d64'
TOOLS = frozenset({'postgres', 'initdb', 'createdb', 'psql', 'pg_controldata', 'pg_dump', 'pg_restore'})
BASE_FIELDS = frozenset({'profileId', 'imageId', 'os', 'architecture', 'major', 'uid', 'gid'})
_PROFILES = MappingProxyType({
    'pg17-alpine-arm64.v1': MappingProxyType({
        'imageId': PG17_ARM64_IMAGE, 'os': 'linux', 'architecture': 'arm64', 'major': 17, 'uid': 70, 'gid': 70,
        'bin': '/usr/local/bin', 'locales': frozenset({'C', 'POSIX', 'C.UTF-8', 'C.utf8', 'en_US.utf8', 'en_US.UTF-8'}),
    }),
    'pg14-debian-amd64.v1': MappingProxyType({
        'imageId': PG14_AMD64_IMAGE, 'os': 'linux', 'architecture': 'amd64', 'major': 14, 'uid': 999, 'gid': 999,
        'bin': '/usr/lib/postgresql/14/bin', 'locales': frozenset({'C', 'C.utf8', 'en_US.utf8', 'POSIX'}),
    }),
})

# Docker image stores report either the verified index, platform manifest, or
# config identity for the exact installer image. These extra identities are
# scoped to first-party credential recovery, which does not run SQL tools.
_RECOVERY_PG17_IMAGES = MappingProxyType({
    'amd64': frozenset({
        PG17_ARM64_IMAGE,
        'sha256:aa90e97ee862e558111d34cfb8b2c4bec768c2b039fb791341686928560263b3',
        'sha256:79bd7c99e923138f136f8009d6bffa66e21e9d4fda5c0c561b00fc9c90cfe537',
    }),
    'arm64': frozenset({
        PG17_ARM64_IMAGE,
        'sha256:0b2882c46a2b8d8e148431b333394348cf4d7f15aec6df7f17d51dc641e56cfa',
        'sha256:25a89970a83255ae96484d709005bb35aa71f7455f941bc1634514f31c5d5c62',
    }),
})


class ProfileError(ValueError):
    pass


def fail():
    return ProfileError('No bounded PostgreSQL execution recipe matches the exact image and platform')


def execution_image_profile(image):
    if (not isinstance(image, dict) or not isinstance(image.get('Config'), dict) or image['Config'].get('Volumes') != {'/var/lib/postgresql/data': {}}):
        raise fail()
    for identifier, recipe in _PROFILES.items():
        if (image.get('Id') == recipe['imageId'] and image.get('Os') == recipe['os']
                and image.get('Architecture') == recipe['architecture']):
            return {'profileId': identifier, **{key: recipe[key] for key in BASE_FIELDS - {'profileId'}}}
    raise fail()


def recovery_image_profile(image):
    """Identify the installed database image without admitting a restore recipe."""
    if isinstance(image, dict) and image.get('Os') == 'linux':
        architecture = image.get('Architecture')
        identity = image.get('Id')
        config = image.get('Config')
        if (type(architecture) is str and type(identity) is str and isinstance(config, dict)
                and identity in _RECOVERY_PG17_IMAGES.get(architecture, ())
                and config.get('Volumes') == {'/var/lib/postgresql/data': {}}):
            return {'profileId': f'pg17-alpine-{architecture}.v1', 'imageId': identity, 'os': 'linux',
                    'architecture': architecture, 'major': 17, 'uid': 70, 'gid': 70}
    return execution_image_profile(image)


def _recipe(profile):
    if not isinstance(profile, dict) or not isinstance(profile.get('profileId'), str):
        raise fail()
    recipe = _PROFILES.get(profile['profileId'])
    if recipe is None:
        raise fail()
    expected = {'profileId': profile['profileId'], **{key: recipe[key] for key in BASE_FIELDS - {'profileId'}}}
    if (any(key not in profile or type(profile[key]) is not type(value) or profile[key] != value
            for key, value in expected.items())):
        raise fail()
    return recipe


def image_for_profile(profile):
    recipe = _recipe(profile)
    return {'Id': recipe['imageId'], 'Os': recipe['os'], 'Architecture': recipe['architecture'],
            'Config': {'Volumes': {'/var/lib/postgresql/data': {}}}}


def binary_for(profile, tool):
    recipe = _recipe(profile)
    if not isinstance(tool, str) or tool not in TOOLS:
        raise fail()
    return recipe['bin'] + '/' + tool


def locales_for(profile):
    return _recipe(profile)['locales']
