#!/usr/bin/env python3
"""Durable progress responder for scoped controller updates on standard Traefik."""
import json
import os
import re
import select
import subprocess
import time


def load(name, key):
    spec = importlib.util.spec_from_file_location(key, Path(__file__).with_name(name))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


# The standalone wake worker never installs, inspects or recovers an update.
# Keep the restore drivers and their dependency trees out of its address space.
if __name__ != '__main__':
    import copy
    import hashlib
    import importlib.util
    import itertools
    import secrets
    import stat
    import uuid
    from pathlib import Path

    DRIVER = load('orbis-host-retained-restore-runtime.py', 'orbis_driver_for_core_overlay')
    DISCOVERY = load('orbis-host-discovery.py', 'orbis_discovery_for_core_overlay')
SCHEMA = 'orbis.core-maintenance-overlay.v1'
ACCEPTANCE = 'orbis.core-maintenance-acceptance.v1'
CORE_DATA_DIRECTORIES = ('/app-data', '/data/apps', '/data/user-config', '/data/state', '/data/repos')
LEGACY_BROWSER_RESPONDER = 'f1cda28a71de53e7ba6876cf2173939430c773a19b3fe7df24fbea6eaa84a697'


def boot_identity():
    value = Path('/proc/sys/kernel/random/boot_id').read_text(encoding='ascii').strip()
    if str(uuid.UUID(value)) != value:
        raise ValueError('Core maintenance boot identity is invalid')
    return value


