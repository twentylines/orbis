"""Verify first localhost recovery registration on an exact signed fresh install."""

import json
import os
from types import SimpleNamespace


def verify(runtime, release, target, baseline, result):
    channel = 'nightly' if '-' in target[0] else 'stable'
    selection, selection_sha = runtime.executed_launcher(release, 'source', target, channel=channel)
    launcher = runtime.load('orbis-host-upgrade-launcher')
    for name, (size, digest) in release[2].items():
        body = launcher.read_file(selection / name, max(1, size))
        runtime.require((len(body), runtime.sha(body)) == (size, digest), 'local-recovery-extraction-refused')
    source = selection / 'scripts'
    product = runtime.load('orbis-host-recovery-admission', source)
    host = runtime.load('orbis-host', source)
    root = runtime.ROOT
    scope = SimpleNamespace(root=root, context='default', HOST=host)
    namespace = host.AUTHORITY.LAYOUT.namespace(root)

    def read(name):
        return product._origin_read_file(operation / name, 65536)

    drafts = list((namespace / product.ORIGIN_LOCAL_REVIEWS).iterdir())
    runtime.require(len(drafts) == 1 and product.valid_hash(drafts[0].name), 'local-recovery-review-count-refused')
    operation = drafts[0]
    request_body, review_body, approved_body = (read(name) for name in ('request.json', 'review.json', 'approval.json'))
    request, review, approved = map(json.loads, (request_body, review_body, approved_body))
    observed = product.OriginObservations(scope)
    daemon = observed.local_daemon()
    product._origin_request(request, operation.name, root, 'default', daemon)
    binding = {'operationId': operation.name, 'installationId': request['installationId'],
               'reviewSha256': runtime.sha(review_body)}
    runtime.require(
        request['schema'] == product.ORIGIN_LOCAL_REQUEST
        and request['origin'] == product.LOCAL_RECOVERY_ORIGIN
        and request['address'] == product.LOCAL_RECOVERY_BIND
        and review['schema'] == product.ORIGIN_REVIEW
        and review['requestSha256'] == runtime.sha(request_body)
        and review['operationId'] == operation.name
        and review['installationId'] == request['installationId']
        and review['origin'] == request['origin']
        and review['priorOriginFields'] == {'dotenv': False, 'container': False}
        and all(review[key] is None for key in ('oldOrigin', 'oldHistorySha256', 'oldAdmissionSha256', 'priorJournal'))
        and approved == {'schema': product.ORIGIN_APPROVAL, **binding, 'approvalId': product.digest(
            ['orbis.recovery-default-local-approval.v1', operation.name, binding['reviewSha256']])},
        'local-recovery-first-approval-refused',
    )
    with product._origin_retained_source(scope, selection_sha, review['custody']['hostCopySha256']) as (retained, check):
        runtime.require(retained == review['custody'], 'local-recovery-source-custody-refused')
        edge = observed.registered_edge(request, live=True)
        ingress = json.loads(read('ingress-receipt.json'))
        runtime.require(
            edge == review['edge']
            and ingress == {'schema': product.ORIGIN_INGRESS, **binding, 'approvalSha256': runtime.sha(approved_body),
                            'guardSha256': None, 'ingress': product.LOCAL_ORIGIN_INGRESS,
                            'evidence': product.LOCAL_ORIGIN_EVIDENCE, 'edge': edge},
            'local-recovery-ingress-receipt-refused',
        )
        main = observed.named('runtipi')
        runtime.require(main is not None and main.get('State', {}).get('Running') is True
                        and product._origin_prior_runtime(main) == review['priorMain'],
                        'local-recovery-running-controller-changed')
        check()

    runtime.require(not any(os.path.lexists(path) for path in (product.RECOVERY_CONFIG, operation / 'intent.json',
                    operation / 'complete.json', namespace / product.HISTORY)),
                    'local-recovery-registration-started-worker')
    after = runtime.check_host(target)
    runtime.require(after.get('job') is None and baseline.get('job') is None, 'local-recovery-dispatched-update')
    result.update(localRecoveryRegistrationVerified=True, localRecoveryTransportVerified=True,
                  localRecoveryWorkerEnrolled=False, installedChannel=channel,
                  target=target[0], targetCommit=target[1], targetDigest=target[2])
