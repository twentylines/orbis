"""Keep detached Core proof outside the disposable fixture's release transport."""

import base64
import json
import os
import re


CASE = 'local-recovery-paired-install'
SENTINEL_PACKAGES = {
    '50488543142': {'version': '0.1.0-dev.65',
                    'sha256': '8ea3ad93194052c50edceb95b6f48d603517c12e22d369e2799ca9b910fa2a6f',
                    'sourceCommit': 'f7a5946c7b03258f63ccf90525589e2c3bdb3fd5'},
    '50484887549': {'version': '0.1.0-dev.64',
                    'sha256': '4c90aa0c2c4c41516decbe1044ed9e2ba5269319f6293d2f64100c6cb0158215',
                    'sourceCommit': 'bc74be001e5feebfcde1bd6ce34dec8a48b84e7c'},
    '50333013946': {'version': '0.1.0-dev.63',
                    'sha256': 'd7ab64df15d75ce2ae787a546a51b84823defe43a96e010df15960a7635bc85b',
                    'sourceCommit': '62eb86109d369e99589584e836b390448d2282c6'},
    '49762520967': {'version': '0.1.0-dev.62',
                    'sha256': '520a04548da960f490d59c0bb5cdf3545bedd72dbe9dc86681783e7183ff0555',
                    'sourceCommit': 'daef137106257a6c6af6a622a52b2156b73d99e2'},
    '49191741775': {'version': '0.1.0-dev.58',
                    'sha256': 'ff07c9818e250ba85e56186edddfe3ce3a8dd401f34f120b6e85063e37751c31',
                    'sourceCommit': '7efa8810c23cd853d924b045c4b6be9401a485e5'},
    '49099207264': {'version': '0.1.0-dev.57',
                    'sha256': 'a6cfec2e41f4e4cdf04d3915b60397cf5550f56988ee51360c9826449eb01420',
                    'sourceCommit': 'd502d26570787cb9626a15d99ae1f4ebaaf431c8'},
    '47601408069': {'version': '0.1.0-dev.56',
                    'sha256': '28c170ee0555264c970a1865debe37ac14289f1d768285d60f0a052c3408012b',
                    'sourceCommit': 'bd94911e6694a642f59e72a0df5ad0bdfa1a5c54'},
    '47583770950': {'version': '0.1.0-dev.51',
                    'sha256': 'd9cc4a1e47d63012a4bad9369951aa80c73a3248f0690679f371990e2ad97b0a',
                    'sourceCommit': 'ea37dc7ec451a22cfc8010ed97fefc53ae22f97d'},
    '47557271015': {'version': '0.1.0-dev.50',
                    'sha256': '42e74bfdc45c6a5cdd1f5107f438622e34b385383f7de9b6e985213add3bde54',
                    'sourceCommit': '052ef60c8b2af4ca0905313285179d5fe42c2355'},
    '47550501993': {'version': '0.1.0-dev.48',
                    'sha256': '9b5f8859db40fef55fbcb2b419b13c57a8816f7e069071f3080d54964e8d2ff6',
                    'sourceCommit': 'a1268fcf981d45b11aa273d4c971102abeb626ec'},
    '47542601105': {'version': '0.1.0-dev.45',
                    'sha256': '645dcc1fbc68aef41f1accbc4b837e34c3937a196ffb5efa6bf37c996fc2eb57',
                    'sourceCommit': 'caf475d2c91d7ccbd93926c44fbda2e26d2e5c0d'},
    '47527506095': {'version': '0.1.0-dev.43',
                    'sha256': 'fa4dc84c9ab84fb48ad95f5ba10e740fdb6f58d00e1c19209bdec995f4b10c4a',
                    'sourceCommit': '4bb11dff9587879951de77685a4c0125fa125d95'},
    '47523620535': {'version': '0.1.0-dev.40',
                    'sha256': '00bfe2251f5d8939e6882ab717c88f720196670e35c1fa9311fabcd77ace3a2e',
                    'sourceCommit': '0779824e898faabaef063b52e73e218f213bbf25'},
    '47496113134': {'version': '0.1.0-dev.39',
                    'sha256': '4e7eaf6870e156592c45e0ee665efa87dd6cdd72b8d67fae98a135a8b97f16ce',
                    'sourceCommit': '31889ef15bf3fa68d88ed0127fb9d474e535fc07'},
    '47462954071': {'version': '0.1.0-dev.38', 'sha256': '2b207bc471ae3027cbf7abaa64451520b34d8be75e30d2eb62c91c6f43249aac', 'sourceCommit': '993b4f2b395abe8478985bb6f15081b988c53af6'},
    '47461134519': {'version': '0.1.0-dev.37', 'sha256': '2b1d46f4de902e02ebf52236ab4ac1b6aca414b6cd56e8a98446026b5d9b0691', 'sourceCommit': '83666e1a937592b8b9a707cddff5401cd3f31f13'},
    '47445835977': {'version': '0.1.0-dev.36',
                    'sha256': '3789f31aaf6d767c9c0b86a74964a80c812e0b10b79b662b201d0787c6b51a64',
                    'sourceCommit': '397da6c50658b83db0dee77049bd41d675323c91'},
    '47369105432': {'version': '0.1.0-dev.34',
                    'sha256': 'ca7dd0e6181f18612254f51928a7abdbf317987d3bcfc0cadd5ac4960f3e18e3',
                    'sourceCommit': 'f2fe16ce86fc03947c200389a59945c9c52ac0cb'},
    '47400776479': {'version': '0.1.0-dev.35',
                    'sha256': '219f608409af14ed3ab13474f9aca80de976c6405debd49324a55f38d5a0bf3c',
                    'sourceCommit': 'a71cf0ffeb8f220a29042ab0812313ffad022193'},
}
PREDICATE = 'https://slsa.dev/provenance/v1'
MAX_RESPONSE = 4 * 1024 * 1024
MAX_BUNDLES = 10
MANIFEST = 'qualified-release-manifest.json'
MANIFESTS = {MANIFEST, 'release-manifest.json'}