class CoreOverlay:
    def __init__(self, service):
        self.service, self.host = service, service.HOST
        self.root, self.context, self.state = service.root, service.context, service.state_dir
        self.authority = self.host.AUTHORITY
        self.P = self.host.IDENTITY.PUBLICATION
        self.runtime = DRIVER.DockerRestoreRuntime(self)

    def ensure_console(self, target, html):
        # Only the document returned by the local, peer-checked Sentinel socket
        # may be published. No socket, host credentials or app data in this service.
        import base64
        import tempfile
        body = html.encode('utf-8')
        scripts = re.findall(rb'<script type="module">([\s\S]*?)</script>', body)
        if not body.startswith(b'<!doctype html>') or len(body) > 1024 * 1024 or len(scripts) != 1:
            raise ValueError('Invalid recovery document')
        script = base64.b64encode(hashlib.sha256(scripts[0]).digest()).decode()
        policy = (f"default-src 'none'; script-src 'sha256-{script}'; style-src 'unsafe-inline'; "
                  "font-src data:; img-src 'self' data:; connect-src 'self'; base-uri 'none'; "
                  "frame-ancestors 'none'; form-action 'none'")
        source = self.runtime.inspect(target)
        config = self.runtime.overlay_preflight(source, policy='controller-overlay.v1')
        docker = ['/usr/bin/docker', '--context', self.context]
        service = 'orbis-sentinel-console'
        network = config['network']
        labels = {'traefik.enable': 'true', 'traefik.docker.network': network,
                  'traefik.http.services.' + service + '.loadbalancer.server.port': '3000'}
        for name, router in config['routers'].items():
            prefix = 'traefik.http.routers.' + service + '-' + name + '.'
            labels.update({prefix + 'rule': '(' + router['rule'] + ') && (Path(`/recovery/`) || Path(`/recovery`))',
                           prefix + 'entrypoints': router['entrypoint'], prefix + 'service': service,
                           prefix + 'priority': str(router['priority'] + 1)})
            if router['tls']:
                labels[prefix + 'tls'] = 'true'
        digest = hashlib.sha256(body).hexdigest()
        labels['io.orbis.sentinel.console'] = digest
        labels['io.orbis.role'] = 'controller'
        current = subprocess.check_output([*docker, 'ps', '-aq', '--no-trunc', '--filter', 'name=^/' + service + '$'],
                                          timeout=8, text=True).strip()
        if current:
            old = self.runtime.inspect(current)
            tag = old['Config']['Labels'].get('io.orbis.sentinel.console', '')
            if (old['Name'] != '/' + service or not re.fullmatch('[a-f0-9]{64}', tag)
                    or old['Config']['Entrypoint'] != ['/usr/local/bin/orbis-wake']):
                raise ValueError('Recovery listener name is in use')
            # The listener is owned by Sentinel. Its content and routing, not
            # the current dashboard image, determine when it needs replacing.
            # Earlier Orbis releases may not even contain the console binary.
            if old['State']['Running'] and labels.items() <= old['Config']['Labels'].items():
                return
        # Label a disposable public copy for SELinux. Never relabel the signed
        # release, which stays private and can rotate while the listener runs.
        path = self.state / 'sentinel-console.html'
        with tempfile.NamedTemporaryFile(dir=self.state, delete=False) as out:
            out.write(body)
            out.flush()
            os.fsync(out.fileno())
            os.fchmod(out.fileno(), 0o444)
        os.replace(out.name, path)
        command = [*docker, 'run', '-d', '--restart=unless-stopped', '--pull=never', '--network', network,
                   '--name', service, '--user=65534:65534', '--read-only', '--cap-drop=ALL',
                   '--security-opt=no-new-privileges', '--pids-limit=16', '--memory=16m', '--no-healthcheck',
                   '--log-driver=none', '-v', str(path) + ':/sentinel.html:ro,Z', '-e', 'ORBIS_CONSOLE=1',
                   '-e', 'ORBIS_POLICY=' + policy, '--entrypoint=/usr/local/bin/orbis-wake']
        for key, value in labels.items():
            command.extend(['--label', key + '=' + value])
        if current:
            subprocess.check_output([*docker, 'rm', '-f', current], timeout=15)
        listener = subprocess.check_output([*command, source['Image']], timeout=20, text=True).strip()
        if not re.fullmatch('[a-f0-9]{64}', listener) or not self.runtime.inspect(listener)['State']['Running']:
            raise ValueError('Recovery listener did not start')

    def prepare_suspend(self, identifier, target):
        # Reuse the verified dashboard rules, with no route to a privileged API.
        source = self.runtime.inspect(target)
        config = self.runtime.overlay_preflight(source, policy='controller-overlay.v1')
        proxy = self.runtime.inspect(config['proxyId'])
        service = 'orbis-sentinel-' + uuid.UUID(identifier).hex
        network = config['network']
        labels = {'traefik.enable': 'true', 'traefik.docker.network': network,
                  'traefik.http.services.' + service + '.loadbalancer.server.port': '3000'}
        for name, router in config['routers'].items():
            prefix = 'traefik.http.routers.' + service + '-' + name + '.'
            labels.update({prefix + 'rule': router['rule'], prefix + 'entrypoints': router['entrypoint'],
                           prefix + 'service': service, prefix + 'priority': str(router['priority'])})
            if router['tls']:
                labels[prefix + 'tls'] = 'true'
        docker = ['/usr/bin/docker', '--context', self.context]
        code = Path(__file__).with_name('orbis-host-maintenance-responder.mjs').read_text()
        command = [*docker, 'run', '-d', '--rm', '--pull=never', '--network', network, '--name', service,
                   '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--read-only',
                   '--pids-limit=64', '--memory=128m', '--no-healthcheck', '--log-driver=none',
                   '-e', 'ORBIS_SENTINEL_SUSPEND=1', '--entrypoint=node']
        for key, value in labels.items():
            command.extend(['--label', key + '=' + value])
        responder = subprocess.check_output([*command, source['Image'], '--input-type=module', '-e', code],
                                             text=True, timeout=15).strip()
        if not re.fullmatch('[a-f0-9]{64}', responder):
            raise ValueError('Unexpected suspension responder')
        try:
            for _ in range(30):
                routes = self.runtime.proxy_routers(target, proxy, network)
                if all((route := routes.get(service + '-' + name + '@docker'))
                       and route.get('status') == 'enabled' and route.get('service') == service
                       and route.get('rule') == router['rule'] and route.get('priority') == router['priority']
                       and route.get('entryPoints') == [router['entrypoint']]
                       and isinstance(route.get('tls'), dict) == router['tls']
                       for name, router in config['routers'].items()):
                    probe = ("const r=await fetch('http://127.0.0.1:3000/',{signal:AbortSignal.timeout(2000)});"
                             "if(r.headers.get('x-orbis-suspended')!=='1')process.exit(1)")
                    # Docker can advertise the router before the listener binds.
                    # Retry only the readiness check inside the same container.
                    deadline = time.monotonic() + 5
                    for attempt in range(3):
                        remaining = deadline - time.monotonic()
                        if remaining <= 0:
                            break
                        result = subprocess.run([*docker, 'exec', responder, 'node', '--input-type=module', '-e', probe],
                                                timeout=remaining, capture_output=True)
                        if result.returncode == 0:
                            return responder
                        if attempt < 2:
                            time.sleep(.25)
                    break
                time.sleep(.25)
            raise ValueError('The suspension page did not become ready')
        except Exception:
            self.remove_suspend(responder)
            raise

    def remove_suspend(self, responder):
        subprocess.run(['/usr/bin/docker', '--context', self.context, 'rm', '-f', responder],
                       capture_output=True, timeout=15, check=False)

    def directory(self, identifier):
        if str(uuid.UUID(identifier)) != identifier or uuid.UUID(identifier).version != 4:
            raise ValueError('Core maintenance identity is invalid')
        with self.authority.protected_directory(self.state):
            pass
        base = self.state / 'core-overlays'
        base.mkdir(mode=0o700, exist_ok=True)
        with self.authority.protected_directory(base):
            pass
        path = base / identifier
        path.mkdir(mode=0o700, exist_ok=True)
        with self.authority.protected_directory(path):
            pass
        return path

    def save(self, record):
        self.authority.atomic(self.directory(record['id']) / 'overlay.json', self.P.canonical(record))

    def read(self, identifier):
        with self.authority.protected_directory(self.directory(identifier)) as directory:
            with self.authority.protected_file(directory, 'overlay.json', 16 * 1024 * 1024) as body:
                record = self.P.metadata(body, byte_limit=16 * 1024 * 1024, string_limit=2 * 1024 * 1024)
        if (record.get('schema') != SCHEMA or record.get('id') != identifier or record.get('root') != str(self.root)
                or record.get('context') != self.context):
            raise ValueError('Core maintenance requires protected recovery')
        return record

    def ensure(self, record):
        self.runtime.quiesce_owned(record)
        if not record.get('responderId'):
            self.runtime.prepare_overlay(record)
            self.private_dashboard(record)
            return
        raw = self.runtime.inspect(record['responderId'])
        if not raw['State'].get('Running'):
            self.runtime.change(['start', raw['Id']])
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline:
            try:
                self.runtime.validate_overlay(record)
                break
            except (ValueError, RuntimeError):
                time.sleep(0.5)
        else:
            raise ValueError('Core progress routing could not be verified')
        self.private_dashboard(record)

    def private_dashboard(self, record, responder=None, *, release=False):
        if record.get('tailnetDashboard') is None:
            return
        self.receipt(record)
        raw = responder if responder is not None else self.runtime.inspect(record['responderId'])
        self.runtime.verify_networks(record, raw)
        DISCOVERY.switch_dashboard_handoff(self.root, self.context, record, raw, release=release)

    def stage_legacy_responder(self, job, responder_sha):
        """Give an accepted v0.9.13 update its signed target's standalone page."""
        record = self.read(job['id'])
        if record['current'].get('tag') != 'v0.9.13':
            return False
        previous = record['intents']['responder']['body']['Cmd']
        if (len(previous) != 3 or previous[:2] != ['--input-type=module', '-e']
                or hashlib.sha256(previous[-1].encode('utf8')).hexdigest() != LEGACY_BROWSER_RESPONDER):
            return False
        if (record.get('componentProgress') != 'orbis.component-browser-progress.v1'
                or record.get('tailnetDashboard') is not None
                or job['state'] != 'running' or record['phase'] != 'active'
                or self.receipt(record)['phase'] != 'accepted' or not self.accepted_job(record)):
            raise ValueError('The previous responder is outside the accepted update handoff')
        self.unchanged_source(record)
        self.runtime.validate_overlay(record)
        self.runtime.live_docker_sockets(allow_stale_controller=True)

        configuration = record['source']['overlay']
        name = 'orbis-retained-' + record['id'] + '-handoff'
        service = 'orbis-maintenance-' + record['id'].replace('-', '')
        successor = service + '-handoff'
        proxy = self.runtime.inspect(configuration['proxyId'])
        routes = self.runtime.proxy_routers(record['responderId'], proxy, configuration['network'])
        # Leave other routers' existing precedence intact.
        successor_routes = {successor + '-' + router + '@docker' for router in configuration['routers']}
        for route_name, route in routes.items():
            if route.get('status') != 'enabled' or route_name in successor_routes:
                continue
            if any(
                route.get('priority') == expected['priority'] + 1
                and expected['entrypoint'] in (route.get('entryPoints') or ())
                for expected in configuration['routers'].values()
            ):
                raise ValueError('An existing proxy route uses the update handoff priority')
        body = self.runtime.overlay_body(record)
        if hashlib.sha256(body['Cmd'][-1].encode('utf8')).hexdigest() != responder_sha:
            raise ValueError('The update responder differs from the signed target')
        labels = {}
        for label, value in body['Labels'].items():
            if label.startswith(('traefik.http.routers.', 'traefik.http.services.')):
                label = label.replace(service, successor)
                if label.endswith('.service'):
                    value = successor
                elif label.endswith('.priority'):
                    value = str(int(value) + 1)
            labels[label] = value
        labels['io.orbis.restore.role'] = 'handoff'
        body['Labels'] = labels
        body['Env'].append('ORBIS_TEMPORARY_UPDATE_HANDOFF=1')
        body['HostConfig'].update(AutoRemove=True, RestartPolicy={'Name': 'no', 'MaximumRetryCount': 0})

        def existing():
            reply = self.runtime.engine('GET', '/containers/' + name + '/json', allow_missing=True)
            # Docker echoes the full signed node -e script in Config.Cmd and Args.
            return None if reply is None else self.P.metadata(reply, string_limit=max(65536, len(body['Cmd'][-1])))

        if existing() is None:
            try:
                self.runtime.engine('POST', '/containers/create?name=' + name, body)
            except (OSError, ValueError, RuntimeError):
                # An unconfirmed response may have already created the exact responder.
                if existing() is None:
                    raise
        raw = existing()
        if (raw is None or raw.get('Name') != '/' + name or raw.get('Image') != record['source']['imageId']
                or not re.fullmatch(r'[a-f0-9]{64}', raw.get('Id', ''))):
            raise ValueError('The update responder allocation could not be verified')
        self.runtime.check_intent(raw, body)
        self.runtime.verify_networks(record, raw)
        try:
            if not raw['State'].get('Running'):
                self.runtime.change(['start', raw['Id']])
            self.verify_legacy_responder(record, raw['Id'], proxy, successor, body)
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
            # The original route is still live. Retire only the exact temporary container.
            self.runtime.validate_overlay(record)
            current = existing()
            if current is not None and current.get('Id') == raw['Id']:
                self.runtime.check_intent(current, body)
                self.runtime.verify_networks(record, current)
                if current['State'].get('Running'):
                    self.runtime.change(['stop', raw['Id']])
                else:
                    self.runtime.engine('DELETE', '/containers/' + raw['Id'], allow_missing=True)
            raise
        return True

    def legacy_responder_pending(self, job):
        if job.get('current', {}).get('tag') != 'v0.9.13':
            return False
        identifier = job['id']
        if str(uuid.UUID(identifier)) != identifier or uuid.UUID(identifier).version != 4:
            raise ValueError('Core maintenance identity is invalid')
        name = 'orbis-retained-' + identifier + '-handoff'
        return self.runtime.engine('GET', '/containers/' + name + '/json', allow_missing=True) is not None

    def verify_legacy_responder(self, record, identifier, proxy, service, body):
        configuration = record['source']['overlay']
        target = json.dumps({'id': record['id'], 'tag': record['target']['tag']})
        probe = 'const target = ' + target + ';' + '''
            const get = (path, options) => fetch('http://127.0.0.1:3000' + path, {
              signal: AbortSignal.timeout(2000),
              ...options,
            });
            const binding = 'data-job-id="' + target.id + '" data-target-tag="' + target.tag + '"';
            for (const path of ['/', '/updates']) {
              const reply = await get(path, { headers: { accept: 'text/html' } });
              if (reply.status !== 200 || reply.headers.get('x-orbis-update') !== '1'
                  || !(await reply.text()).includes(binding)) process.exit(1);
            }
            const reply = await get('/api/system/core-update-progress');
            const job = reply.ok && (await reply.json()).job;
            if (job?.id !== target.id || job.targetTag !== target.tag
                || !['queued', 'running', 'recovering'].includes(job.state)) process.exit(1);
            if ((await get('/_orbis/responder-readiness?state=ready', { method: 'POST' })).status !== 204) process.exit(1);
            process.stdout.write('ready');
        '''
        observed = self.runtime.inspect(identifier)
        self.runtime.check_intent(observed, body)
        self.runtime.verify_networks(record, observed)
        expires = time.monotonic() + 20
        while time.monotonic() < expires:
            try:
                observed = self.runtime.bounded_output(['docker', '--context', self.context, 'exec', identifier, 'node',
                    '--input-type=module', '-e', probe], 1024, 8)
                if observed == b'ready':
                    routes = self.runtime.proxy_routers(identifier, proxy, configuration['network'])
                    if all(
                        (route := routes.get(service + '-' + name + '@docker', {})).get('status') == 'enabled'
                        and route.get('rule') == expected['rule'] and route.get('service') == service
                        and route.get('entryPoints') == [expected['entrypoint']]
                        and route.get('priority') == expected['priority'] + 1
                        and isinstance(route.get('tls'), dict) == expected['tls']
                        for name, expected in configuration['routers'].items()
                    ):
                        self.runtime.validate_overlay(record)
                        return
            except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
                pass
            time.sleep(0.25)
        raise ValueError('The signed update page did not take over the verified Dashboard routes')

    def receipt(self, record):
        with self.authority.protected_directory(self.directory(record['id'])) as directory:
            with self.authority.protected_file(directory, 'acceptance.json', 16384) as body:
                receipt = self.P.metadata(body, byte_limit=16384)
        binding = self.acceptance_binding(record)
        if (set(receipt) != {*binding, 'phase', 'retirement'}
                or any(receipt.get(key) != value for key, value in binding.items())
                or receipt.get('phase') not in {'allocating', 'accepted', 'abort-approved', 'aborted'}):
            raise ValueError('Core progress acceptance requires protected recovery')
        return receipt

    def acceptance_binding(self, record):
        binding = {'schema': ACCEPTANCE, 'id': record['id'], 'root': str(self.root), 'context': self.context,
                   'nonce': record['nonce'], 'sourceSha256': hashlib.sha256(self.P.canonical(record['source'])).hexdigest(),
                   'current': record['current'], 'target': record['target']}
        if record.get('tailnetDashboard') is not None:
            binding['tailnetDashboardSha256'] = hashlib.sha256(self.P.canonical(record['tailnetDashboard'])).hexdigest()
        return binding

    def save_receipt(self, record, receipt):
        self.authority.atomic(self.directory(record['id']) / 'acceptance.json', self.P.canonical(receipt))

    def accepted_job(self, record):
        try:
            with self.authority.protected_directory(self.service.job_file.parent) as directory:
                with self.authority.protected_file(directory, self.service.job_file.name, 1024 * 1024) as body:
                    # Host jobs contain fractional Unix timestamps. Acceptance
                    # binds only operation identity; proof JSON stays integer-only.
                    try:
                        saved = json.loads(body.decode('utf-8'), object_pairs_hook=self.P.pairs,
                                           parse_constant=self.P.unsupported_number)
                        if type(saved) is not dict:
                            raise ValueError('Job is not an object')
                        job = self.P.metadata(self.P.canonical({name: saved.get(name) for name in
                            ('schema', 'id', 'overlayId', 'current', 'target', 'snapshot')}), byte_limit=1024 * 1024)
                    except (ValueError, TypeError, UnicodeError, RecursionError) as error:
                        raise ValueError('Core progress job acceptance could not be verified') from error
        except FileNotFoundError:
            return False
        if job.get('id') != record['id'] and job.get('overlayId') != record['id']:
            return False
        if (job.get('schema') != 'orbis.host-service-job.v1' or job.get('id') != record['id']
                or job.get('overlayId') != record['id'] or job.get('current') != record['current']
                or job.get('target') != record['target']
                or job.get('snapshot') != str(self.service.snapshots / ('orbis-' + record['target']['tag'] + '-' + record['id']))):
            raise ValueError('Core progress job acceptance changed')
        return True

    def unchanged_source(self, record):
        source = record['source']
        raw = self.runtime.inspect(source['controllerId'])
        if (self.service.current_manifest() != record['current'] or raw.get('Name') != '/runtipi'
                or raw.get('Id') != source['controllerId'] or self.runtime.definition(raw) != source['definition']
                or raw.get('Image') != source['imageId'] or raw['State'].get('Running') is not True
                or raw['State'].get('Restarting') or raw['State'].get('Paused')
                or raw['State'].get('StartedAt') != source['container']['State']['StartedAt']
                or raw['HostConfig'].get('RestartPolicy') != source['container']['HostConfig'].get('RestartPolicy')
                or (raw['State'].get('Health') or {}).get('Status') != 'healthy'):
            raise ValueError('The original controller changed before progress acceptance')

    def pre_effect_custody(self, source):
        """Collect optional mount identities for recovery after a distinct boot."""
        try:
            boot = boot_identity()
            directories = {}
            for target in CORE_DATA_DIRECTORIES:
                path = self.runtime.map_path(source['container'], target)
                with self.authority.protected_directory(path, private=False) as descriptor:
                    item = os.fstat(descriptor)
                    directories[target] = {'device': item.st_dev, 'inode': item.st_ino}
            if boot_identity() == boot:
                return {'bootId': boot, 'directories': directories}
        except (OSError, ValueError, KeyError, TypeError):
            # Existing installations can lack a suitable volume observation.
            # Such records continue to require the original start timestamp.
            pass
        return None

    def verify_pre_effect_source(self, record, current_boot):
        source = record['source']
        custody = source.get('preEffectCustody')
        if custody is None or custody['bootId'] == current_boot:
            return self.unchanged_source(record)
        if str(uuid.UUID(custody['bootId'])) != custody['bootId']:
            raise ValueError('Core pre-effect recovery has no original boot identity')
        if self.receipt(record)['phase'] not in {'allocating', 'accepted'} or not self.accepted_job(record):
            raise ValueError('Core pre-effect recovery has no durable acceptance')
        observed = self.runtime.source_snapshot(policy='controller-overlay.v1')
        observed_custody = self.pre_effect_custody(observed)
        observed_container = observed['container']
        prior_container = source['container']
        state = observed_container['State']
        stable = {key: value for key, value in source.items() if key not in {'container', 'preEffectCustody'}}
        if (observed_custody != {**custody, 'bootId': current_boot}
                or {key: value for key, value in observed.items() if key != 'container'} != stable
                or observed_container.get('Name') != '/runtipi' or observed_container.get('Id') != source['controllerId']
                or observed_container.get('Image') != source['imageId'] or state.get('Running') is not True
                or state.get('Paused') or state.get('Restarting') or (state.get('Health') or {}).get('Status') != 'healthy'
                or observed_container['HostConfig'].get('RestartPolicy') != prior_container['HostConfig'].get('RestartPolicy')):
            raise ValueError('The original controller or enrolled storage changed across the reboot')
        self.runtime.verify_networks(record, observed_container)

    def ready(self, identifier):
        with self.host.host_lock(self.root):
            record = self.read(identifier)
            if self.receipt(record)['phase'] != 'allocating' or self.accepted_job(record):
                raise ValueError('Core progress acceptance changed')
            self.unchanged_source(record)
            self.runtime.live_docker_sockets(allow_stale_controller=True)
            self.runtime.validate_overlay(record)
            self.private_dashboard(record)

    def accept(self, job):
        with self.host.host_lock(self.root):
            record = self.read(job['id'])
            receipt = self.receipt(record)
            if receipt['phase'] not in {'allocating', 'accepted'} or not self.accepted_job(record):
                raise ValueError('Core progress has no durable accepted job')
            receipt['phase'] = 'accepted'
            self.save_receipt(record, receipt)

    def reconcile_unaccepted(self):
        with self.host.host_lock(self.root):
            base = self.state / 'core-overlays'
            try:
                with self.authority.protected_directory(base) as directory:
                    names = os.listdir(directory)
            except FileNotFoundError:
                return
            if len(names) > 4096:
                raise ValueError('Core progress acceptance inventory requires protected recovery')
            for identifier in sorted(names):
                try:
                    with self.authority.protected_directory(base / identifier) as directory:
                        with self.authority.protected_file(directory, 'acceptance.json', 16384):
                            pass
                except FileNotFoundError:
                    continue
                record = self.read(identifier)
                receipt = self.receipt(record)
                if receipt['phase'] in {'accepted', 'aborted'}:
                    continue
                if self.accepted_job(record):
                    receipt['phase'] = 'accepted'
                    self.save_receipt(record, receipt)
                else:
                    self.abort_locked(record)

    def abort(self, identifier):
        with self.host.host_lock(self.root):
            return self.abort_locked(self.read(identifier))

    def abort_locked(self, record):
        receipt = self.receipt(record)
        if receipt['phase'] == 'accepted' or self.accepted_job(record):
            raise ValueError('An accepted core operation requires normal recovery')
        self.unchanged_source(record)
        if record.get('phase') not in {'allocating', 'active'} or record.get('decision') is not None:
            raise ValueError('Core progress has entered normal recovery')
        snapshot = self.service.snapshots / ('orbis-' + record['target']['tag'] + '-' + record['id'])
        journal = snapshot.with_name(snapshot.name + '.orbis-update.json')
        if snapshot.exists() or snapshot.is_symlink() or journal.exists() or journal.is_symlink():
            raise ValueError('Core progress has an update checkpoint requiring recovery')
        if set(record.get('intents', {})) - {'responder'} or any(record.get(key) for key in ('workerId', 'candidateId', 'verifierId')):
            raise ValueError('Core progress owns additional recovery workers')
        if receipt['phase'] == 'allocating':
            # The existing intent reconciler handles a lost create reply and
            # refuses a changed saved definition. No failed seal is replaced.
            self.runtime.quiesce_owned(record)
        identifier = record.get('responderId')
        if not identifier:
            if record.get('intents'):
                intent = record['intents']['responder']
                if intent.get('name') != 'orbis-retained-' + record['id'] + '-responder':
                    raise ValueError('Core responder creation intent changed')
                found = self.runtime.reader._read(['container', 'ls', '--all', '--no-trunc', '--filter',
                    'name=^/' + intent['name'] + '$', '--format', '{{.ID}}']).splitlines()
                if found:
                    raise ValueError('Core responder allocation requires recovery')
            receipt.update(phase='aborted', retirement=None)
            self.save_receipt(record, receipt)
            return
        raw = self.runtime.inspect(identifier)
        intent = record.get('intents', {}).get('responder') or {}
        expected = {'overlaySha256': hashlib.sha256(self.P.canonical(record)).hexdigest(), 'responderId': identifier,
                    'definitionSha256': record.get('definitions', {}).get('responder'),
                    'intentSha256': hashlib.sha256(self.P.canonical(intent)).hexdigest()}
        if (raw.get('Id') != identifier or raw.get('Name') != '/' + intent.get('name', '')
                or raw.get('Image') != record['source']['imageId']
                or self.runtime.definition(raw) != expected['definitionSha256']
                or intent.get('name') != 'orbis-retained-' + record['id'] + '-responder'):
            raise ValueError('Core responder does not match its protected intent')
        self.runtime.verify_networks(record, raw)
        body = json.loads(json.dumps(intent['body']))
        policy = raw['HostConfig'].get('RestartPolicy')
        if policy not in (body['HostConfig']['RestartPolicy'], {'Name': 'no', 'MaximumRetryCount': 0}):
            raise ValueError('Core responder restart ownership changed')
        body['HostConfig']['RestartPolicy'] = policy
        self.runtime.check_intent(raw, body)
        if receipt['phase'] != 'allocating' and receipt['retirement'] != expected:
            raise ValueError('Core responder abort approval changed')
        receipt.update(phase='abort-approved', retirement=expected)
        self.save_receipt(record, receipt)
        self.private_dashboard(record, raw, release=True)
        for arguments in (['update', '--restart', 'no', identifier], ['stop', identifier]):
            self.unchanged_source(record)
            try:
                self.runtime.change(arguments)
            except RuntimeError:
                observed = self.runtime.inspect(identifier)
                if (arguments[0] == 'update' and observed['HostConfig'].get('RestartPolicy') != {'Name': 'no', 'MaximumRetryCount': 0}
                        or arguments[0] == 'stop' and observed['State'].get('Running') is not False):
                    raise
        stopped = self.runtime.inspect(identifier)
        if (self.runtime.definition(stopped) != expected['definitionSha256'] or stopped['State'].get('Running') is not False
                or stopped['State'].get('Restarting') or stopped['State'].get('Paused')
                or stopped['HostConfig'].get('RestartPolicy') != {'Name': 'no', 'MaximumRetryCount': 0}):
            raise ValueError('Core responder abort is not settled')
        receipt['phase'] = 'aborted'
        self.save_receipt(record, receipt)

    def begin(self, identifier, current, target):
        # The legacy full-core updater stops the reverse proxy itself. It cannot
        # keep this transport alive, so refuse it before accepting an operation.
        if target.get('installationProtocol') != self.host.PLAN.INSTALLATION_PROTOCOL:
            raise ValueError('This update path cannot preserve the operation screen during controller replacement')
        with self.host.host_lock(self.root):
            try:
                self.runtime.live_docker_sockets(allow_stale_controller=True)
            except DRIVER.StaleProxySocket:
                self.service.repair_update_proxy(self.runtime)
                self.runtime.live_docker_sockets(allow_stale_controller=True)
            source = self.runtime.source_snapshot(policy="controller-overlay.v1")
            if source['publication'] != current:
                raise ValueError('The current controller changed before progress preparation')
            try:
                record = self.read(identifier)
            except FileNotFoundError:
                record = None
            if record is None or 'preEffectCustody' in record['source']:
                custody = self.pre_effect_custody(source)
                if custody is not None:
                    source = {**source, 'preEffectCustody': custody}
            if record is None:
                record = dict(schema=SCHEMA, id=identifier, nonce=secrets.token_hex(32), root=str(self.root), context=self.context,
                              source=source, current=current, target=target, phase='allocating', decision=None,
                              componentProgress='orbis.component-browser-progress.v1')
                handoff = DISCOVERY.capture_dashboard_handoff(self.root, self.context, source)
                if handoff is not None:
                    record['tailnetDashboard'] = handoff
                self.save(record)
                self.save_receipt(record, {**self.acceptance_binding(record), 'phase': 'allocating', 'retirement': None})
            receipt = self.receipt(record)
            if receipt['phase'] in {'abort-approved', 'aborted'}:
                self.abort_locked(record)
                raise ValueError('This progress preparation was aborted; create a new update plan')
            if (record['current'] != current or record['target'] != target or record['phase'] in {'complete', 'rolled-back'}
                    or record['source'] != source):
                raise ValueError('Progress preparation changed; use protected recovery')
            try:
                self.ensure(record)
                record['phase'] = 'active'
                self.save(record)
            except Exception:
                try:
                    self.abort_locked(self.read(identifier))
                except Exception:
                    pass
                raise
        return identifier

    def resume(self, job, *, lock_fds=None):
        if job.get('overlayId') != job['id']:
            raise ValueError('This interrupted operation lacks protected progress routing')
        options = {} if lock_fds is None else {'inherited': lock_fds}
        with self.host.host_lock(self.root, **options):
            record = self.read(job['id'])
            if record['current'] != job['current'] or record['target'] != job['target']:
                raise ValueError('Core maintenance source changed')
            try:
                receipt = self.receipt(record)
            except FileNotFoundError:
                receipt = None
            if receipt is not None:
                if receipt['phase'] not in {'allocating', 'accepted'} or not self.accepted_job(record):
                    raise ValueError('Core progress requires its durable accepted job')
                receipt['phase'] = 'accepted'
                self.save_receipt(record, receipt)
            self.ensure(record)

    def finish(self, job):
        if job.get('overlayId') != job['id'] or job.get('state') not in {'complete', 'rolled-back', 'failed'}:
            raise ValueError('Core maintenance is still active')
        expected = job['target'] if job['state'] == 'complete' else job['current']
        with self.host.host_lock(self.root):
            installed = self.service.current_manifest()
            if {key: value for key, value in installed.items() if key != 'installationProtocol'} != {
                    key: value for key, value in expected.items() if key != 'installationProtocol'}:
                raise ValueError('The canonical controller is not the terminal publication')
            core = self.host.current_core(self.root, self.context)
            if core.get('state') != 'running' or core.get('health') != 'healthy':
                raise ValueError('The canonical controller is not healthy')
            record = self.read(job['id'])
            if record['current'] != job['current'] or record['target'] != job['target']:
                raise ValueError('Core maintenance source changed')
            if record.get('responderId'):
                raw = self.runtime.inspect(record['responderId'])
                if not self.terminal_responder_matches(raw, record):
                    raise ValueError('The maintenance responder changed')
                self.private_dashboard(record, raw, release=True)
                responder_intent = record.get('intents', {}).get('responder', {})
                health = responder_intent.get('body', {}).get('Healthcheck', {})
                if raw['State'].get('Running') and health.get('Test', ['NONE']) != ['NONE']:
                    self.runtime.drain_core_overlay(record, raw)
                self.runtime.change(['update', '--restart', 'no', raw['Id']])
                if raw['State'].get('Running'):
                    self.runtime.change(['stop', raw['Id']])
                stopped = self.runtime.inspect(record['responderId'])
                if (not self.terminal_responder_matches(stopped, record)
                        or stopped['State'].get('Running') is not False
                        or stopped['HostConfig'].get('RestartPolicy') != {'Name': 'no', 'MaximumRetryCount': 0}):
                    raise ValueError('The maintenance responder has not stopped safely')
            record.update(phase='complete' if job['state'] == 'complete' else 'rolled-back', decision='commit' if job['state'] == 'complete' else 'rollback')
            self.save(record)

    def settled(self, job):
        if job.get('overlayId') != job['id'] or job.get('state') not in {'complete', 'rolled-back', 'failed'}:
            return False
        record = self.read(job['id'])
        if record['current'] != job['current'] or record['target'] != job['target']:
            return False
        if self.reviewed_retirement(job, record):
            return True
        if (record.get('phase') != ('complete' if job['state'] == 'complete' else 'rolled-back')
                or record.get('decision') != ('commit' if job['state'] == 'complete' else 'rollback')):
            return False
        if not record.get('responderId'):
            return True
        try:
            raw = self.runtime.inspect(record['responderId'])
        except DRIVER.APPS.DETECT.InspectionError:
            return self.completed_responder_absent(job, record)
        return (self.terminal_responder_matches(raw, record)
                and raw['State'].get('Running') is False
                and raw['HostConfig'].get('RestartPolicy') == {'Name': 'no', 'MaximumRetryCount': 0})

    def completed_responder_absent(self, job, record):
        if (job.get('schema') != 'orbis.host-service-job.v1' or job.get('state') != 'complete'
                or job.get('maintenanceSettled') is not True or record.get('tailnetDashboard') is not None):
            return False
        # The protected terminal journal and the enrolled live controller must
        # agree before an exact Docker 404 can settle the former progress route.
        try:
            target = self.host.PLAN.validate_manifest(job['target'])
            snapshot = self.service.snapshots / f"orbis-{target['tag']}-{job['id']}"
            journal_path = snapshot.with_name(snapshot.name + '.orbis-update.json')
            journal = self.service.read_core_operation_record(journal_path, optional=True)
            if (not journal or journal.get('stage') != 'complete'
                    or not self.service.update_journal_matches(job, journal)):
                return False
            installed = self.service.current_manifest()
            core = self.host.current_core(self.root, self.context)
            if ({key: value for key, value in installed.items() if key != 'installationProtocol'}
                    != {key: value for key, value in target.items() if key != 'installationProtocol'}
                    or (core.get('state'), core.get('health')) != ('running', 'healthy')):
                return False
            name = record['intents']['responder']['name']
            identifier = record['responderId']
            if (not re.fullmatch(r'[a-f0-9]{64}', identifier)
                    or name != f"orbis-retained-{job['id']}-responder"):
                return False
            self.runtime.live_docker_sockets()
            daemon = record['source']['daemonId']
            before = self.runtime.json_bytes(self.runtime.engine('GET', '/info'))
            if not daemon or not isinstance(before, dict) or before.get('ID') != daemon:
                return False
            for reference in (identifier, name):
                if self.runtime.engine('GET', f'/containers/{reference}/json', allow_missing=True) is not None:
                    return False
            after = self.runtime.json_bytes(self.runtime.engine('GET', '/info'))
            return (isinstance(after, dict) and after.get('ID') == daemon and self.service.read_core_operation_record(self.service.job_file) == job
                    and self.read(job['id']) == record)
        except (OSError, ValueError, RuntimeError, TypeError, KeyError, subprocess.SubprocessError):
            return False

    def terminal_responder_matches(self, raw, record):
        if raw.get('Id') != record.get('responderId') or raw.get('Image') != record['source']['imageId']:
            return False
        expected = record['definitions']['responder']
        if self.runtime.definition(raw) == expected:
            return True
        # Docker rewrites nil DNS slices as empty lists on daemon restart. Keep
        # the original digest authoritative; only these empty representations
        # may vary, and only while settling an already-terminal update.
        host = raw['HostConfig']
        keys = [key for key in ('Dns', 'DnsOptions', 'DnsSearch')
                if key in host and (host[key] is None or type(host[key]) is list and not host[key])]
        for values in itertools.product((None, []), repeat=len(keys)):
            candidate = copy.deepcopy(raw)
            candidate['HostConfig'].update(zip(keys, values))
            if self.runtime.definition(candidate) == expected:
                return True
        return False

    def reviewed_retirement(self, job, record):
        import hashlib
        def digest(value):
            return hashlib.sha256(self.P.canonical(value)).hexdigest()
        try:
            with self.authority.protected_directory(self.directory(job['id'])) as directory:
                with self.authority.protected_file(directory, 'retirement.json', 16384) as body:
                    receipt = self.P.metadata(body, byte_limit=16384)
        except FileNotFoundError:
            return False
        if (not self.P.exact(receipt, {'schema', 'phase', 'plan', 'planSha256'})
                or receipt['schema'] != 'orbis.core-maintenance-retirement.v1'
                or receipt['phase'] not in {'approved', 'complete'}
                or not self.P.exact(receipt['plan'], {'version', 'jobId', 'root', 'context', 'rootIdentity', 'jobSha256',
                    'overlaySha256', 'responderId', 'imageId', 'startedAt', 'storedDefinition', 'approvedDefinition', 'intentSha256', 'daemonId'})
                or type(receipt['plan']['version']) is not int or receipt['plan']['version'] != 1
                or digest(receipt['plan']) != receipt['planSha256']):
            raise ValueError('Terminal responder retirement needs recovery review')
        if receipt['phase'] != 'complete':
            return False
        plan = receipt['plan']
        binding = {key: job[key] for key in ('schema', 'id', 'state', 'current', 'target', 'overlayId')}
        root = self.root.lstat()
        identity = {'device': str(root.st_dev), 'inode': str(root.st_ino), 'uid': root.st_uid,
                    'gid': root.st_gid, 'mode': stat.S_IMODE(root.st_mode)}
        if (plan.get('version') != 1 or plan.get('jobId') != job['id'] or plan.get('root') != str(self.root)
                or plan.get('context') != self.context or plan.get('rootIdentity') != identity
                or plan.get('jobSha256') != digest(binding) or plan.get('overlaySha256') != digest(record)
                or plan.get('responderId') != record.get('responderId') or plan.get('imageId') != record['source']['imageId']
                or plan.get('daemonId') != record['source']['daemonId']
                or plan.get('storedDefinition') != record['definitions']['responder']
                or plan.get('intentSha256') != digest(record['intents']['responder'])):
            return False
        raw = self.runtime.inspect(plan['responderId'])
        return (raw['Id'] == plan['responderId'] and raw['Image'] == plan['imageId']
                and self.runtime.definition(raw) == plan.get('approvedDefinition')
                and raw['State'].get('StartedAt') == plan.get('startedAt') and raw['State'].get('Running') is False
                and raw['HostConfig'].get('RestartPolicy') == {'Name': 'no', 'MaximumRetryCount': 0})


def _private_peer_ports_safe(name, bindings):
    """Allow empty bindings on any private peer, or standard loopback-only 5672 on runtipi-queue."""
    if not bindings:
        return True
    if name != 'runtipi-queue' or not isinstance(bindings, dict) or set(bindings) != {'5672/tcp'}:
        return False
    entries = bindings.get('5672/tcp')
    return (isinstance(entries, list) and len(entries) == 1 and isinstance(entries[0], dict)
            and entries[0].get('HostIp') == '127.0.0.1')


def suspension_peers(docker, target):
    """Only stop the private database (and legacy queue if present) of this exact controller."""
    network = 'runtipi_tipi_core_network'
    for names in (('runtipi-db', 'runtipi-queue'), ('runtipi-db',)):
        try:
            controller, *peers = json.loads(subprocess.check_output(
                [*docker, 'container', 'inspect', target, *names], timeout=10, stderr=subprocess.DEVNULL))
        except (OSError, ValueError, subprocess.SubprocessError):
            continue
        try:
            root = controller['Config']['Labels']['com.docker.compose.project.working_dir']
            if controller['Id'] != target or not os.path.isabs(root) or len(peers) != len(names):
                return ()
            ids = []
            for name, peer in zip(names, peers):
                labels = peer['Config']['Labels']
                if (peer['Name'] != '/' + name or labels['com.docker.compose.service'] != name
                        or labels['com.docker.compose.project'] != 'runtipi'
                        or labels['com.docker.compose.project.working_dir'] != root
                        or peer['State']['Status'] != 'running'
                        or not _private_peer_ports_safe(name, peer['HostConfig']['PortBindings'])
                        or set(peer['NetworkSettings']['Networks']) != {network}
                        or not re.fullmatch('[a-f0-9]{64}', peer['Id'])):
                    return ()
                ids.append(peer['Id'])
            private, = json.loads(subprocess.check_output(
                [*docker, 'network', 'inspect', network], timeout=10, stderr=subprocess.DEVNULL))
            if private['Internal'] is True and set(private['Containers']) == {target, *ids}:
                return tuple(ids)
            return ()
        except (OSError, KeyError, TypeError, ValueError, subprocess.SubprocessError):
            return ()
    # Custom or shared services must stay available to other workloads.
    return ()