def select_bundle(response, expected, invocation):
    if not 0 < len(response) <= MAX_RESPONSE:
        raise ValueError('paired-publisher-response-size-refused')
    records = json.loads(response)['attestations']
    if not isinstance(records, list) or not 0 < len(records) <= MAX_BUNDLES:
        raise ValueError('paired-publisher-response-count-refused')
    selected = []
    for record in records:
        bundle = record['bundle']
        envelope = bundle['dsseEnvelope']
        statement = json.loads(base64.b64decode(envelope['payload'], validate=True))
        if statement.get('predicateType') != PREDICATE:
            continue
        if statement['predicate']['runDetails']['metadata']['invocationId'] != invocation:
            continue
        if envelope.get('payloadType') != 'application/vnd.in-toto+json':
            raise ValueError('paired-publisher-envelope-refused')
        subjects = statement['subject']
        if len(subjects) != len(expected) or any(entry not in subjects for entry in expected):
            raise ValueError('paired-publisher-subjects-refused')
        selected.append(bundle)
    if len(selected) != 1:
        raise ValueError('paired-publisher-selection-refused')
    return (json.dumps(selected[0], separators=(',', ':')) + '\n').encode()


def fetch_bundle(runtime, gh, assets, pin, attempt):
    expected = [{'name': item['name'], 'digest': {'sha256': item['digest'].removeprefix('sha256:')}}
                for item in assets]
    manifest, = (item['digest']['sha256'] for item in expected if item['name'] in MANIFESTS)
    run = pin[-1]
    runtime.require(type(attempt) is int and 0 < attempt < 10**9 and type(run) is int and run > 0
                    and len(expected) == 4 and re.fullmatch(r'[a-f0-9]{64}', manifest),
                    'paired-publisher-acquisition-refused')
    invocation = f'https://github.com/{runtime.REPO}/actions/runs/{run}/attempts/{attempt}'
    route = f'repos/{runtime.REPO}/attestations/sha256:{manifest}?per_page={MAX_BUNDLES}'
    return select_bundle(gh('api', route, limit=MAX_RESPONSE), expected, invocation)


def acquire(runtime, root, gh, assets, pin, attempt):
    runtime.require(sum(item['name'] == MANIFEST for item in assets) == 1, 'paired-publisher-manifest-refused')
    bundle = fetch_bundle(runtime, gh, assets, pin, attempt)
    root.mkdir(mode=0o700)
    with (root / 'attestations.jsonl').open('xb') as output:
        os.fchmod(output.fileno(), 0o600)
        output.write(bundle)
    scope = {'run': pin[-1], 'attempt': attempt, 'commit': pin[1], 'bundleSha256': runtime.sha(bundle)}
    with (root / 'selection.json').open('x', encoding='ascii') as output:
        os.fchmod(output.fileno(), 0o600)
        json.dump(scope, output)
    return bundle


def copy_to_fixture(runtime, transport, root, destination, target):
    root = transport.private_directory(root)
    runtime.require({item.name for item in root.iterdir()} == {'attestations.jsonl', 'selection.json'},
                    'paired-publisher-inventory-refused')
    bundle = transport.read(root / 'attestations.jsonl', MAX_RESPONSE)
    scope = json.loads(transport.read(root / 'selection.json', 4096))
    attempt = scope['attempt']
    runtime.require(type(attempt) is int and 0 < attempt < 10**9 and scope == {
        'run': target[-1], 'attempt': attempt, 'commit': target[1], 'bundleSha256': runtime.sha(bundle),
    }, 'paired-publisher-target-refused')
    destination.mkdir(mode=0o700)
    path = destination / 'attestations.jsonl'
    with path.open('xb') as output:
        os.fchmod(output.fileno(), 0o600)
        output.write(bundle)
    return str(attempt), path