def resume_peers(docker, peers):
    if not peers:
        return
    subprocess.run([*docker, 'start', *peers], timeout=60, check=True)
    deadline = time.monotonic() + 90
    for identity, probe in zip(peers, (['pg_isready', '-U', 'tipi', '-d', 'tipi'],
                                       ['rabbitmq-diagnostics', '-q', 'check_running'])):
        while time.monotonic() < deadline:
            if subprocess.run([*docker, 'exec', identity, *probe], timeout=12, capture_output=True).returncode == 0:
                break
            time.sleep(1)


HOST_UNIT = 'orbis-host.service'
SENTINEL_UNIT = 'orbis-sentinel.service'


def sleep_units(host_pid):
    """Only park the initiating Host and socket-activated Sentinel. Keep both sockets."""
    if not host_pid:
        return ()
    try:
        pid = subprocess.check_output(['/usr/bin/systemctl', 'show', '-p', 'MainPID', '--value', HOST_UNIT],
                                      timeout=5, text=True).strip()
        if pid != str(host_pid) or not pid.isdecimal() or int(pid) <= 1:
            return ()
        for unit in ('orbis-sentinel.socket', SENTINEL_UNIT):
            if subprocess.run(['/usr/bin/systemctl', 'is-active', '--quiet', unit], timeout=5).returncode:
                return ()
        return SENTINEL_UNIT, HOST_UNIT
    except (OSError, subprocess.SubprocessError):
        return ()


def wait_for_power(docker, target, responder, running):
    """Wait on the local responder process, without keeping a Docker CLI resident."""
    def pid():
        return int(subprocess.check_output([*docker, 'inspect', '--format', '{{.State.Pid}}', responder],
                                           timeout=8, text=True, stderr=subprocess.DEVNULL))
    descriptor = None
    try:
        try:
            identity = pid()
            if identity <= 1:
                raise ValueError('Responder PID unavailable')
            descriptor = os.pidfd_open(identity)
            # Bind to the same container even if it exited during pidfd_open.
            if pid() != identity:
                return
        except (AttributeError, OSError, ValueError, subprocess.SubprocessError):
            # Old kernels and rootless Docker can hide the responder PID.
            # An auto-removed responder also means the power button was pressed.
            while True:
                try:
                    if not running(responder) or running(target):
                        return
                except subprocess.CalledProcessError:
                    return
                except subprocess.TimeoutExpired:
                    pass
                time.sleep(2)
        poller = select.poll()
        poller.register(descriptor, select.POLLIN)
        while not poller.poll(30_000):
            try:
                if running(target):
                    return
            except subprocess.SubprocessError:
                # A failed inspection is not a wake request. The responder is
                # still alive and its exit will signal the descriptor.
                continue
    finally:
        if descriptor is not None:
            os.close(descriptor)


def arm_wake(context, target, responder, peers, units):
    """Keep only a systemd dependency while asleep. No resident waiting process."""
    # ExecStop is parsed by systemd. Never interpolate arbitrary install paths,
    # Docker contexts, unit names or unvalidated container identities.
    script = os.path.abspath(__file__)
    if (not re.fullmatch(r'/[a-zA-Z0-9_./-]+', script) or not re.fullmatch(r'[a-zA-Z0-9_][a-zA-Z0-9_.-]*', context)
            or not all(re.fullmatch('[a-f0-9]{64}', value) for value in (target, responder, *peers))):
        return False
    scope = 'docker-' + responder + '.scope'
    resume = ' '.join(['/usr/bin/python3', '-I', '-B', '-S', script, '--wake',
                       context, target, 'parked' if units else 'online', *peers])
    try:
        if subprocess.run(['/usr/bin/systemctl', 'is-active', '--quiet', scope], timeout=5).returncode:
            return False
        # Docker removes the scope when the responder exits, including on a
        # crash. BindsTo then invokes ExecStop once. CLI resume stops the same
        # unit and waits for recovery. Older systemd uses the pidfd fallback.
        subprocess.run(['/usr/bin/systemd-run', '--collect', '--unit=orbis-sentinel-sleep-' + target,
                        '--property=Type=oneshot', '--property=RemainAfterExit=yes',
                        '--property=BindsTo=' + scope, '--property=After=docker.service ' + scope,
                        '--property=TimeoutStopSec=360', '--property=ExecStop=' + resume,
                        '/usr/bin/true'], timeout=10, capture_output=True, check=True)
        return True
    except (OSError, subprocess.SubprocessError):
        return False


def resume_dashboard(docker, target, peers, units):
    try:
        resume_peers(docker, peers)
    finally:
        try:
            if units:
                subprocess.run(['/usr/bin/systemctl', 'start', *reversed(units)], timeout=90, check=True)
        finally:
            if not container_running(docker, target):
                subprocess.run([*docker, 'start', target], timeout=60, check=True)


def container_running(docker, identity):
    return subprocess.check_output([*docker, 'inspect', '--format', '{{.State.Running}}', identity],
                                   timeout=8, text=True).strip() == 'true'


def wake(context, target, state, *peers):
    if (len(peers) not in (0, 1, 2) or state not in ('parked', 'online')
            or not all(re.fullmatch('[a-f0-9]{64}', value) for value in (target, *peers))):
        raise ValueError('Invalid wake request')
    # A machine shutdown also stops transient units. Leave boot to the normal
    # boot services rather than starting containers during poweroff.
    if subprocess.run(['/usr/bin/systemctl', 'is-system-running'], capture_output=True,
                      text=True, timeout=5).stdout.strip() == 'stopping':
        return
    docker = ['/usr/bin/docker', '--context', context]
    # The responder was launched with --rm. Its scope is waiting for this
    # callback, so waiting for Docker to remove it here would deadlock.
    resume_dashboard(docker, target, peers, (SENTINEL_UNIT, HOST_UNIT) if state == 'parked' else ())


def suspend_until_wake(context, target, responder, host_pid=None):
    """Keep the independent Sentinel page up until power, CLI resume or responder failure."""
    if not all(re.fullmatch('[a-f0-9]{64}', value) for value in (target, responder)) or target == responder:
        raise ValueError('Invalid container identity')
    docker = ['/usr/bin/docker', '--context', context]
    def running(identity):
        return container_running(docker, identity)

    armed = False
    try:
        if not running(responder) or not running(target):
            return
        peers = suspension_peers(docker, target)
        stopped = units = ()
        try:
            subprocess.run([*docker, 'stop', '--time', '45', target], timeout=60, check=True)
            if peers and running(responder) and not running(target):
                # A partial stop also needs both services restored on exit.
                stopped = peers
                subprocess.run([*docker, 'stop', '--time', '45', *peers], timeout=110, check=True)
            units = sleep_units(host_pid)
            if units:
                # Host's paired feeds follow PartOf/BindsTo. Sentinel remains
                # reachable via socket activation, including during a long sleep.
                # Stop telemetry first so that it cannot immediately reactivate Host.
                for unit in units:
                    subprocess.run(['/usr/bin/systemctl', 'stop', unit], timeout=60, check=True)
            armed = arm_wake(context, target, responder, stopped, units)
            if not armed:
                wait_for_power(docker, target, responder, running)
        finally:
            if not armed:
                resume_dashboard(docker, target, stopped, units)
    finally:
        if not armed:
            subprocess.run([*docker, 'rm', '-f', responder], capture_output=True, timeout=15, check=False)


if __name__ == '__main__':
    import sys
    if sys.argv[1:2] == ['--wake']:
        wake(*sys.argv[2:])
    elif len(sys.argv) == 5:
        suspend_until_wake(*sys.argv[2:], host_pid=int(sys.argv[1]))
    else:
        suspend_until_wake(*sys.argv[1:])
