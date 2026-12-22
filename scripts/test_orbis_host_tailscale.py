import copy
import importlib.util
import json
import os
import socket
import subprocess
import tempfile
import threading
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, call, patch


SPEC = importlib.util.spec_from_file_location("orbis_host_tailscale", Path(__file__).with_name("orbis-host-discovery.py"))
TAILSCALE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(TAILSCALE)
ROOT = Path("/opt/orbis/server")
HOST = "orbis.fixture.ts.net"
AUTHORITY = HOST + ":443"
PORT = 8080
ADDRESS = "100.100.100.9"


def private_serve(proxy="http://127.0.0.1:8080"):
    return {"TCP": {"443": {"HTTPS": True}}, "Web": {AUTHORITY: {"Handlers": {"/": {"Proxy": proxy}}}}}


class Fixture:
    def __init__(self, config=None):
        self.config = config
        self.etag = "a" * 64
        self.services = {}
        self.data = {
            "BackendState": "Running",
            "TailscaleIPs": [ADDRESS],
            "Self": {"DNSName": HOST + ".", "ID": "nfixture123", "HostName": "local-private-host", "KeyExpiry": "2099-01-01T00:00:00Z"},
            "Peer": {"private-peer-key": {"HostName": "private-peer"}},
            "CurrentTailnet": {"MagicDNSSuffix": "fixture.ts.net", "Name": "private-user"},
            "CertDomains": [HOST],
            "AuthURL": "https://login.tailscale.com/example",
        }
        self.origin = Mock(return_value=PORT)
        self.https = Mock(return_value=True)
        self.calls = []

    def request(self, path, *, payload=None, etag=None):
        self.calls.append((path, payload, etag))
        if path == "/status?peers=false":
            return self.data, None
        if path == "/services":
            return copy.deepcopy(self.services), None
        if path != "/serve-config":
            raise AssertionError(path)
        if payload is not None:
            if etag != self.etag:
                raise OSError("concurrent modification")
            self.config = json.loads(payload)
            self.etag = "b" * 64
        return copy.deepcopy(self.config), self.etag

    def observe(self, root=ROOT, context="default"):
        return TAILSCALE.observe(root, context, request=self.request, origin=self.origin, https=self.https, installed=lambda: True)

    def configure(self, *, request=None):
        return TAILSCALE.configure_dashboard(ROOT, "default", observe_status=self.observe, request=request or self.request)


class TailscaleStatusTests(unittest.TestCase):
    def test_dashboard_sign_in_uses_only_the_native_login_destination(self):
        progress = Mock()
        process = Mock()
        process.poll.side_effect = [None, None, 0, 0]
        with (patch.object(TAILSCALE.shutil, 'which', return_value='/usr/bin/tailscale'),
              patch.object(TAILSCALE.subprocess, 'Popen') as invoke,
              patch.object(TAILSCALE, 'local_request', side_effect=[
                  ({'AuthURL': 'https://example.test/a/no'}, None),
                  ({'AuthURL': 'https://login.tailscale.com/a/yes'}, None)])):
            invoke.return_value.__enter__.return_value = process
            TAILSCALE.dashboard_join_tailnet(progress)
            progress.assert_called_once_with('sign-in', url='https://login.tailscale.com/a/yes')
            self.assertEqual(invoke.call_args.args[0], ['/usr/bin/tailscale', 'up', '--timeout=2m'])

    def test_native_package_missing_and_daemon_unavailable_are_distinct(self):
        failure = Mock(side_effect=FileNotFoundError)
        for installed, state in ((False, "not-installed"), (True, "unavailable")):
            with self.subTest(state=state):
                actual, details = TAILSCALE.observe(ROOT, "default", request=failure, installed=lambda: installed)
                self.assertEqual(actual, {**TAILSCALE.result(state), **({"nativeInstalled": True} if installed else {})})
                self.assertIsNone(details)
        for error in (OSError, TimeoutError, ValueError):
            for installed in (False, True):
                with self.subTest(error=error, installed=installed):
                    actual, _ = TAILSCALE.observe(ROOT, "default", request=Mock(side_effect=error), installed=lambda: installed)
                    self.assertEqual(actual, {**TAILSCALE.result("unavailable"), **({"nativeInstalled": True} if installed else {})})

    def test_backend_states_do_not_probe_or_emit_dashboard_links(self):
        fixture = Fixture(private_serve())
        for backend, state in (("Stopped", "disconnected"), ("Starting", "connecting"), ("NeedsLogin", "needs-login"),
                               ("NeedsMachineAuth", "needs-approval"), ("UnknownBackend", "unavailable")):
            with self.subTest(backend=backend):
                fixture.data["BackendState"] = backend
                actual, details = fixture.observe()
                expected = {"nativeInstalled": True} if state == "unavailable" else {}
                self.assertEqual(actual, {**TAILSCALE.result(state, expiry="2099-01-01T00:00:00Z"), **expected})
                self.assertIsNone(details)
        fixture.origin.assert_not_called()
        self.assertEqual({call[0] for call in fixture.calls}, {"/status?peers=false"})

    def test_key_expiry_overrides_stale_running_or_needs_login_state(self):
        fixture = Fixture(private_serve())
        fixture.data["Self"]["KeyExpiry"] = "2020-01-01T07:00:00+07:00"
        for backend in ("Running", "NeedsLogin"):
            fixture.data["BackendState"] = backend
            actual, _ = fixture.observe()
            self.assertEqual(actual, TAILSCALE.result("key-expired", expiry="2020-01-01T00:00:00Z"))
        fixture.data["Self"].update(Expired=True, KeyExpiry="malformed")
        self.assertEqual(fixture.observe()[0], TAILSCALE.result("key-expired"))
        fixture.origin.assert_not_called()

    def test_matching_existing_https_route_is_read_only_and_sanitized(self):
        fixture = Fixture(private_serve())
        fixture.data["Version"] = "1.94.1-tfixture"
        fixture.data["TailscaleIPs"] += ["fd7a:115c:a1e0::9", "192.168.0.9", "::1", ADDRESS]
        actual = fixture.configure()
        self.assertEqual(actual, TAILSCALE.result("connected", dashboard="ready", dashboard_url="https://" + HOST,
                                                 expiry="2099-01-01T00:00:00Z", native_node={"hostname": HOST,
                                                 "version": "1.94.1-tfixture", "addresses": [ADDRESS, "fd7a:115c:a1e0::9"]}))
        fixture.origin.assert_called_once_with(ROOT, "default", HOST)
        fixture.https.assert_called_once_with(HOST, 443, ADDRESS)
        self.assertFalse(any(payload is not None for _, payload, _ in fixture.calls))

    def test_missing_certificate_suffix_mismatch_and_malformed_dns_hide_dashboard(self):
        for field, value in (("CertDomains", []), ("CurrentTailnet", {"MagicDNSSuffix": "wrong.ts.net"}),
                             ("Self", {"DNSName": "orbis.fixture.ts.net/user"})):
            with self.subTest(field=field):
                fixture = Fixture(private_serve())
                fixture.data[field] = value
                actual = fixture.configure()
                self.assertEqual((actual["state"], actual["dashboard"], actual["dashboardUrl"]),
                                 ("connected", "unavailable", None))
                self.assertEqual(fixture.calls, [("/status?peers=false", None, None)])
                fixture.origin.assert_not_called()

    def test_native_node_with_magic_dns_without_certificates_has_actionable_setup(self):
        for domains in (None, []):
            with self.subTest(domains=domains):
                fixture = Fixture()
                fixture.data["CurrentTailnet"]["MagicDNSEnabled"] = True
                fixture.data["CertDomains"] = domains
                status = fixture.observe()[0]
                self.assertEqual(status["dashboardSetup"], "enable-https")
                self.assertIsNone(status["dashboardUrl"])
                with (patch.object(TAILSCALE, "tailscale_status", return_value=status),
                      patch.object(TAILSCALE, "prepare_dashboard_ingress") as gateway):
                    setup = TAILSCALE.tailscale_guided_setup(ROOT, "default", requested=True)
                gateway.assert_not_called()
                self.assertEqual(setup, {**status, "setupRequested": True})
                self.assertIn("Enable HTTPS certificates", TAILSCALE.tailscale_setup_guidance(setup))

    def test_wrong_proxy_funnel_path_and_foreground_routes_are_preserved(self):
        configs = [private_serve("http://192.0.2.1:8080"), private_serve("http://127.0.0.1:9000"),
                   {**private_serve(), "AllowFunnel": {AUTHORITY: True}},
                   {"TCP": {str(TAILSCALE.DEFAULT_SERVE_PORT): {"TCPForward": "127.0.0.1:8000"}}},
                   {"Foreground": {"session": private_serve()}}]
        nested = private_serve()
        nested["Web"][AUTHORITY]["Handlers"]["/custom"] = {"Text": "custom"}
        configs.append(nested)
        other_port = private_serve()
        other_port["Web"][HOST + ":8443"] = {"Handlers": {"/": {"Text": "same cookie scope"}}}
        configs.append(other_port)
        for config in configs:
            with self.subTest(config=config):
                fixture = Fixture(config)
                actual = fixture.configure()
                self.assertEqual((actual["dashboard"], actual["dashboardUrl"]), ("conflict", None))
                self.assertEqual(fixture.config, config)
                self.assertFalse(any(payload is not None for _, payload, _ in fixture.calls))

    def test_missing_owned_loopback_origin_cannot_publish_or_claim_readiness(self):
        for config in (None, private_serve()):
            fixture = Fixture(config)
            fixture.origin.return_value = None
            actual = fixture.configure()
            self.assertEqual((actual["dashboard"], actual["dashboardUrl"]), ("unavailable", None))
            self.assertFalse(any(payload is not None for _, payload, _ in fixture.calls))

    def test_opt_in_creates_only_private_https_route_and_rechecks_daemon(self):
        existing = {"Services": {"svc:example": {"Tun": True}}, "TCP": {"8081": {"HTTP": True}}}
        fixture = Fixture(existing)
        self.assertEqual(fixture.configure()["dashboard"], "ready")
        listen = TAILSCALE.DEFAULT_SERVE_PORT
        expected = {"TCP": {str(listen): {"HTTPS": True}},
                    "Web": {f"{HOST}:{listen}": {"Handlers": {"/": {"Proxy": f"http://127.0.0.1:{PORT}"}}}}}
        expected["Services"] = existing["Services"]
        expected["TCP"]["8081"] = existing["TCP"]["8081"]
        self.assertEqual(fixture.config, expected)
        writes = [(path, etag) for path, payload, etag in fixture.calls if payload is not None]
        self.assertEqual(writes, [("/serve-config", "a" * 64)])
        self.assertEqual(fixture.calls[-1], ("/serve-config", None, None))
        fixture.https.assert_called_once_with(HOST, listen, ADDRESS)

    def test_concurrent_serve_edit_is_not_overwritten_or_claimed_ready(self):
        fixture = Fixture()
        foreign = private_serve("http://127.0.0.1:9000")

        def request(path, *, payload=None, etag=None):
            if payload is not None:
                fixture.config = foreign
                fixture.etag = "c" * 64
            return fixture.request(path, payload=payload, etag=etag)

        observed = fixture.configure(request=request)
        self.assertEqual((observed["dashboard"], observed["dashboardUrl"]), ("conflict", None))
        self.assertEqual(fixture.config, foreign)

    def test_daemon_without_etag_or_changed_tailnet_cannot_be_changed(self):
        fixture = Fixture()
        fixture.etag = None
        self.assertEqual(fixture.configure()["dashboard"], "unavailable")
        fixture.etag = "a" * 64
        changed = {"BackendState": "NeedsLogin"}
        self.assertEqual(fixture.configure(request=lambda _: (changed, None))["dashboard"], "unavailable")
        self.assertFalse(any(payload is not None for _, payload, _ in fixture.calls))

    def test_opt_out_and_noninteractive_default_never_configure(self):
        before = TAILSCALE.result("connected")
        setup = Mock(return_value=TAILSCALE.result("connected", dashboard="ready", dashboard_url="https://" + HOST))
        with patch.object(TAILSCALE, "tailscale_status", return_value=before), patch.object(TAILSCALE, "configure_dashboard", setup), \
                patch.object(TAILSCALE, "prepare_dashboard_ingress", return_value="ready") as ingress:
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default"), before)
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default", ask=lambda _: ""), before)
            setup.assert_not_called()
            ingress.assert_not_called()
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default", requested=True)["dashboard"], "ready")
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default", ask=lambda _: " yes ")["dashboard"], "ready")
            self.assertEqual(setup.call_count, 2)
            self.assertEqual(ingress.call_count, 2)

    def test_read_only_setup_reports_a_detected_outage_or_expired_key(self):
        cases = (
            (TAILSCALE.result("unavailable"), None),
            (TAILSCALE.result("unavailable", package_detected=True), True),
            (TAILSCALE.result("key-expired", expiry="2026-11-30T00:00:00Z"), True),
        )
        for status, visible in cases:
            with self.subTest(status=status), patch.object(TAILSCALE, "tailscale_status", return_value=status), \
                    patch.object(TAILSCALE, "join_tailnet") as join, patch.object(TAILSCALE, "prepare_dashboard_ingress") as ingress:
                install, enroll = Mock(), Mock()
                result = TAILSCALE.tailscale_guided_setup(ROOT, "default", install_native=install, enroll_apps=enroll)
                self.assertEqual(result, status if visible else None)
                for change in (join, ingress, enroll, install):
                    change.assert_not_called()

    def test_effective_https_failure_with_configured_serve_hides_dashboard(self):
        fixture = Fixture(private_serve())
        fixture.https.return_value = False
        actual = fixture.configure()
        self.assertEqual((actual["dashboard"], actual["dashboardUrl"]), ("unavailable", None))
        self.assertFalse(any(payload is not None for _, payload, _ in fixture.calls))

    def test_interactive_tailnet_join_requires_separate_consent(self):
        connect = TAILSCALE.result("needs-login")
        requested = {**connect, "setupRequested": True}
        with patch.object(TAILSCALE, "tailscale_status", return_value=connect), patch.object(TAILSCALE, "join_tailnet") as join:
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default", requested=True), requested)
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default", requested=True, ask=lambda _: "no"), requested)
            join.assert_not_called()
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default", requested=True, ask=lambda _: "yes"), requested)
            join.assert_called_once_with()

    def test_optional_native_package_install_rechecks_status_and_offers_fresh_sign_in(self):
        absent = TAILSCALE.result("not-installed")
        sign_in = TAILSCALE.result("needs-login")
        install, ask = Mock(return_value=True), Mock(return_value="yes")
        with patch.object(TAILSCALE, "tailscale_status", side_effect=[absent, absent, sign_in, sign_in]), \
             patch.object(TAILSCALE, "join_tailnet") as join:
            self.assertIsNone(TAILSCALE.tailscale_guided_setup(ROOT, "default", install_native=install))
            install.assert_not_called()
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default", ask=ask, install_native=install),
                             {**sign_in, "setupRequested": True})
            ask.assert_called_once()
            install.assert_called_once_with()
            join.assert_called_once_with()

    def test_optional_package_failure_preserves_installer_status_and_existing_daemon(self):
        unavailable = TAILSCALE.result("not-installed")
        existing = TAILSCALE.result("disconnected")
        install = Mock(side_effect=OSError("apt unavailable"))
        with patch.object(TAILSCALE, "tailscale_status", side_effect=[unavailable, unavailable, existing]):
            failed = TAILSCALE.tailscale_guided_setup(ROOT, "default", requested=True, install_native=install)
            self.assertEqual(failed, {**unavailable, "setupRequested": True, "nativeSetup": "needs-attention"})
            self.assertIn("requires attention", TAILSCALE.tailscale_setup_guidance(failed))
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default", requested=True, install_native=install),
                             {**existing, "setupRequested": True})
            install.assert_called_once_with()


class TailscaleDashboardOriginTests(unittest.TestCase):
    def setUp(self):
        self.core = "172.18.0.2"
        self.proxy = ("a" * 64, "b" * 64, "172.18.0.3", PORT)
        self.desired = TAILSCALE.dashboard_route_file(HOST, self.core)
        self.entries = [
            {"name": "web", "address": ":80", "asDefault": True},
            {"name": "websecure", "address": ":443", "asDefault": True},
            {"name": "orbis-tailnet", "address": ":8445"},
            {"name": "orbis-tailnet-dashboard", "address": ":8446"},
            {"name": "traefik", "address": ":8080"},
        ]
        active = copy.deepcopy(self.desired["http"])
        for key, members in active.items():
            active[key] = {name + "@file": {**member, "status": "enabled"} for name, member in members.items()}
        active["routers"][TAILSCALE.DASHBOARD_ROUTE_NAME]["using"] = [TAILSCALE.DASHBOARD_ENTRYPOINT]
        active["routers"]["dashboard@docker"] = {"rule": "PathPrefix(`/`)", "entryPoints": ["web"], "service": "dashboard"}
        self.live = active

    def update_fixture(self, root, dedicated):
        directory = root / "traefik" / "dynamic"
        directory.mkdir(parents=True, exist_ok=True)
        file = directory / TAILSCALE.DASHBOARD_ROUTE_FILE
        file.write_bytes(TAILSCALE.route_file_bytes(self.desired))
        file.chmod(0o600)
        handoff = {"name": HOST, "bridge": self.proxy[1], "gatewayId": self.proxy[0], "listen": PORT, "source": self.core,
                   "kind": "dedicated" if dedicated else "stock", "responderPort": 731 if dedicated else None}
        record = {"id": "11111111-1111-4111-8111-111111111111", "nonce": "b" * 64, "tailnetDashboard": handoff}
        responder = {"NetworkSettings": {
            "Networks": {TAILSCALE.MAIN_BRIDGE: {"NetworkID": self.proxy[1], "IPAddress": "172.18.0.89"}},
            "Ports": {"3000/tcp": [{"HostIp": "127.0.0.1", "HostPort": "731"}]} if dedicated else {}}}
        return file, record, responder

    def test_private_update_manifest_only_allows_the_exact_job_route(self):
        identifier = "11111111-1111-4111-8111-111111111111"
        for kind, port in (("stock", None), ("dedicated", 731)):
            route = TAILSCALE.dashboard_handoff_route(HOST, identifier, port)
            with self.subTest(kind=kind):
                self.assertTrue(TAILSCALE.generated_dashboard_shape(route, handoff=kind))
                self.assertFalse(TAILSCALE.generated_dashboard_shape(route))
                self.assertFalse(TAILSCALE.generated_dashboard_shape(route, handoff="dedicated" if not port else "stock"))
                changed = copy.deepcopy(route)
                changed["http"]["routers"][TAILSCALE.DASHBOARD_ENTRYPOINT]["entryPoints"].append("web")
                self.assertFalse(TAILSCALE.generated_dashboard_shape(changed, handoff=kind))
                if port:
                    service = next(iter(route["http"]["services"]))
                    changed = copy.deepcopy(route)
                    changed["http"]["services"][service]["loadBalancer"]["servers"][0]["url"] = "http://0.0.0.0:731"
                    self.assertFalse(TAILSCALE.generated_dashboard_shape(changed, handoff=kind))
        for port in (1, True, 1024, "731"):
            with self.assertRaises(ValueError):
                TAILSCALE.dashboard_handoff_route(HOST, identifier, port)

    def test_private_update_switch_reuses_route_and_releases_to_the_new_controller(self):
        real_directory = TAILSCALE.tailnet_dynamic_directory
        for dedicated in (False, True):
            with self.subTest(dedicated=dedicated), tempfile.TemporaryDirectory() as temporary:
                root = Path(temporary)
                file, record, responder = self.update_fixture(root, dedicated)
                moved = "172.18.0.9"
                returned = TAILSCALE.dashboard_route_file(HOST, moved)
                _rules, maintenance, _challenge = TAILSCALE.dashboard_handoff_settings(record)
                unrelated = file.parent / "ordinary.yml"
                unrelated.write_bytes(b"ordinary route")

                def runtime(*_):
                    path = file.read_bytes().partition(b"\n")[2]
                    definition = json.loads(path)["http"]
                    live = {key: {name + "@file": {**value, "status": "enabled"} for name, value in members.items()}
                            for key, members in definition.items()}
                    route = live["routers"][TAILSCALE.DASHBOARD_ROUTE_NAME]
                    route["using"] = [TAILSCALE.DASHBOARD_ENTRYPOINT]
                    if route["service"].endswith("@docker"):
                        live["services"] = {route["service"]: {"status": "enabled", "loadBalancer": {
                            "servers": [{"url": "http://172.18.0.89:3000"}], "passHostHeader": True}}}
                    return live

                with patch.object(TAILSCALE, "dashboard_handoff_runtime", side_effect=runtime), \
                        patch.object(TAILSCALE, "dashboard_gateway", return_value=(self.proxy, moved, self.live)), \
                        patch.object(TAILSCALE, "dashboard_responder_probe", return_value=True) as probe, \
                        patch.object(TAILSCALE, "healthy_dashboard", return_value=True) as healthy, \
                        patch.object(TAILSCALE, "tailnet_dynamic_directory", side_effect=lambda root, **_: real_directory(root)):
                    TAILSCALE.switch_dashboard_handoff(root, "fixture", record, responder)
                    self.assertEqual(file.read_bytes(), TAILSCALE.route_file_bytes(maintenance))
                    self.assertEqual(file.stat().st_mode & 0o777, 0o600)
                    switched = file.stat().st_ino
                    TAILSCALE.switch_dashboard_handoff(root, "fixture", record, responder)
                    self.assertEqual(file.stat().st_ino, switched)
                    healthy.assert_not_called()
                    self.assertEqual(probe.call_args.args[:2], (PORT, HOST))
                    TAILSCALE.switch_dashboard_handoff(root, "fixture", record, responder, release=True)
                    self.assertEqual(file.read_bytes(), TAILSCALE.route_file_bytes(returned))
                    self.assertEqual(unrelated.read_bytes(), b"ordinary route")
                    healthy.assert_called_once()

    def test_update_route_preserves_foreign_file_and_refuses_a_loopback_mismatch(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file, record, responder = self.update_fixture(root, True)
            original = file.read_bytes()
            with patch.object(TAILSCALE, "dashboard_responder_probe", return_value=False):
                with self.assertRaisesRegex(ValueError, "loopback"):
                    TAILSCALE.switch_dashboard_handoff(root, "fixture", record, responder)
            self.assertEqual(file.read_bytes(), original)
            file.write_bytes(TAILSCALE.route_file_bytes(TAILSCALE.dashboard_route_file(HOST, "172.20.0.6")))
            real_directory = TAILSCALE.tailnet_dynamic_directory
            with patch.object(TAILSCALE, "dashboard_responder_probe", return_value=True), \
                    patch.object(TAILSCALE, "tailnet_dynamic_directory", side_effect=lambda root, **_: real_directory(root)):
                with self.assertRaisesRegex(ValueError, "changed outside"):
                    TAILSCALE.switch_dashboard_handoff(root, "fixture", record, responder)
            self.assertIn(b"172.20.0.6", file.read_bytes())

    def test_stock_update_route_rejects_added_or_changed_backends(self):
        route = TAILSCALE.dashboard_handoff_route(HOST, "11111111-1111-4111-8111-111111111111", None)
        active = copy.deepcopy(self.live)
        identifier = route["http"]["routers"][TAILSCALE.DASHBOARD_ENTRYPOINT]["service"]
        active["routers"][TAILSCALE.DASHBOARD_ROUTE_NAME]["service"] = identifier
        active["services"][identifier] = {"status": "enabled", "loadBalancer": {
            "servers": [{"url": "http://172.18.0.89:3000"}], "passHostHeader": True}}
        options = {"require_active": True, "responder_address": "172.18.0.89"}
        self.assertTrue(TAILSCALE.dashboard_runtime_matches(active, route, **options))
        changed = copy.deepcopy(active)
        changed["services"][identifier]["loadBalancer"]["servers"].append({"url": "http://172.18.0.90:3000"})
        self.assertFalse(TAILSCALE.dashboard_runtime_matches(changed, route, **options))
        active["services"][identifier]["usedBy"] = ["unrelated@docker"]
        self.assertFalse(TAILSCALE.dashboard_runtime_matches(active, route, **options))

    def test_update_capture_preserves_local_access_without_an_active_tailnet(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file, record, _responder = self.update_fixture(root, False)
            content = file.read_bytes()
            source = {"container": {"NetworkSettings": {"Networks": {
                TAILSCALE.MAIN_BRIDGE: {"NetworkID": self.proxy[1], "IPAddress": self.core}}}},
                      "overlay": {"network": TAILSCALE.MAIN_BRIDGE, "proxyId": self.proxy[0]}}
            with patch.object(TAILSCALE, "dashboard_gateway", return_value=(self.proxy, self.core, self.live)), \
                    patch.object(TAILSCALE, "dashboard_setup_observation") as observe:
                observe.side_effect = FileNotFoundError
                self.assertIsNone(TAILSCALE.capture_dashboard_handoff(root, "fixture", source))
                observe.side_effect = None
                serve = private_serve()
                observe.return_value = (HOST, serve, 'verified')
                self.assertEqual(TAILSCALE.capture_dashboard_handoff(root, "fixture", source), record["tailnetDashboard"])
                funnel = {**serve, "AllowFunnel": {f"{HOST}:443": True}}
                observe.return_value = (HOST, funnel, 'unapproved')
                self.assertIsNone(TAILSCALE.capture_dashboard_handoff(root, "fixture", source))
                observe.return_value = (HOST, serve, 'verified')
                source["container"]["NetworkSettings"]["Networks"][TAILSCALE.MAIN_BRIDGE]["IPAddress"] = "172.18.0.99"
                with self.assertRaisesRegex(ValueError, "verified installation"):
                    TAILSCALE.capture_dashboard_handoff(root, "fixture", source)
            self.assertEqual(file.read_bytes(), content)

    def test_update_capture_keeps_local_updates_available_on_older_docker(self):
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            file, _record, _responder = self.update_fixture(root, True)
            content = file.read_bytes()
            source = {"container": {"NetworkSettings": {"Networks": {
                TAILSCALE.MAIN_BRIDGE: {"NetworkID": self.proxy[1]},
                TAILSCALE.CORE_BRIDGE: {"IPAddress": self.core}}}},
                      "overlay": {"network": TAILSCALE.MAIN_BRIDGE, "proxyId": "a" * 64}}
            gateway = TAILSCALE.DedicatedProxy(self.proxy[0], self.proxy[1], "127.0.0.1", PORT)
            directory = TAILSCALE.tailnet_dynamic_directory
            with patch.object(TAILSCALE, "dedicated_gateway_present", return_value=True), \
                    patch.object(TAILSCALE, "ingress_mount_source", return_value=root / "traefik"), \
                    patch.object(TAILSCALE, "dashboard_gateway", return_value=(gateway, self.core, self.live)), \
                    patch.object(TAILSCALE, "dashboard_setup_observation", return_value=(HOST, private_serve(), "fixture")), \
                    patch.object(TAILSCALE, "tailnet_dynamic_directory", side_effect=lambda root, **_: directory(root)), \
                    patch.object(TAILSCALE, "docker_nat_bridge", return_value=False), \
                    patch.object(TAILSCALE, "free_dashboard_responder_port") as unused:
                self.assertIsNone(TAILSCALE.capture_dashboard_handoff(root, "fixture", source))
                unused.assert_not_called()
            self.assertEqual(file.read_bytes(), content)

    def test_origin_requires_exact_isolated_router_and_local_dashboard(self):
        state = (self.proxy, self.core, self.live)
        with patch.object(TAILSCALE, "dashboard_gateway", return_value=state), patch.object(TAILSCALE, "healthy_dashboard", return_value=True) as health:
            self.assertEqual(TAILSCALE.dashboard_port(ROOT, "default", HOST), PORT)
            self.assertEqual(health.call_args.args[0].host, "127.0.0.1")
            self.assertEqual(health.call_args.args[0].port, PORT)
            self.assertEqual(health.call_args.args[1], HOST)
        for failed in (None, (self.proxy, "172.18.0.9", self.live), (self.proxy, self.core, {})):
            with self.subTest(failed=failed), patch.object(TAILSCALE, "dashboard_gateway", return_value=failed), \
                    patch.object(TAILSCALE, "healthy_dashboard") as health:
                self.assertIsNone(TAILSCALE.dashboard_port(ROOT, "default", HOST))
                health.assert_not_called()

    def test_legacy_http_serve_does_not_claim_a_usable_address(self):
        fixture = Fixture(private_serve())
        with patch.object(TAILSCALE, "dashboard_gateway", return_value=None):
            current, _details = TAILSCALE.observe(ROOT, "default", request=fixture.request, https=fixture.https)
        self.assertEqual((current["dashboard"], current["dashboardUrl"]), ("unavailable", None))
        fixture.https.assert_not_called()
        self.assertEqual(fixture.config, private_serve())

    def test_isolated_dashboard_refuses_broad_public_or_inherited_router(self):
        for field, value in (("rule", "HostRegexp(`.*`)"), ("entryPoints", ["orbis-tailnet-dashboard", "web"]),
                             ("using", ["orbis-tailnet-dashboard", "web"]), ("middlewares", []), ("tls", {})):
            changed = copy.deepcopy(self.live)
            changed["routers"][TAILSCALE.DASHBOARD_ROUTE_NAME][field] = value
            with self.subTest(field=field):
                self.assertFalse(TAILSCALE.dashboard_runtime_matches(changed, self.desired, require_active=True))
        self.live["routers"]["outside@file"] = {"entryPoints": ["web"], "service": TAILSCALE.DASHBOARD_ENTRYPOINT,
                                             "rule": "PathPrefix(`/`)"}
        self.assertFalse(TAILSCALE.dashboard_runtime_matches(self.live, self.desired, require_active=True))

    def test_dashboard_gateway_only_accepts_selected_stock_bridge_and_second_loopback_listener(self):
        core = {"networks": {TAILSCALE.MAIN_BRIDGE: {"NetworkID": self.proxy[1], "IPAddress": self.core}}}
        runtime = Mock(side_effect=[self.entries, self.live])
        with patch.object(TAILSCALE, "docker_read", return_value=b'"unix:///run/docker.sock"'), \
                patch.object(TAILSCALE, "local_proxy", return_value=self.proxy) as inspect, \
                patch.object(TAILSCALE, "docker_nat_bridge", return_value=True), \
                patch.object(TAILSCALE, "owned_core_container", return_value=(core, str(ROOT / "apps"))):
            result = TAILSCALE.dashboard_gateway(ROOT, "default", daemon=lambda: True, runtime=runtime)
            self.assertEqual(result, (self.proxy, self.core, self.live))
            self.assertEqual(inspect.call_args.kwargs, {"container_port": 8446})
            self.assertEqual([call.args[1] for call in runtime.call_args_list], ["/api/entrypoints", "/api/rawdata"])
        for entry in ({**self.entries[-2], "asDefault": True}, {**self.entries[-2], "address": ":8445"},
                      {**self.entries[-2], "forwardedHeaders": {"insecure": True}}):
            entries = [*self.entries[:3], entry, self.entries[-1]]
            self.assertFalse(TAILSCALE.stock_entrypoint_isolation(entries, name=TAILSCALE.DASHBOARD_ENTRYPOINT, port=8446))

    def test_dedicated_gateway_uses_only_proven_loopback_listeners_and_never_switches_to_public_proxy(self):
        core = {"id": "d" * 64, "mounts": ["one", "two"],
                "networks": {TAILSCALE.MAIN_BRIDGE: {"NetworkID": self.proxy[1], "IPAddress": self.core}}}
        gateway = SimpleNamespace(id="c" * 64, dashboardPort=703, appsPort=704, apiPort=705)
        entries = [
            {"name": TAILSCALE.DASHBOARD_ENTRYPOINT, "address": "127.0.0.1:703"},
            {"name": TAILSCALE.TAILNET_ENTRYPOINT, "address": "127.0.0.1:704"},
            {"name": "traefik", "address": "127.0.0.1:705", "asDefault": True},
        ]
        with patch.object(TAILSCALE, "docker_read", return_value=b'"unix:///run/docker.sock"'), \
                patch.object(TAILSCALE, "dedicated_gateway_present", return_value=True), \
                patch.object(TAILSCALE, "DedicatedIngress") as ingress, \
                patch.object(TAILSCALE, "docker_nat_bridge", return_value=True), \
                patch.object(TAILSCALE, "private_controller_address", return_value="172.20.0.2"), \
                patch.object(TAILSCALE, "owned_core_container", return_value=(core, str(ROOT / "apps"))) as controller, \
                patch.object(TAILSCALE, "local_proxy") as public:
            ingress.inspect.return_value = gateway
            runtime = Mock(side_effect=[entries, self.live])
            controller.side_effect = [(core, str(ROOT / "apps")), ({**core, "mounts": ["two", "one"]}, str(ROOT / "apps"))]
            result = TAILSCALE.dashboard_gateway(ROOT, "default", daemon=lambda: True, runtime=runtime)
            self.assertEqual(result, (TAILSCALE.DedicatedProxy(gateway.id, self.proxy[1], "127.0.0.1", 703), "172.20.0.2", self.live))
            self.assertEqual(runtime.call_args.args, ("127.0.0.1", "/api/rawdata"))
            self.assertEqual(runtime.call_args.kwargs, {"port": 705})
            controller.side_effect = None
            for override in ({"address": ":703"}, {"asDefault": True}, {"forwardedHeaders": {"insecure": True}}):
                runtime = Mock(return_value=[{**entries[0], **override}, *entries[1:]])
                self.assertIsNone(TAILSCALE.dashboard_gateway(ROOT, "default", daemon=lambda: True, runtime=runtime))
                self.assertEqual(runtime.call_count, 1)
            ingress.inspect.side_effect = [gateway, None]
            runtime = Mock(side_effect=[entries, self.live])
            self.assertIsNone(TAILSCALE.dashboard_gateway(ROOT, "default", daemon=lambda: True, runtime=runtime))
            public.assert_not_called()

    def test_dedicated_core_upstream_requires_an_owned_internal_bridge_without_apps(self):
        controller_id, bridge_id = "c" * 64, "d" * 64
        address = "172.20.0.2"
        core = {"id": controller_id, "networks": {TAILSCALE.CORE_BRIDGE: {"NetworkID": bridge_id, "IPAddress": address}}}
        network = {"Id": bridge_id, "Name": TAILSCALE.CORE_BRIDGE, "Scope": "local", "Driver": "bridge",
                   "Internal": True, "Ingress": False, "Options": {},
                   "Labels": {"com.docker.compose.project": "runtipi", "com.docker.compose.network": "tipi_core_network"},
                   "Containers": {controller_id: {"Name": "runtipi", "IPv4Address": address + "/16"},
                                  "e" * 64: {"Name": "runtipi-db"}, "f" * 64: {"Name": "runtipi-queue"}}}
        with patch.object(TAILSCALE, "docker_read", side_effect=lambda *_: json.dumps(network).encode()):
            self.assertEqual(TAILSCALE.private_controller_address(ROOT, "default", core), address)
            binding = "com.docker.network.bridge.host_binding_ipv4"
            for value in ("127.0.0.1", "0.0.0.0"):
                network["Options"] = {binding: value}
                self.assertEqual(TAILSCALE.private_controller_address(ROOT, "default", core), address)
            for options in ({binding: "invalid"}, {binding:"127.0.0.1", "com.docker.network.bridge.gateway_mode_ipv4":"routed"}):
                network["Options"] = options
                self.assertIsNone(TAILSCALE.private_controller_address(ROOT, "default", core))
            network["Options"] = {binding: "127.0.0.1"}
            network["Containers"]["a" * 64] = {"Name": "retained-app"}
            self.assertIsNone(TAILSCALE.private_controller_address(ROOT, "default", core))
            network["Containers"].pop("a" * 64)
            network["Containers"][controller_id]["IPv4Address"] = "172.20.0.9/16"
            self.assertIsNone(TAILSCALE.private_controller_address(ROOT, "default", core))
            network["Containers"][controller_id]["IPv4Address"] = address + "/16"
            network["Containers"].pop("f" * 64)
            self.assertIsNone(TAILSCALE.private_controller_address(ROOT, "default", core))
            core["imageId"] = "sha256:" + "1" * 64
            for backend, expected in ((None, None), ("postgres.v1", address)):
                with patch.object(TAILSCALE, "docker_read", side_effect=[json.dumps(network), json.dumps(backend)]) as read:
                    self.assertEqual(TAILSCALE.private_controller_address(ROOT, "default", core), expected)
                    self.assertEqual(read.call_args.args[2][-1], core["imageId"])
            network["Internal"] = False
            self.assertIsNone(TAILSCALE.private_controller_address(ROOT, "default", core))

    def test_stock_proxy_dashboard_publication_does_not_fall_back_to_port_80(self):
        proxy = {"id": self.proxy[0], "running": True, "image": "traefik:v3.6.12",
                 "networks": {TAILSCALE.MAIN_BRIDGE: {"NetworkID": self.proxy[1], "IPAddress": self.proxy[2]}},
                 "labels": {"com.docker.compose.project.working_dir": str(ROOT),
                            "com.docker.compose.service": "runtipi-reverse-proxy"},
                 "mounts": [{"Destination": "/etc/traefik", "Type": "bind", "Source": str(ROOT / "traefik"), "RW": False}],
                 "ports": {"80/tcp": [{"HostIp": "0.0.0.0", "HostPort": str(PORT)}]}}
        with patch.object(TAILSCALE, "docker_read", side_effect=lambda *_: json.dumps(proxy).encode()):
            self.assertIsNone(TAILSCALE.local_proxy(ROOT, "default", container_port=8446))
            proxy["ports"]["8446/tcp"] = [{"HostIp": "127.0.0.1", "HostPort": str(PORT)}]
            self.assertEqual(TAILSCALE.local_proxy(ROOT, "default", container_port=8446), self.proxy)
            proxy["ports"]["8446/tcp"].append({"HostIp": "::", "HostPort": str(PORT)})
            self.assertIsNone(TAILSCALE.local_proxy(ROOT, "default", container_port=8446))

    def test_setup_installs_one_protected_dashboard_file_and_preserves_unrelated_files(self):
        fixture = Fixture()
        gateway = Mock(return_value=(self.proxy, self.core, {}))
        active = Mock(return_value=PORT)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            folder = root / "traefik" / "dynamic"
            folder.mkdir(parents=True)
            ordinary = folder / "dynamic.yml"
            ordinary.write_bytes(b"ordinary fixture")
            result = TAILSCALE.prepare_dashboard_ingress(root, "default", request=fixture.request, gateway=gateway, active=active)
            self.assertEqual(result, "ready")
            managed = folder / TAILSCALE.DASHBOARD_ROUTE_FILE
            initial = managed.stat()
            self.assertEqual(managed.read_bytes(), TAILSCALE.route_file_bytes(self.desired))
            self.assertEqual(initial.st_mode & 0o777, 0o600)
            self.assertEqual(ordinary.read_bytes(), b"ordinary fixture")
            gateway.return_value = (self.proxy, self.core, self.live)
            self.assertEqual(TAILSCALE.prepare_dashboard_ingress(root, "default", request=fixture.request,
                                                               gateway=gateway, active=active), "ready")
            self.assertEqual(managed.stat().st_ino, initial.st_ino)
            self.assertEqual(managed.stat().st_mtime_ns, initial.st_mtime_ns)
            self.assertFalse(any(payload for _, payload, _ in fixture.calls))

    def test_setup_refuses_legacy_and_custom_ingress_without_mutating_either(self):
        fixture = Fixture(private_serve("http://127.0.0.1:80"))
        gateway = Mock(return_value=(self.proxy, self.core, {}))
        active = Mock()
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            folder = root / "traefik" / "dynamic"
            folder.mkdir(parents=True)
            managed = folder / TAILSCALE.DASHBOARD_ROUTE_FILE
            self.assertEqual(TAILSCALE.prepare_dashboard_ingress(root, "default", request=fixture.request,
                                                               gateway=gateway, active=active), "conflict")
            self.assertFalse(managed.exists())
            self.assertEqual(fixture.config, private_serve("http://127.0.0.1:80"))
            fixture.config = None
            managed.write_text("custom preserved")
            managed.chmod(0o600)
            self.assertEqual(TAILSCALE.prepare_dashboard_ingress(root, "default", request=fixture.request,
                                                               gateway=gateway, active=active), "conflict")
            self.assertEqual(managed.read_text(), "custom preserved")
            self.assertFalse(any(payload for _, payload, _ in fixture.calls))
            active.assert_not_called()

    def test_upgrade_refreshes_only_owned_dashboard_with_existing_native_route(self):
        fixture = Fixture(private_serve())
        moved = "172.18.0.9"
        gateway = Mock(return_value=(self.proxy, moved, self.live))
        active = Mock(return_value=PORT)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            folder = root / "traefik" / "dynamic"
            folder.mkdir(parents=True)
            managed = folder / TAILSCALE.DASHBOARD_ROUTE_FILE
            options = {"request": fixture.request, "gateway": gateway, "active": active, "existing_only": True}
            self.assertEqual(TAILSCALE.prepare_dashboard_ingress(root, "default", **options), "unchanged")
            self.assertFalse(managed.exists())
            old = TAILSCALE.route_file_bytes(self.desired)
            managed.write_bytes(old)
            managed.chmod(0o600)
            fixture.config = None
            self.assertEqual(TAILSCALE.prepare_dashboard_ingress(root, "default", **options), "unchanged")
            self.assertEqual(managed.read_bytes(), old)
            active.assert_not_called()
            fixture.config = private_serve()
            self.assertEqual(TAILSCALE.prepare_dashboard_ingress(root, "default", **options), "ready")
            self.assertEqual(managed.read_bytes(), TAILSCALE.route_file_bytes(TAILSCALE.dashboard_route_file(HOST, moved)))
            self.assertFalse(any(payload for _, payload, _ in fixture.calls))

    def test_opt_in_provisions_old_install_without_writing_public_proxy_files_or_native_serve(self):
        proxy = TAILSCALE.DedicatedProxy("c" * 64, self.proxy[1], "127.0.0.1", 703)
        fixture = Fixture()
        snapshot = (proxy, self.core, {})
        active = Mock(return_value=proxy.port)
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            public = root / "traefik" / "dynamic"
            public.mkdir(parents=True)
            existing = public / "dynamic.yml"
            existing.write_text("ordinary fixture")
            private = root / "owned-state" / "dynamic"
            private.mkdir(parents=True)
            provision = Mock(return_value=True)
            gateway = Mock(return_value=None)
            options = {"request": fixture.request, "gateway": gateway, "active": active, "provision": provision}
            self.assertEqual(TAILSCALE.prepare_dashboard_ingress(root, "default", existing_only=True, **options), "unavailable")
            provision.assert_not_called()
            fixture.config = private_serve()
            self.assertEqual(TAILSCALE.prepare_dashboard_ingress(root, "default", **options), "unavailable")
            provision.assert_not_called()
            fixture.config = None
            gateway.side_effect = [None, snapshot, snapshot]

            @contextmanager
            def directory(selected):
                self.assertEqual(selected, root)
                opened = os.open(private, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    yield None, opened
                finally:
                    os.close(opened)

            with patch.object(TAILSCALE, "ingress_gateway_directory", side_effect=directory):
                self.assertEqual(TAILSCALE.prepare_dashboard_ingress(root, "default", **options), "ready")
            provision.assert_called_once_with(root, "default")
            managed = private / TAILSCALE.DASHBOARD_ROUTE_FILE
            self.assertEqual(managed.read_bytes(), TAILSCALE.route_file_bytes(self.desired))
            self.assertEqual(set(public.iterdir()), {existing})
            self.assertEqual(existing.read_text(), "ordinary fixture")
            self.assertFalse(any(payload for _, payload, _ in fixture.calls))

    def test_gateway_provision_is_discarded_if_native_serve_authority_changes(self):
        fixture = Fixture()
        gateway = Mock(return_value=None)

        def concurrent_setup(*_args):
            fixture.config = private_serve()
            return True

        active = Mock(return_value=703)
        self.assertEqual(TAILSCALE.prepare_dashboard_ingress(ROOT, "default", request=fixture.request, gateway=gateway,
                                                              active=active, provision=concurrent_setup), "unavailable")
        self.assertEqual(gateway.call_count, 1)
        active.assert_not_called()

    def test_effective_dashboard_checks_https_and_does_not_accept_redirects(self):
        health = Mock(status=200, read=Mock(return_value=b'{"status":"ok","details":{"queue":{"status":"up"}}}'))
        page = Mock(status=200, read=Mock(return_value=b'<title>Orbis</title><div id="root"></div>'),
                    getheader=Mock(return_value="text/html; charset=utf-8"))
        connection = Mock()
        connection.getresponse.side_effect = [self.response(health), self.response(page)]
        with patch.object(TAILSCALE, "TailnetHTTPSConnection", return_value=connection) as create:
            self.assertTrue(TAILSCALE.dashboard_https(HOST, 443, ADDRESS))
        create.assert_called_once_with(HOST, 443, ADDRESS)
        self.assertEqual([call.args[:2] for call in connection.request.call_args_list], [("GET", "/api/health"), ("GET", "/")])
        for status in (301, 302, 307, 503):
            with self.subTest(status=status):
                connection.getresponse.side_effect = [self.response(health), self.response(Mock(status=status))]
                with patch.object(TAILSCALE, "TailnetHTTPSConnection", return_value=connection):
                    self.assertFalse(TAILSCALE.dashboard_https(HOST, 443, ADDRESS))

    def test_dashboard_accepts_legacy_shell_with_inline_assets_and_root_attributes(self):
        health = Mock(status=200, read=Mock(return_value=b'{"status":"ok","details":{"queue":{"status":"up"}}}'))
        page = Mock(status=200, getheader=Mock(return_value="text/html; charset=utf-8"))
        connection = Mock()
        intro = b"<title>Orbis</title><style>" + b"x" * (68 * 1024) + b"</style>"
        for document, expected in (
            (intro + b'<div id="root" data-theme="dark"></div>', True),
            (intro + b'<main id="root" tabindex="-1"></main>', True),
            (intro + b'<div id="root-other"></div>', False),
            (intro + b'<span id="root"></span>', False),
            (b'<title>Orbis</title><div id="root"></div>' + b"x" * TAILSCALE.PAGE_LIMIT, False),
        ):
            page.read.return_value = document
            connection.getresponse.side_effect = [self.response(health), self.response(page)]
            self.assertEqual(TAILSCALE.healthy_dashboard(connection, HOST), expected)

    @staticmethod
    def response(value):
        class Resource:
            def __enter__(self):
                return value

            def __exit__(self, *_args):
                return None
        return Resource()


class AppRouteTests(unittest.TestCase):
    def setUp(self):
        self.fixture = Fixture(private_serve())
        self.fixture.data["Self"]["Tags"] = ["tag:apps"]
        self.alias = "photos.fixture.ts.net"
        self.svc = "svc:photos"
        self.vip = "100.100.101.100"
        self.fixture.data["Self"]["CapMap"] = {"service-host": [{self.svc: [self.vip]}]}
        self.app = "photos:store"
        self.port = 8082
        self.fixture.config["Services"] = {self.svc: {
            "TCP": {"443": {"HTTPS": True}},
            "Web": {self.alias + ":443": {"Handlers": {"/": {"Proxy": f"http://127.0.0.1:{self.port}"}}}},
        }}
        self.advertised = [self.svc]
        self.services = {self.svc: {
            "Name": self.svc,
            "Addrs": [self.vip],
            "Ports": [{"Proto": 6, "Ports": {"First": 443, "Last": 443}}],
        }}
        self.owners = {self.port: [self.app]}
        self.probe = Mock(return_value=True)
        self.probes = TAILSCALE.TailscaleAppProbes()
        self.addCleanup(self.probes.close)

    def request(self, path):
        if path == "/services":
            return self.services, None
        if path == "/prefs":
            return {"AdvertiseServices": self.advertised}, None
        return self.fixture.request(path)

    def observed(self):
        return TAILSCALE.tailscale_routes(ROOT, "default", probes=self.probes, request=self.request,
                                          inventory=lambda *_: self.owners, https=self.probe, protected=lambda *_: {})

    def test_distinct_advertised_service_with_owned_port_and_healthy_tls(self):
        actual = self.observed()
        self.assertEqual(actual, {"version": 1, "apps": {
            self.app: {"state": "ready", "url": "https://" + self.alias, "reason": None}}})
        self.probe.assert_called_once_with(self.alias, self.vip)

    def test_native_string_https_routes_and_registers_only_the_exact_private_service(self):
        details = self.services[self.svc]
        details["Ports"] = ["tcp:443"]
        identity = TAILSCALE.native_node_identity(self.request)
        self.assertEqual(TAILSCALE.registerable_web_services(self.request, identity, [self.svc]),
                         {self.svc: details})
        self.assertEqual(self.observed()["apps"][self.app]["url"], "https://" + self.alias)
        self.probe.assert_called_once_with(self.alias, self.vip)

        self.probe.reset_mock()
        for entry in ("tcp:442-444", "udp:443", "443", "tcp:*", "tcp:0443", "tcp:443\n"):
            with self.subTest(entry=entry):
                details["Ports"] = [entry]
                self.assertEqual(TAILSCALE.registerable_web_services(self.request, identity, [self.svc]), {})
                self.assertEqual(self.observed()["apps"], {})
        self.probe.assert_not_called()

    def test_missing_approval_visibility_or_ambiguous_port_never_emits_link(self):
        self.advertised = []
        self.assertEqual(self.observed()["apps"], {})
        self.advertised = [self.svc]
        self.services[self.svc]["Addrs"] = ["192.0.2.42"]
        self.assertEqual(self.observed()["apps"], {})
        self.services[self.svc]["Addrs"] = [self.vip]
        self.owners[self.port] = [self.app, "other:store"]
        self.assertEqual(self.observed()["apps"], {})
        self.probe.assert_not_called()

    def test_live_app_link_is_withdrawn_when_the_local_service_approval_is_removed(self):
        self.assertEqual(self.observed()["apps"][self.app]["state"], "ready")
        self.fixture.data["Self"]["CapMap"] = {}
        configured = {}
        dashboard, routes = TAILSCALE.native_service_routes(self.request, configured_web=configured)
        self.assertEqual(dashboard, "https://" + HOST)
        self.assertEqual(routes, {})
        self.assertEqual(configured, {self.alias: (self.vip, self.port)})
        self.assertEqual(self.observed()["apps"], {})
        self.probe.assert_called_once_with(self.alias, self.vip)

    def test_https_probe_uses_only_addresses_approved_for_this_host(self):
        self.services[self.svc]["Addrs"].insert(0, "100.64.0.10")
        self.assertEqual(self.observed()["apps"][self.app]["state"], "ready")
        self.probe.assert_called_once_with(self.alias, self.vip)

    def test_pending_service_metadata_preserves_the_dashboard(self):
        for path in ("/prefs", "/services"):
            def request(query):
                return (None, None) if query == path else self.request(query)

            self.assertEqual(TAILSCALE.native_service_routes(request), ("https://" + HOST, {}))

    def test_service_needs_dedicated_host_and_private_matching_route(self):
        self.fixture.config["AllowFunnel"] = {self.alias + ":443": True}
        self.assertEqual(self.observed()["apps"], {})
        del self.fixture.config["AllowFunnel"]
        self.fixture.data["Self"]["DNSName"] = self.alias
        self.fixture.data["CertDomains"] = [self.alias]
        self.assertEqual(self.observed()["apps"], {})
        self.probe.assert_not_called()

    def test_unreachable_alias_reports_offline(self):
        self.probe.return_value = False
        self.assertEqual(self.observed()["apps"][self.app], {"state": "unavailable", "url": None, "reason": "offline"})

    def test_off_origin_redirect_is_reported_without_a_launch_url(self):
        self.probe.return_value = "redirect-outside-private-origin"
        self.assertEqual(self.observed()["apps"][self.app], {
            "state": "unavailable", "url": None, "reason": "redirect-outside-private-origin"})

    def test_service_must_be_hosted_by_tagged_device(self):
        self.fixture.data["Self"]["Tags"] = []
        self.assertEqual(self.observed()["apps"], {})
        self.probe.assert_not_called()

    def test_control_plane_requires_https_service_endpoint(self):
        self.services[self.svc]["Ports"] = [{"Proto": 17, "Ports": {"First": 443, "Last": 443}}]
        self.assertEqual(self.observed()["apps"], {})
        self.probe.assert_not_called()

    def test_running_app_port_uses_selected_controller_and_exact_compose_project(self):
        app_format = {
            "running": True,
            "labels": {"runtipi.managed": "true", "runtipi.appurn": self.app,
                       "com.docker.compose.project": "photos_store",
                       "com.docker.compose.project.working_dir": "/data/apps/store/photos"},
            "ports": {"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(self.port)}],
                      "8081/udp": [{"HostIp": "127.0.0.1", "HostPort": "8083"}],
                      "8082/tcp": [{"HostIp": "192.0.2.2", "HostPort": "8084"}]},
        }
        core_format = {"running": True, "image": "ghcr.io/twentylines/orbis@sha256:" + "a" * 64,
                       "mounts": [{"Type": "bind", "Source": str(ROOT / "apps"), "Destination": "/data/apps"}]}

        def inspect(app):
            return patch.object(TAILSCALE, "docker_read", side_effect=[
                b'"unix:///var/run/docker.sock"', json.dumps(core_format).encode(), b"b" * 64, json.dumps(app).encode()])

        with inspect(app_format):
            self.assertEqual(TAILSCALE.app_ports(ROOT, "default"), {self.port: [self.app]})
        app_format["labels"]["traefik.http.routers.photos_store-local.middlewares"] = "strip-prefix, runtipi@docker"
        with inspect(app_format):
            self.assertEqual(TAILSCALE.app_ports(ROOT, "default"), {})
        del app_format["labels"]["traefik.http.routers.photos_store-local.middlewares"]
        app_format["labels"]["com.docker.compose.project.working_dir"] = "/opt/other/apps/store/photos"
        with inspect(app_format):
            self.assertEqual(TAILSCALE.app_ports(ROOT, "default"), {})

    def test_each_configured_app_has_a_probe_even_beyond_previous_threshold(self):
        cases = 140
        for index in range(cases - 1):
            suffix = f"photos-{index}"
            svc = "svc:" + suffix
            host = suffix + ".fixture.ts.net"
            port = 9000 + index
            self.fixture.config["Services"][svc] = {
                "TCP": {"443": {"HTTPS": True}},
                "Web": {host + ":443": {"Handlers": {"/": {"Proxy": f"http://127.0.0.1:{port}"}}}},
            }
            self.advertised.append(svc)
            self.services[svc] = {**self.services[self.svc], "Name": svc, "Addrs": [f"100.101.100.{index + 1}"]}
            self.fixture.data["Self"]["CapMap"]["service-host"][0][svc] = self.services[svc]["Addrs"]
            self.owners[port] = [suffix + ":store"]
        apps = self.observed()["apps"]
        self.assertEqual(len(apps), cases)
        self.assertTrue(all(value["state"] == "ready" for value in apps.values()))
        self.assertEqual(self.probe.call_count, cases)

    def test_repeated_requests_share_pending_check_and_report_progress(self):
        probes = TAILSCALE.TailscaleAppProbes(reply_wait=0.025)
        finished, started = threading.Event(), threading.Event()
        self.addCleanup(probes.close)
        self.addCleanup(finished.set)
        def blocked_probe(*_args):
            started.set()
            return finished.wait(2)
        check = Mock(side_effect=blocked_probe)
        candidates = {self.app: {(self.alias, self.vip, self.port)}}
        checking = {"state": "unavailable", "url": None, "reason": "checking"}
        self.assertEqual(probes.verify(candidates, check)[self.app], checking)
        self.assertTrue(started.wait(1))
        self.assertEqual(probes.verify(candidates, check)[self.app], checking)
        finished.set()
        self.assertEqual(probes.verify(candidates, check)[self.app]["state"], "ready")
        check.assert_called_once_with(self.alias, self.vip)


class ProtectedAppRouteTests(unittest.TestCase):
    def setUp(self):
        self.urn = "photos:store"
        self.alias = "photos.fixture.ts.net"
        self.vip = "100.100.101.100"
        self.proxy_port = 18445
        self.core_ip = "172.18.0.2"
        self.proxy_ip = "172.18.0.3"
        self.app_ip = "172.18.0.4"
        self.network_id = "f" * 64
        self.proxy_id = "a" * 64
        self.server = f"http://{self.app_ip}:8080"
        self.service = "photos-store@docker"
        self.router = TAILSCALE.router_name(self.urn)
        self.entries = [
            {"name": "orbis-tailnet", "address": ":8445", "http": {"sanitizePath": True}, "forwardedHeaders": {}},
            {"name": "traefik", "address": ":8080"},
            {"name": "web", "address": ":80", "asDefault": True},
            {"name": "websecure", "address": ":443", "asDefault": True},
        ]
        self.raw = {
            "routers": {
                self.router: {"rule": f"Host(`{self.alias}`)", "status": "enabled", "service": self.service,
                              "entryPoints": ["orbis-tailnet"], "using": ["orbis-tailnet"],
                              "middlewares": [TAILSCALE.TAILNET_SCHEME, TAILSCALE.TAILNET_AUTH]},
                "photos-store-local@docker": {
                    "rule": "Host(`photos.orbis.lan`)", "service": "photos-store", "entryPoints": ["websecure"],
                    "status": "enabled", "middlewares": ["runtipi"], "using": ["websecure"],
                },
                "dashboard@docker": {"rule": "PathPrefix(`/`)", "service": "dashboard",
                                     "status": "enabled", "entryPoints": ["web"], "using": ["web"]},
            },
            "services": {self.service: {"status": "enabled", "loadBalancer": {"servers": [{"url": self.server}],
                         "passHostHeader": True}}},
            "middlewares": {
                TAILSCALE.TAILNET_SCHEME: {"status": "enabled",
                    "headers": {"customRequestHeaders": {"X-Forwarded-Proto": "https", "Forwarded": ""}}},
                TAILSCALE.TAILNET_AUTH: {"status": "enabled", "forwardAuth": {
                    "address": f"http://{self.core_ip}:3000/api/auth/traefik", "trustForwardHeader": True,
                    "authRequestHeaders": ["Cookie", "X-Forwarded-Proto"], "maxResponseBodySize": 8192, "maxBodySize": -1}},
            },
        }
        self.aliases = {self.alias: (self.vip, self.proxy_port)}
        self.web = {self.service: [(self.urn, self.server)]}

    def bindings(self):
        return TAILSCALE.tailnet_traefik_bindings(self.raw, self.web, self.core_ip, self.aliases)

    def member(self, ip):
        return {"networks": {TAILSCALE.MAIN_BRIDGE: {"NetworkID": self.network_id, "IPAddress": ip}}}

    def test_exact_live_file_router_and_app_service_qualify(self):
        self.assertTrue(TAILSCALE.stock_entrypoint_isolation(self.entries))
        self.assertEqual(self.bindings(), {self.urn: self.alias})
        self.raw["routers"][self.router]["rule"] = "Host(`different.fixture.ts.net`)"
        self.assertEqual(self.bindings(), {})

    def test_do_not_confuse_protected_router_with_public_or_fronting_route(self):
        router = self.raw["routers"][self.router]
        for field, value in (("using", ["web", "orbis-tailnet"]), ("entryPoints", ["web"]),
                             ("middlewares", [TAILSCALE.TAILNET_AUTH]), ("tls", {}),
                             ("rule", "HostRegexp(`.*`)"), ("status", "disabled")):
            with self.subTest(field=field, value=value):
                original = router.get(field)
                router[field] = value
                self.assertEqual(self.bindings(), {})
                router[field] = original
        self.raw["routers"]["shadow@docker"] = {
            "entryPoints": ["websecure"], "rule": f"Host(`{self.alias.upper()}`)", "service": "other",
        }
        self.assertEqual(self.bindings(), {})

    def test_competing_tcp_default_or_child_router_blocks_proof(self):
        cases = [
            ("tcpRouters", {"shadow@file": {"entryPoints": ["orbis-tailnet"], "rule": "HostSNI(`*`)"}}),
            ("udpRouters", {"shadow@file": {"using": ["orbis-tailnet"]}}),
        ]
        for key, data in cases:
            with self.subTest(key=key):
                self.raw[key] = data
                self.assertEqual(self.bindings(), {})
                del self.raw[key]
        self.raw["routers"]["child@file"] = {"parentRefs": [self.router.removesuffix("@file")], "rule": "PathPrefix(`/`)"}
        self.assertEqual(self.bindings(), {})

    def test_router_cannot_use_mismatched_app_server_or_untrusted_auth_headers(self):
        service = self.raw["services"][self.service]["loadBalancer"]
        service["servers"] = [{"url": "http://172.18.0.7:8080"}]
        self.assertEqual(self.bindings(), {})
        service["servers"] = [{"url": self.server}]
        auth = self.raw["middlewares"][TAILSCALE.TAILNET_AUTH]["forwardAuth"]
        auth["authRequestHeaders"].append("X-Forwarded-Host")
        self.assertEqual(self.bindings(), {})
        auth["authRequestHeaders"].pop()
        auth["address"] = "http://unverified:3000/api/auth/traefik"
        self.assertEqual(self.bindings(), {})

    def test_host_proof_never_requests_the_app_or_its_https_challenge(self):
        published_proxy = (self.proxy_id, self.network_id, self.proxy_ip, self.proxy_port)
        labels = {"runtipi.appurn": self.urn, "traefik.enable": "true",
                  "traefik.docker.network": TAILSCALE.MAIN_BRIDGE,
                  "traefik.http.routers.photos-store-local.middlewares": "runtipi",
                  "traefik.http.services.photos-store.loadbalancer.server.port": "8080"}
        owned = [(self.urn, {**self.member(self.app_ip), "labels": labels})]
        runtime = Mock(side_effect=[self.entries, self.raw])
        with patch.object(TAILSCALE, "docker_read", return_value=b'"unix:///run/docker.sock"'), \
                patch.object(TAILSCALE, "local_proxy", return_value=published_proxy), \
                patch.object(TAILSCALE, "docker_nat_bridge", return_value=True), \
                patch.object(TAILSCALE, "owned_app_containers", return_value=(self.member(self.core_ip), owned)), \
                patch.object(TAILSCALE, "TailnetHTTPSConnection") as connection:
            got = TAILSCALE.protected_app_bindings(ROOT, "default", self.aliases, daemon=lambda: True, runtime=runtime)
            self.assertEqual(got, {self.urn: self.alias})
            self.assertEqual([call.args for call in runtime.call_args_list],
                             [(self.proxy_ip, "/api/entrypoints"), (self.proxy_ip, "/api/rawdata")])
            runtime.reset_mock()
            other_loopback = {self.alias: (self.vip, self.proxy_port + 1)}
            self.assertEqual(TAILSCALE.protected_app_bindings(ROOT, "default", other_loopback,
                                                              daemon=lambda: True, runtime=runtime), {})
            runtime.assert_not_called()
            connection.assert_not_called()

    def test_raw_route_endpoint_and_readiness_are_separate_contracts(self):
        protected = Mock(return_value={self.urn: self.alias})
        https = Mock(return_value="orbis")
        probes = TAILSCALE.TailscaleAppProbes()
        self.addCleanup(probes.close)
        dashboard = "https://" + HOST + ":8443"
        with patch.object(TAILSCALE, "native_service_routes", return_value=(dashboard, self.aliases)):
            proof = TAILSCALE.tailscale_auth_routes(ROOT, "default", protected=protected)
            self.assertEqual(proof, {"version": 1, "apps": {self.urn: "https://" + self.alias + "/"}})
            https.assert_not_called()
            ready = TAILSCALE.tailscale_routes(ROOT, "default", probes=probes, inventory=lambda *_: {},
                                               protected=protected, https=https, paths=lambda *_: {self.urn: "/ui?theme=auto"})
            self.assertEqual(ready, {"version": 1, "apps": {self.urn: {
                "state": "ready", "reason": None, "url": "https://" + self.alias, "authentication": "orbis"}}})
            https.assert_called_once_with(self.alias, self.vip, dashboard, "/ui?theme=auto")

    def test_protected_tls_probe_requires_core_login_challenge_for_the_same_alias(self):
        login = "https://" + HOST + ":8443"
        location = login + "/login?redirect_url=https%3A%2F%2Fphotos.fixture.ts.net%2F&app=photos"
        response = Mock(status=302, getheader=lambda field: {
            "Location": location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
        }.get(field))
        connection = Mock()
        connection.getresponse.return_value = TailscaleDashboardOriginTests.response(response)
        with patch.object(TAILSCALE, "TailnetHTTPSConnection", return_value=connection):
            self.assertEqual(TAILSCALE.app_https(self.alias, self.vip, login), "orbis")
            self.assertEqual(TAILSCALE.app_https(self.alias, self.vip, "https://another.fixture.ts.net"),
                             "redirect-outside-private-origin")
            location = location.replace("photos.fixture", "another-app.fixture")
            self.assertEqual(TAILSCALE.app_https(self.alias, self.vip, login), "redirect-outside-private-origin")
            response.status = 200
            self.assertEqual(TAILSCALE.app_https(self.alias, self.vip, login, "/ui?theme=auto"), "application")
            self.assertEqual(connection.request.call_args.args, ("HEAD", "/ui?theme=auto"))
            for status in (401, 403, 404, 500):
                response.status = status
                self.assertFalse(TAILSCALE.app_https(self.alias, self.vip, login))

    def test_private_web_probe_accepts_app_login_and_retries_only_unsupported_head(self):
        login = "https://" + HOST + ":8443"
        path = "/ui?theme=auto"
        for unsupported in (405, 501):
            with self.subTest(unsupported=unsupported):
                head, get = Mock(), Mock()
                head.getresponse.return_value = TailscaleDashboardOriginTests.response(Mock(status=unsupported))
                get.getresponse.return_value = TailscaleDashboardOriginTests.response(Mock(
                    status=401, getheader=lambda name: 'Basic realm="App"' if name == "WWW-Authenticate" else None))
                with patch.object(TAILSCALE, "TailnetHTTPSConnection", side_effect=[head, get]) as connect:
                    self.assertEqual(TAILSCALE.app_https(self.alias, self.vip, login, path), "application")
                self.assertEqual(connect.call_count, 2)
                head.request.assert_called_once_with("HEAD", path, headers={"Connection": "close"})
                get.request.assert_called_once_with("GET", path, headers={"Connection": "close"})
                head.close.assert_called_once_with()
                get.close.assert_called_once_with()

    def test_private_web_probe_checks_local_redirects_without_contacting_other_origins(self):
        login = "https://" + HOST + ":8443"
        for location, status, expected in (
                (None, 200, "application"),
                ("http://10.23.4.56:8080/login", 302, "redirect-outside-private-origin"),
                ("//app.example.com/auth", 307, "redirect-outside-private-origin"),
                (f"http://{self.alias}/auth", 308, "redirect-outside-private-origin"),
                ("/ui/", 302, False)):
            with self.subTest(location=location, status=status):
                first, second = Mock(), Mock()
                first.getresponse.return_value = TailscaleDashboardOriginTests.response(Mock(
                    status=302, getheader=lambda field: "login?theme=auto" if field == "Location" else None))
                second.getresponse.return_value = TailscaleDashboardOriginTests.response(Mock(
                    status=status, getheader=lambda field: location if field == "Location" else None))
                with patch.object(TAILSCALE, "TailnetHTTPSConnection", side_effect=[first, second]) as connect:
                    self.assertEqual(TAILSCALE.app_https(self.alias, self.vip, login, "/ui/"), expected)
                    self.assertEqual(connect.call_args_list, [call(self.alias, 443, self.vip)] * 2)
                first.request.assert_called_once_with("HEAD", "/ui/", headers={"Connection": "close"})
                second.request.assert_called_once_with("HEAD", "/ui/login?theme=auto", headers={"Connection": "close"})

    def test_proxy_listener_and_default_routes_cannot_be_public(self):
        for change in ({"asDefault": True}, {"reusePort": True}, {"forwardedHeaders": {"insecure": True}},
                       {"http": {"middlewares": ["skip-auth"]}}, {"address": ":80"}):
            with self.subTest(change=change):
                self.assertFalse(TAILSCALE.stock_entrypoint_isolation([{**self.entries[0], **change}, *self.entries[1:]]))
        self.assertFalse(TAILSCALE.stock_entrypoint_isolation(self.entries[:-1]))
        labels = {"com.docker.compose.project.working_dir": str(ROOT), "com.docker.compose.service": "runtipi-reverse-proxy"}
        proxy = {**self.member(self.proxy_ip), "id": self.proxy_id, "running": True, "image": "traefik:v3.6.12",
                 "labels": labels, "mounts": [{"Destination": "/etc/traefik", "Type": "bind",
                                             "Source": str(ROOT / "traefik"), "RW": False}],
                 "ports": {"8445/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(self.proxy_port)}]}}
        with patch.object(TAILSCALE, "docker_read", side_effect=lambda *_: json.dumps(proxy).encode()):
            self.assertEqual(TAILSCALE.local_proxy(ROOT, "default"),
                             (self.proxy_id, self.network_id, self.proxy_ip, self.proxy_port))
            proxy["ports"]["8445/tcp"][0]["HostIp"] = "0.0.0.0"
            self.assertIsNone(TAILSCALE.local_proxy(ROOT, "default"))

    def test_docker_privacy_refuses_routed_or_old_bridges(self):
        bridge = {"Id": self.network_id, "Name": TAILSCALE.MAIN_BRIDGE,
                  "Internal": False, "Ingress": False, "Scope": "local", "Driver": "bridge", "Options": {}}
        version = b'"28.0.0"'
        for opts, allowed in (({}, True), ({"com.docker.network.bridge.gateway_mode_ipv6": "routed"}, False),
                              ({"com.docker.network.bridge.trusted_host_interfaces": "eth0"}, False)):
            bridge["Options"] = opts
            with patch.object(TAILSCALE, "docker_read", side_effect=[version, json.dumps(bridge).encode()]):
                self.assertEqual(TAILSCALE.docker_nat_bridge(ROOT, "default", self.network_id), allowed)
        with patch.object(TAILSCALE, "docker_read", return_value=b'"27.9.0"'):
            self.assertFalse(TAILSCALE.docker_nat_bridge(ROOT, "default", self.network_id))
        bridge["Options"] = {}
        with patch.object(TAILSCALE, "docker_read", side_effect=[b'"27.9.0"', json.dumps(bridge).encode()]):
            self.assertTrue(TAILSCALE.docker_nat_bridge(ROOT, "default", self.network_id, published_loopback=False))

    def writer_input(self):
        label = "orbis-app-" + TAILSCALE.urn_digest(self.urn)
        alias = label + ".fixture.ts.net"
        aliases = {alias: (self.vip, self.proxy_port), self.alias: ("100.100.100.55", self.proxy_port)}
        desired = TAILSCALE.desired_tailnet_file(self.web, self.core_ip, aliases, self.proxy_port)
        raw = copy.deepcopy(self.raw)
        raw["routers"].pop(self.router)
        raw["middlewares"] = {}
        return alias, aliases, desired, raw

    def installed_writes(self, root):
        route_dir = root / "traefik" / "dynamic"
        route_dir.mkdir(parents=True)
        unrelated = route_dir / "existing.yml"
        unrelated.write_bytes(b"existing unrelated configuration\n")
        return route_dir / TAILSCALE.MANAGED_TAILNET_FILE, unrelated

    def test_writer_uses_only_deterministic_preapproved_native_alias_for_owned_target(self):
        alias, aliases, desired, _ = self.writer_input()
        self.assertTrue(TAILSCALE.generated_tailnet_shape(desired))
        router = desired["http"]["routers"][self.router.removesuffix("@file")]
        self.assertEqual(router["rule"], f"Host(`{alias}`)")
        self.assertEqual(router["entryPoints"], ["orbis-tailnet"])
        self.assertEqual(router["service"], self.service)
        aliases[alias] = (self.vip, self.proxy_port + 1)
        self.assertEqual(TAILSCALE.desired_tailnet_file(self.web, self.core_ip, aliases, self.proxy_port),
                         {"http": {"routers": {}, "middlewares": {}}})

    def test_atomic_writer_preserves_other_files_and_is_a_stable_noop(self):
        _alias, _aliases, desired, runtime = self.writer_input()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            managed, unrelated = self.installed_writes(root)
            before = unrelated.read_bytes()
            self.assertEqual(TAILSCALE.reconcile_tailnet_file(root, desired, runtime, stable=lambda: True),
                             {"state": "updated", "count": 1})
            receipt = managed.read_bytes()
            identity = managed.stat()
            self.assertEqual(identity.st_mode & 0o777, 0o600)
            self.assertEqual(TAILSCALE.reconcile_tailnet_file(root, desired, runtime, stable=lambda: True),
                             {"state": "current", "count": 1})
            self.assertEqual(managed.stat().st_ino, identity.st_ino)
            self.assertEqual(managed.stat().st_mtime_ns, identity.st_mtime_ns)
            self.assertEqual(managed.read_bytes(), receipt)
            self.assertEqual(unrelated.read_bytes(), before)
            self.assertEqual(set(item.name for item in managed.parent.iterdir()), {managed.name, unrelated.name})

    def test_writer_refuses_custom_existing_conflicting_proxy_or_moved_authority(self):
        alias, _aliases, desired, runtime = self.writer_input()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            managed, unrelated = self.installed_writes(root)
            managed.write_bytes(b"# externally managed configuration\n")
            managed.chmod(0o600)
            with self.assertRaises(ValueError):
                TAILSCALE.reconcile_tailnet_file(root, desired, runtime, stable=lambda: True)
            self.assertEqual(managed.read_bytes(), b"# externally managed configuration\n")
            managed.unlink()
            managed.symlink_to(unrelated)
            with self.assertRaises(OSError):
                TAILSCALE.reconcile_tailnet_file(root, desired, runtime, stable=lambda: True)
            managed.unlink()
            runtime["routers"]["conflict@file"] = {"entryPoints": ["web"], "rule": f"Host(`{alias}`)", "service": "other"}
            with self.assertRaises(ValueError):
                TAILSCALE.reconcile_tailnet_file(root, desired, runtime, stable=lambda: True)
            del runtime["routers"]["conflict@file"]
            with self.assertRaises(ValueError):
                TAILSCALE.reconcile_tailnet_file(root, desired, runtime, stable=lambda: False)
            self.assertFalse(managed.exists())

    def test_upgrade_refresh_updates_prior_app_backends_and_ignores_new_routes(self):
        _alias, _aliases, _desired, runtime = self.writer_input()
        identity = (HOST, "nfixture123", True)
        first_service = TAILSCALE.router_name(self.urn)
        first_app = {first_service: [(self.urn, "http://172.18.0.10:3001")]}
        previous = TAILSCALE.desired_tailnet_file(first_app, self.core_ip, {}, self.proxy_port, identity=identity)
        moved_app = {first_service: [(self.urn, "http://172.18.0.11:3001")]}
        expected = TAILSCALE.desired_tailnet_file(moved_app, "172.18.0.9", {}, self.proxy_port, identity=identity)
        other_urn = "home-assistant"
        desired = TAILSCALE.desired_tailnet_file({
            **moved_app,
            TAILSCALE.router_name(other_urn): [(other_urn, "http://172.18.0.12:8123")],
        }, "172.18.0.9", {}, self.proxy_port, identity=identity)
        self.assertEqual(len(desired["http"]["routers"]), 2)
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            managed, _unrelated = self.installed_writes(root)
            options = {"stable": lambda: True, "existing_only": True}
            self.assertEqual(TAILSCALE.reconcile_tailnet_file(root, desired, runtime, **options),
                             {"state": "unchanged", "count": 0})
            self.assertFalse(managed.exists())
            TAILSCALE.reconcile_tailnet_file(root, previous, runtime, stable=lambda: True)
            self.assertEqual(TAILSCALE.reconcile_tailnet_file(root, desired, runtime, **options),
                             {"state": "updated", "count": 1})
            receipt = TAILSCALE.route_file_bytes(expected)
            self.assertEqual(managed.read_bytes(), receipt)
            desired["http"]["routers"][first_service.removesuffix("@file")]["rule"] = "Host(`different.fixture.ts.net`)"
            with self.assertRaisesRegex(ValueError, "identities changed"):
                TAILSCALE.reconcile_tailnet_file(root, desired, runtime, **options)
            self.assertEqual(managed.read_bytes(), receipt)

    def test_writer_reconciles_only_recognized_older_route_and_filters_unauthorized_middleware_users(self):
        _alias, _aliases, desired, runtime = self.writer_input()
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            managed, _ = self.installed_writes(root)
            TAILSCALE.reconcile_tailnet_file(root, desired, runtime, stable=lambda: True)
            cached = managed.read_bytes()
            runtime["routers"][self.router] = {**desired["http"]["routers"][self.router.removesuffix("@file")],
                                               "status": "enabled", "using": ["orbis-tailnet"]}
            runtime["middlewares"] = {name + "@file": {**config, "status": "enabled", "usedBy": [self.router]}
                                      for name, config in desired["http"]["middlewares"].items()}
            runtime["middlewares"][TAILSCALE.TAILNET_AUTH]["usedBy"].append("outside@docker")
            empty = {"http": {"routers": {}, "middlewares": {}}}
            with self.assertRaises(ValueError):
                TAILSCALE.reconcile_tailnet_file(root, empty, runtime, stable=lambda: True)
            self.assertEqual(managed.read_bytes(), cached)
            runtime["middlewares"][TAILSCALE.TAILNET_AUTH]["usedBy"].remove("outside@docker")
            self.assertEqual(TAILSCALE.reconcile_tailnet_file(root, empty, runtime, stable=lambda: True),
                             {"state": "updated", "count": 0})

    def test_guided_setup_mutates_only_after_private_route_consent(self):
        ready = TAILSCALE.result("connected", dashboard="ready", dashboard_url="https://" + HOST)
        with patch.object(TAILSCALE, "tailscale_status", return_value=ready), \
                patch.object(TAILSCALE, "reconcile_protected_tailnet", return_value={"state": "current", "count": 1}) as write:
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default"), ready)
            write.assert_not_called()
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default", requested=True)["protectedApps"],
                             {"state": "current", "count": 1})
            write.assert_called_once_with(ROOT, "default", enroll=True)


    def test_native_service_name_is_stable_for_one_node_and_distinct_across_hosts(self):
        one = (HOST, "n1", True)
        renamed = ("another.fixture.ts.net", "n1", False)
        two = (HOST, "n2", True)
        alias = TAILSCALE.native_app_alias(one, self.urn)
        self.assertEqual(alias, TAILSCALE.native_app_alias(renamed, self.urn))
        self.assertNotEqual(alias, TAILSCALE.native_app_alias(two, self.urn))
        self.assertNotEqual(alias, TAILSCALE.native_app_alias(one, "notes:store"))
        self.assertRegex(alias, r"^orbis-app-[a-f0-9]{24}\.fixture\.ts\.net$")

    def test_installed_catalog_selects_unpublished_web_container_without_auth_labels(self):
        manifest = """x-runtipi:
  schema_version: 2
services:
  photos-web:
    image: photos
    x-runtipi:
      is_main: true
      internal_port: '8080'
  database:
    image: postgres
"""
        web = {**self.member(self.app_ip), "labels": {"com.docker.compose.service": "photos-web"}}
        database = {**self.member("172.18.0.5"), "labels": {"com.docker.compose.service": "database"},
                    "ports": {"5432/tcp": [{"HostIp": "127.0.0.1", "HostPort": "5432"}]}}
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            installed = root / "apps" / "store" / "photos"
            installed.mkdir(parents=True)
            config = installed / "config.json"
            compose = installed / "docker-compose.yml"
            config.write_text('{"available":true,"port":8081,"url_suffix":"/library?view=grid#recent"}')
            compose.write_text(manifest)
            core = {**self.member(self.core_ip), "app_root": str(root / "apps")}
            owned = [(self.urn, web), (self.urn, database)]

            def resolve():
                return TAILSCALE.managed_web_services(root, core, owned, self.network_id)

            self.assertEqual(resolve(), {self.router: [(self.urn, self.server)]})
            with patch.object(TAILSCALE, "owned_core_container", return_value=(core, core["app_root"])), \
                    patch.object(TAILSCALE, "local_docker", return_value=True):
                self.assertEqual(TAILSCALE.app_probe_paths(root, "default", [self.urn]), {self.urn: "/library?view=grid"})
                config.write_text('{"available":true,"url_suffix":"//unrelated.example/path"}')
                self.assertEqual(TAILSCALE.app_probe_paths(root, "default", [self.urn]), {})
            config.write_text('{"available":true,"no_gui":true}')
            self.assertEqual(resolve(), {})
            config.write_text('{"available":true,"https":"true"}')
            self.assertEqual(resolve(), {})
            config.write_text('{"available":true,"https":true}')
            self.assertEqual(resolve(), {self.router: [(self.urn, self.server.replace("http:", "https:"))]})
            config.write_text('{"available":true}')
            owned.append((self.urn, web))
            self.assertEqual(resolve(), {})
            owned.pop()
            compose.write_text(manifest.replace("schema_version: 2", "schema_version: 2\n  overrides: {}"))
            self.assertEqual(resolve(), {})
            compose.write_text("x-orbis-umbrel:\n  requires_auth: true\n" + manifest)
            web["labels"]["com.docker.compose.service"] = f"umbrel_{TAILSCALE.urn_digest(self.urn)[:20]}_photos-web"
            self.assertEqual(resolve(), {self.router: [(self.urn, self.server)]})
            web["labels"]["com.docker.compose.service"] = "photos-web"
            compose.unlink()
            legacy_manifest = installed / "docker-compose.json"
            legacy_manifest.write_text('{"services":[{"name":"photos-web","isMain":true,"internalPort":8080}]}')
            self.assertEqual(resolve(), {self.router: [(self.urn, self.server)]})
            legacy_manifest.unlink()
            config.write_text('{"available":true,"port":8081}')
            web["ports"] = {"8080/tcp": [{"HostIp": "127.0.0.1", "HostPort": "8081"}]}
            self.assertEqual(resolve(), {self.router: [(self.urn, self.server)]})
            web["ports"]["8080/tcp"][0]["HostPort"] = "8082"
            self.assertEqual(resolve(), {})
            config.unlink()
            outside = root / "outside.json"
            outside.write_text('{"available":true}')
            config.symlink_to(outside)
            self.assertEqual(resolve(), {})

    def test_new_gateway_runtime_binds_only_native_node_and_exact_single_file_upstream(self):
        identity = (HOST, "n1", True)
        new_host = TAILSCALE.native_app_alias(identity, self.urn)
        web = {self.router: [(self.urn, self.server)]}
        desired = TAILSCALE.desired_tailnet_file(web, self.core_ip, {}, self.proxy_port, identity=identity)
        self.assertTrue(TAILSCALE.generated_tailnet_shape(desired))
        generated = desired["http"]["routers"][self.router.removesuffix("@file")]
        self.raw["routers"][self.router] = {**generated, "using": ["orbis-tailnet"], "status": "enabled"}
        upstream = desired["http"]["services"][self.router.removesuffix("@file")]
        self.raw["services"][self.router] = {**copy.deepcopy(upstream), "status": "enabled", "usedBy": [self.router]}
        approved = {new_host: (self.vip, self.proxy_port)}
        self.assertEqual(TAILSCALE.tailnet_traefik_bindings(self.raw, web, self.core_ip, {}, identity=identity), {})
        self.assertEqual(TAILSCALE.tailnet_traefik_bindings(self.raw, web, self.core_ip, approved, identity=identity), {self.urn: new_host})
        self.assertEqual(TAILSCALE.tailnet_traefik_bindings(self.raw, web, self.core_ip, approved, identity=(HOST, "n2", True)), {})
        self.assertFalse(TAILSCALE.review_route_replacement(self.raw, None, desired))
        self.assertTrue(TAILSCALE.review_route_replacement(self.raw, desired, desired))
        self.raw["services"][self.router]["loadBalancer"]["healthcheck"] = {"path": "/"}
        self.assertEqual(TAILSCALE.tailnet_traefik_bindings(self.raw, web, self.core_ip, approved, identity=identity), {})

    def test_https_gateway_retains_exact_encrypted_upstream_and_rejects_transport_override(self):
        identity = (HOST, "n1", True)
        backend = self.server.replace("http:", "https:")
        web = {self.router: [(self.urn, backend)]}
        desired = TAILSCALE.desired_tailnet_file(web, self.core_ip, {}, self.proxy_port, identity=identity)
        name = self.router.removesuffix("@file")
        self.assertTrue(TAILSCALE.generated_tailnet_shape(desired))
        service = desired["http"]["services"][name]
        self.assertEqual(service["loadBalancer"]["servers"], [{"url": backend}])
        live = {**service, "status": "enabled", "usedBy": [self.router]}
        self.assertTrue(TAILSCALE.managed_web_backend(live, backend))
        self.assertFalse(TAILSCALE.managed_web_backend(live, self.server))
        service["loadBalancer"]["serversTransport"] = "insecure@file"
        self.assertFalse(TAILSCALE.generated_tailnet_shape(desired))
        self.assertFalse(TAILSCALE.managed_web_backend(live, backend))

    def test_ipv6_only_web_backend_remains_an_exact_bracketed_https_upstream(self):
        identity = (HOST, "n1", True)
        network = {"NetworkID": self.network_id, "GlobalIPv6Address": "fd45:8620:99c8:0:0:0:0:45"}
        app = {"networks": {TAILSCALE.MAIN_BRIDGE: network}}
        with patch.object(TAILSCALE, "installed_web_target", return_value=(app, 8096, "https")):
            web = TAILSCALE.managed_web_services(ROOT, {}, [(self.urn, app)], self.network_id)
        backend = "https://[fd45:8620:99c8::45]:8096"
        self.assertEqual(web, {self.router: [(self.urn, backend)]})
        desired = TAILSCALE.desired_tailnet_file(web, self.core_ip, {}, self.proxy_port, identity=identity)
        self.assertTrue(TAILSCALE.generated_tailnet_shape(desired))
        service = desired["http"]["services"][self.router.removesuffix("@file")]
        self.assertTrue(TAILSCALE.managed_web_backend({**service, "status": "enabled"}, backend))
        for address in ("fe80::45", "fd7a:115c:a1e0::45", "::ffff:c0a8:1", "::1"):
            service["loadBalancer"]["servers"][0]["url"] = f"https://[{address}]:8096"
            self.assertFalse(TAILSCALE.generated_tailnet_shape(desired))

    def test_guided_reconcile_prepares_gateway_and_reports_provider_approval(self):
        fixture = Fixture(private_serve())
        fixture.data["Self"]["Tags"] = []
        identity = (HOST, "nfixture123", False)
        host = TAILSCALE.native_app_alias(identity, self.urn)
        service = "svc:" + host.partition(".")[0]
        proxy = (self.proxy_id, self.network_id, self.proxy_ip, self.proxy_port)
        runtime = {"routers": {"plain@docker": {"rule": "Host(`custom.local`)", "using": ["websecure"]}}}
        gateway = (proxy, self.core_ip, {self.router: [(self.urn, self.server)]}, runtime)
        with tempfile.TemporaryDirectory() as folder, patch.object(TAILSCALE, "protected_gateway", return_value=gateway):
            root = Path(folder)
            managed, unrelated = self.installed_writes(root)
            outcome = TAILSCALE.reconcile_protected_tailnet(root, "default", request=fixture.request)
            self.assertEqual(outcome, {"state": "updated", "count": 1, "approvedCount": 0, "nativeNodeTagged": False,
                                      "loopbackPort": self.proxy_port, "pendingServices": [{"app": self.urn, "service": service,
                                                                                           "action": "define-and-register"}]})
            self.assertTrue(managed.is_file())
            self.assertEqual(unrelated.read_bytes(), b"existing unrelated configuration\n")
            self.assertTrue(all(payload is None for _, payload, _ in fixture.calls))
            fixture.config["Services"] = {service: {"TCP": {"443": {"HTTPS": True}},
                "Web": {host + ":443": {"Handlers": {"/": {"Proxy": f"http://127.0.0.1:{self.proxy_port}"}}}}}}
            revised = TAILSCALE.reconcile_protected_tailnet(root, "default", request=fixture.request)
            self.assertEqual(revised["state"], "current")
            self.assertEqual(revised["pendingServices"][0]["action"], "approve-host")
            guidance = TAILSCALE.tailscale_setup_guidance({"dashboardUrl": "https://" + HOST, "protectedApps": outcome})
            self.assertIn("Assign this Tailscale device a service-hosting tag", guidance)
            self.assertIn(f"--service={service} --https=443 http://127.0.0.1:{self.proxy_port}", guidance)
            fixture.config["AllowFunnel"] = {host + ":443": True}
            conflict = TAILSCALE.reconcile_protected_tailnet(root, "default", request=fixture.request)
            self.assertEqual(conflict["pendingServices"][0]["action"], "review-existing")
            self.assertTrue(fixture.config["AllowFunnel"][host + ":443"])

    def test_enrollment_stages_only_the_owned_mapping_before_a_service_is_defined(self):
        fixture, identity, gateway, host, service, plan = self.app_enrollment_fixture()
        original = copy.deepcopy(fixture.config)
        advertise = Mock()
        released = Mock()

        def request(path, **options):
            return ({"AdvertiseServices": []}, None) if path == "/prefs" else fixture.request(path, **options)

        with patch.object(TAILSCALE, "protected_gateway", return_value=gateway):
            TAILSCALE.stage_native_app_services(ROOT, "default", gateway, identity, original, fixture.etag, plan,
                                                request=request, runtime=Mock(), daemon=Mock(),
                                                advertise=advertise, released=released)
            expected = TAILSCALE.service_endpoint(host, gateway[0].port)
            self.assertEqual(fixture.config, {**original, "Services": {**original["Services"], service: expected}})
            self.assertEqual(len([1 for path, payload, _ in fixture.calls if path == "/serve-config" and payload]), 1)
            advertise.assert_not_called()
            released.assert_not_called()

            existing = [{**item, "action": "approve-host"} for item in plan]
            unchanged = copy.deepcopy(fixture.config)
            self.stage_app_services(fixture, identity, gateway, existing, advertise)
            self.assertEqual(fixture.config, unchanged)
            advertise.assert_not_called()

            action, = TAILSCALE.reported_service_actions(request, identity, existing, gateway[0].port)
            self.assertEqual(action["action"], "advertise-host")
            guidance = TAILSCALE.tailscale_setup_guidance({
                "dashboardUrl": "https://" + HOST,
                "protectedApps": {"state": "current", "nativeNodeTagged": True, "pendingServices": [action]},
            })
            self.assertIn("After defining this service in Tailscale Admin", guidance)
            self.assertIn(f"sudo tailscale serve advertise {service}, then approve this host", guidance)
            self.assertNotIn("serve drain", guidance)

            fixture.services[service] = {"Name": service, "Addrs": ["100.100.101.30"], "Ports": ["tcp:443"]}
            request = lambda path: ({"AdvertiseServices": [service]}, None) if path == "/prefs" else fixture.request(path)
            action, = TAILSCALE.reported_service_actions(request, identity, existing, gateway[0].port)
            self.assertEqual(action["action"], "approve-host")
            guidance = TAILSCALE.tailscale_setup_guidance({
                "dashboardUrl": "https://" + HOST,
                "protectedApps": {"state": "current", "nativeNodeTagged": True, "pendingServices": [action]},
            })
            self.assertIn("absent from both the pending and approved lists", guidance)
            self.assertIn(f"tailscale serve drain {service}, then sudo tailscale serve advertise {service}", guidance)
            self.assertEqual(fixture.config, unchanged)
            advertise.assert_not_called()

    def test_held_web_mapping_requires_review_for_an_incompatible_service_definition(self):
        fixture, identity, gateway, host, service, plan = self.app_enrollment_fixture()
        port = gateway[0].port
        fixture.config["Services"][service] = TAILSCALE.service_endpoint(host, port)
        original = copy.deepcopy(fixture.config)

        for ports in (["tcp:444"], ["tcp:443", "tcp:444"]):
            fixture.services[service] = {"Name": service, "Addrs": ["100.100.101.30"], "Ports": ports}
            for advertised in ([], [service]):
                with self.subTest(ports=ports, advertised=bool(advertised)):
                    def request(path):
                        return ({"AdvertiseServices": advertised}, None) if path == "/prefs" else fixture.request(path)

                    action, = TAILSCALE.reported_service_actions(request, identity, plan, port)
                    self.assertEqual(action["action"], "review-existing")
                    guidance = TAILSCALE.tailscale_setup_guidance({
                        "dashboardUrl": "https://" + HOST,
                        "protectedApps": {"state": "current", "nativeNodeTagged": True, "pendingServices": [action]},
                    })
                    self.assertIn("Review the existing service definition", guidance)
                    self.assertNotIn("approve this host", guidance)
                    self.assertNotIn("tailscale serve", guidance)
                    self.assertEqual(fixture.config, original)
                    self.assertTrue(all(payload is None for _, payload, _ in fixture.calls))

    def test_enrollment_releases_only_mappings_that_never_started_advertising(self):
        for cause, keep in ((TAILSCALE.NativeAdvertisementNotStarted(), False),
                            (subprocess.TimeoutExpired("tailscale", 2), True)):
            with self.subTest(cause=type(cause).__name__):
                fixture, identity, gateway, _host, service, plan = self.app_enrollment_fixture(preapproved=True)
                original = copy.deepcopy(fixture.config)
                released = Mock()

                def request(path, **options):
                    return ({"AdvertiseServices": ["svc:foreign"]}, None) if path == "/prefs" else fixture.request(path, **options)

                with patch.object(TAILSCALE, "protected_gateway", return_value=gateway):
                    TAILSCALE.stage_native_app_services(
                        ROOT, "default", gateway, identity, original, fixture.etag, plan,
                        request=request, runtime=Mock(), daemon=Mock(), advertise=Mock(side_effect=cause), released=released)
                if keep:
                    self.assertIn(service, fixture.config["Services"])
                    released.assert_not_called()
                else:
                    self.assertEqual(fixture.config, original)
                    released.assert_called_once_with({service})

    def test_enrollment_reconciles_lost_reply_and_leaves_concurrent_foreign_config_untouched(self):
        for committed in (True, False):
            with self.subTest(committed=committed):
                fixture, identity, gateway, _host, service, plan = self.app_enrollment_fixture(preapproved=True)
                advertise = Mock()
                original = copy.deepcopy(fixture.config)

                def request(path, *, payload=None, etag=None):
                    if payload is None:
                        return fixture.request(path)
                    if committed:
                        fixture.request(path, payload=payload, etag=etag)
                    else:
                        fixture.config["AllowFunnel"]["foreign.fixture.ts.net:8443"] = True
                        fixture.etag = "c" * 64
                    raise OSError("configured reply lost or rejected")

                with patch.object(TAILSCALE, "protected_gateway", return_value=gateway):
                    self.stage_app_services(fixture, identity, gateway, plan, advertise, request=request)
                if committed:
                    self.assertIn(service, fixture.config["Services"])
                    advertise.assert_called_once_with(service)
                else:
                    self.assertEqual(fixture.config["Services"], original["Services"])
                    self.assertTrue(fixture.config["AllowFunnel"]["foreign.fixture.ts.net:8443"])
                    advertise.assert_not_called()

    def test_enrollment_requires_tagged_native_identity_etag_and_exact_live_route(self):
        fixture, identity, gateway, _host, _service, plan = self.app_enrollment_fixture()
        advertise = Mock()
        with patch.object(TAILSCALE, "protected_gateway", return_value=gateway) as live:
            self.stage_app_services(fixture, (*identity[:2], False), gateway, plan, advertise)
            self.stage_app_services(fixture, identity, gateway, plan, advertise, etag=None)
            live.assert_not_called()
            live.return_value = (*gateway[:3], {"routers": {}})
            with patch.object(TAILSCALE.time, "monotonic", side_effect=[1, 7]):
                self.stage_app_services(fixture, identity, gateway, plan, advertise)
        self.assertFalse(any(payload is not None for _, payload, _ in fixture.calls))
        advertise.assert_not_called()

    def test_enrollment_refuses_to_join_a_visible_foreign_tailnet_service(self):
        fixture, identity, gateway, _host, service, plan = self.app_enrollment_fixture()
        fixture.services[service] = {"Name": service}
        advertise = Mock()
        with patch.object(TAILSCALE, "protected_gateway", return_value=gateway) as live:
            self.stage_app_services(fixture, identity, gateway, plan, advertise)
            live.assert_not_called()
        self.assertNotIn(service, fixture.config["Services"])
        advertise.assert_not_called()

        def request(path):
            return ({"AdvertiseServices": []}, None) if path == "/prefs" else fixture.request(path)

        action, = TAILSCALE.reported_service_actions(request, identity, plan, gateway[0].port)
        self.assertEqual(action["action"], "review-existing")

    def test_enrollment_registers_only_an_exact_preapproved_web_definition(self):
        for approved, port in ((True, 443), (False, 443), (True, 444)):
            with self.subTest(approved=approved, port=port):
                fixture, identity, gateway, host, service, plan = self.app_enrollment_fixture()
                vip = "100.100.101.30"
                fixture.services[service] = {"Name": service, "Addrs": [vip],
                                             "Ports": [{"Proto": 6, "Ports": {"First": port, "Last": port}}]}
                if approved:
                    fixture.data["Self"]["CapMap"] = {"service-host": [{service: [vip]}]}
                original = copy.deepcopy(fixture.config)
                advertise = Mock()
                with patch.object(TAILSCALE, "protected_gateway", return_value=gateway):
                    self.stage_app_services(fixture, identity, gateway, plan, advertise)
                if approved and port == 443:
                    original["Services"][service] = TAILSCALE.service_endpoint(host, gateway[0].port)
                    advertise.assert_called_once_with(service)
                else:
                    advertise.assert_not_called()
                self.assertEqual(fixture.config, original)

    def test_approval_withdrawal_during_web_staging_prevents_advertising(self):
        fixture, identity, gateway, _host, service, plan = self.app_enrollment_fixture()
        vip = "100.100.101.30"
        fixture.services[service] = {"Name": service, "Addrs": [vip],
                                     "Ports": [{"Proto": 6, "Ports": {"First": 443, "Last": 443}}]}
        fixture.data["Self"]["CapMap"] = {"service-host": [{service: [vip]}]}
        original = copy.deepcopy(fixture.config)
        advertise = Mock()
        released = Mock()

        def request(path, *, payload=None, etag=None):
            if path == "/prefs":
                return {"AdvertiseServices": ["svc:foreign"]}, None
            value = fixture.request(path, payload=payload, etag=etag)
            if path == "/serve-config" and payload is not None:
                fixture.data["Self"]["CapMap"] = {}
            return value

        with patch.object(TAILSCALE, "protected_gateway", return_value=gateway):
            TAILSCALE.stage_native_app_services(ROOT, "default", gateway, identity, original, fixture.etag, plan,
                                                request=request, runtime=Mock(), daemon=Mock(),
                                                advertise=advertise, released=released)
        advertise.assert_not_called()
        released.assert_called_once_with({service})
        self.assertEqual(fixture.config, original)

    def test_native_advertisement_uses_only_the_selected_daemon_and_service(self):
        with patch.object(TAILSCALE.shutil, "which", return_value="/usr/bin/tailscale"), \
                patch.object(TAILSCALE.subprocess, "run") as run:
            TAILSCALE.advertise_native_service("--all")
            run.assert_not_called()
            TAILSCALE.advertise_native_service("svc:orbis-app-fixture")
        self.assertEqual(run.call_args.args[0], ["/usr/bin/tailscale", "--socket", str(TAILSCALE.TAILSCALE_SOCKET),
                                                 "serve", "advertise", "svc:orbis-app-fixture"])
        self.assertIs(run.call_args.kwargs["stdout"], subprocess.DEVNULL)
        self.assertIs(run.call_args.kwargs["stderr"], subprocess.DEVNULL)

    def app_enrollment_fixture(self, *, preapproved=False):
        fixture = Fixture(private_serve())
        fixture.data["Self"]["Tags"] = ["tag:orbis"]
        fixture.config["AllowFunnel"] = {"foreign.fixture.ts.net:443": True}
        fixture.config["Services"] = {"svc:foreign": {"Tun": True}}
        identity = (HOST, "nfixture123", True)
        proxy = TAILSCALE.DedicatedProxy(self.proxy_id, self.network_id, "127.0.0.1", 701)
        web = {self.router: [(self.urn, self.server)]}
        host = TAILSCALE.native_app_alias(identity, self.urn)
        service = "svc:" + host.partition(".")[0]
        if preapproved:
            vip = "100.100.101.30"
            fixture.services[service] = {"Name": service, "Addrs": [vip], "Ports": ["tcp:443"]}
            fixture.data["Self"]["CapMap"] = {"service-host": [{service: [vip]}]}
        http = TAILSCALE.desired_tailnet_file(web, self.core_ip, {}, proxy.port, identity=identity)["http"]
        raw = {key: {name + "@file": {**entry, "status": "enabled"} for name, entry in value.items()}
               for key, value in http.items()}
        raw["routers"][self.router]["using"] = ["orbis-tailnet"]
        return fixture, identity, (proxy, self.core_ip, web, raw), host, service, [
            {"app": self.urn, "service": service, "action": "define-and-register"}]

    @staticmethod
    def stage_app_services(fixture, identity, gateway, plan, advertise, *, request=None, etag="a" * 64):
        TAILSCALE.stage_native_app_services(ROOT, "default", gateway, identity, copy.deepcopy(fixture.config), etag, plan,
                                            request=request or fixture.request, runtime=Mock(), daemon=Mock(),
                                            advertise=advertise)


class NativeTCPTests(unittest.TestCase):
    def setUp(self):
        self.fixture = Fixture(private_serve())
        self.urn = "broker:store"
        self.node = (HOST, "nfixture123", True)
        self.host = TAILSCALE.native_app_alias(self.node, self.urn)
        self.service = "svc:" + self.host.partition(".")[0]
        self.address = "100.100.101.100"
        self.network = "f" * 64
        self.public, self.local, self.container_port = 1883, 902, 1883
        self.fixture.data["Self"].update({"Tags": ["tag:apps"],
            "CapMap": {"service-host": [{self.service: [self.address]}]}})
        self.forward = {"TCP": {str(self.public): {"TCPForward": f"127.0.0.1:{self.local}"}}}
        self.fixture.config["Services"] = {self.service: self.forward}
        self.details = {"Name": self.service, "Addrs": [self.address],
                        "Ports": [{"Proto": 6, "Ports": {"First": self.public, "Last": self.public}}]}
        self.advertise = [self.service]
        self.owned_id = "e" * 64
        self.probes = TAILSCALE.TailscaleAppProbes()
        self.addCleanup(self.probes.close)

    def request(self, path):
        if path == "/prefs":
            return {"AdvertiseServices": self.advertise}, None
        if path == "/services":
            return {self.service: self.details}, None
        return self.fixture.request(path)

    def enroll(self, publishers, *, request=None, advertise=None):
        def advertise_selected(service):
            self.advertise.append(service)

        def selected_request(path, *, payload=None, etag=None):
            if path == "/prefs":
                return {"AdvertiseServices": list(self.advertise)}, None
            return self.fixture.request(path, payload=payload, etag=etag)

        return TAILSCALE.prepare_native_tcp_services(
            ROOT, "default", "https://" + HOST, request=request or selected_request,
            inventory=publishers if callable(publishers) else Mock(return_value=publishers),
            advertise=advertise or advertise_selected)

    def test_native_string_tcp_requires_exact_setup_and_bounded_live_ports(self):
        observation = lambda: TAILSCALE.native_tcp_setup_observation(self.request, "https://" + HOST)
        plan = lambda: TAILSCALE.native_tcp_service_plan(observation(), {(self.urn, self.public): self.owned_id})[0]
        self.fixture.config["Services"][self.service] = {
            "TCP": {str(self.public): {"TCPForward": f"127.0.0.1:{self.public}"}}}
        ready = {(self.host, self.public): (self.address, self.public)}
        for entry in ("tcp:1883", "tcp:1880-1885"):
            with self.subTest(entry=entry):
                self.details["Ports"] = [entry]
                self.assertEqual(self.native().get("aliases"), ready)
                action = "current" if entry == "tcp:1883" else "approve-host"
                self.assertEqual(plan()[self.service]["action"], action)
        for entry in ("tcp:1884", "tcp:1885-1880", "tcp:0-1883", "tcp:1883-65536", "tcp:*", "udp:1883"):
            with self.subTest(entry=entry):
                self.details["Ports"] = [entry]
                self.assertEqual(self.native(), {})
                self.assertEqual(plan()[self.service]["action"], "approve-host")
        self.details["Ports"] = ["tcp:1883"]
        self.fixture.data["Self"]["CapMap"] = {}
        self.assertEqual(self.native(), {})

    def test_durable_opt_in_enrolls_later_apps_and_honors_operator_withdrawal(self):
        self.fixture.config.update(Services={"svc:unrelated": {"Tun": True}},
                                   AllowFunnel={"unrelated.fixture.ts.net:443": True})
        self.advertise[:] = ["svc:unrelated"]
        publishers = {}
        saved = {}
        blocked = Mock(return_value=False)
        concurrent_change = False
        original = TAILSCALE.prepare_native_tcp_services

        def native(path, **changes):
            nonlocal concurrent_change
            if path == "/prefs":
                return {"AdvertiseServices": list(self.advertise)}, None
            if path == "/serve-config" and changes and concurrent_change:
                concurrent_change = False
                self.fixture.config["Services"]["svc:admin-review"] = {"Tun": True}
                self.fixture.etag = "c" * 64
                raise TAILSCALE.StaleServeConfig("configuration changed")
            return self.fixture.request(path, **changes)

        def store(path, record):
            saved[path] = copy.deepcopy(record)

        def read(directory):
            return copy.deepcopy(saved.get(directory / TAILSCALE.TAILNET_APP_POLICY))

        def prepare(*args, **kwargs):
            return original(*args, inventory=lambda *_: publishers, advertise=self.advertise.append, **kwargs)

        with (tempfile.TemporaryDirectory() as directory,
              patch.object(TAILSCALE, "prepare_native_tcp_services", side_effect=prepare),
              patch.object(TAILSCALE, "reconcile_protected_tailnet", return_value={"state": "unavailable"})):
            root = Path(directory).resolve()
            state = root / "host"

            def manager():
                return TAILSCALE.TailnetAppEnrollment(root, "default", state, request=native,
                                                      write=store, read=read, blocked=blocked)

            enrollment = manager()
            self.assertEqual(enrollment.reconcile(), {"appEnrollment": "disabled"})
            self.assertFalse(self.fixture.calls)
            self.assertFalse(saved)
            self.assertEqual(enrollment.reconcile(requested=True)["appEnrollment"], "enabled")
            self.assertEqual(read(state)["seen"], [])
            publishers[self.urn, self.local] = self.owned_id
            blocked.return_value = True
            calls = len(self.fixture.calls)
            self.assertEqual(enrollment.reconcile(), {"appEnrollment": "unavailable"})
            self.assertEqual(len(self.fixture.calls), calls)
            blocked.return_value = False
            enrollment = manager()
            concurrent_change = True
            enrollment.reconcile()
            self.assertEqual(read(state)["seen"], [])
            self.assertEqual(self.advertise, ["svc:unrelated"])
            first = enrollment.reconcile()
            self.assertEqual(first["pendingTcpServices"][0]["action"], "approve-host")
            self.assertEqual(read(state)["seen"], [self.service])
            self.assertEqual(self.advertise, ["svc:unrelated", self.service])
            self.assertEqual(self.fixture.config["Services"][self.service],
                             {"TCP": {str(self.local): {"TCPForward": f"127.0.0.1:{self.local}"}}})
            self.assertEqual(self.fixture.config["AllowFunnel"], {"unrelated.fixture.ts.net:443": True})
            del self.fixture.config["Services"][self.service]
            self.advertise.remove(self.service)
            self.assertEqual(manager().reconcile()["pendingTcpServices"][0]["action"], "review-existing")
            self.assertEqual(manager().reconcile(requested=True)["pendingTcpServices"][0]["action"], "review-existing")
            self.assertEqual(self.fixture.config["Services"],
                             {"svc:unrelated": {"Tun": True}, "svc:admin-review": {"Tun": True}})
            self.assertEqual(sum(payload is not None for _, payload, _ in self.fixture.calls), 1)
            self.fixture.data["Self"]["ID"] = "replacement-node"
            self.assertEqual(manager().reconcile(), {"appEnrollment": "review-tailnet"})
            self.assertEqual(read(state)["node"], self.node[1])

    def test_supervisor_retries_a_tcp_advertisement_that_never_started(self):
        self.fixture.config.pop("Services")
        self.advertise.clear()
        self.fixture.services.clear()
        saved = {}
        attempts = Mock(side_effect=[TAILSCALE.NativeAdvertisementNotStarted(), None])
        original = TAILSCALE.prepare_native_tcp_services

        def request(path, **options):
            if path == "/prefs":
                return {"AdvertiseServices": list(self.advertise)}, None
            return self.fixture.request(path, **options)

        def advertise(service):
            attempts(service)
            self.advertise.append(service)

        def prepare(*args, **kwargs):
            return original(*args, inventory=lambda *_: {(self.urn, self.local): self.owned_id},
                            advertise=advertise, **kwargs)

        with (tempfile.TemporaryDirectory() as folder,
              patch.object(TAILSCALE, "prepare_native_tcp_services", side_effect=prepare),
              patch.object(TAILSCALE, "reconcile_protected_tailnet", return_value={"state": "unavailable"})):
            root = Path(folder).resolve()

            def manager():
                return TAILSCALE.TailnetAppEnrollment(root, "default", root, request=request,
                                                      write=lambda path, value: saved.__setitem__(path, copy.deepcopy(value)),
                                                      read=lambda path: copy.deepcopy(saved.get(path / TAILSCALE.TAILNET_APP_POLICY)))

            first = manager().reconcile(requested=True)
            self.assertEqual(first["pendingTcpServices"][0]["action"], "define-and-register")
            self.assertNotIn("Services", self.fixture.config)
            self.assertEqual(saved[root / TAILSCALE.TAILNET_APP_POLICY]["seen"], [])
            manager().reconcile()
            self.assertEqual(self.advertise, [self.service])
            self.assertEqual(saved[root / TAILSCALE.TAILNET_APP_POLICY]["seen"], [self.service])
            self.advertise.clear()
            manager().reconcile()
            self.assertEqual(attempts.call_count, 2)

    def test_guided_setup_delegates_one_consented_app_enrollment_to_the_host(self):
        state = TAILSCALE.result("connected", dashboard="ready", dashboard_url="https://" + HOST)
        persist = Mock(return_value={"appEnrollment": "enabled"})
        with (patch.object(TAILSCALE, "tailscale_status", return_value=state),
              patch.object(TAILSCALE, "reconcile_protected_tailnet") as direct,
              patch.object(TAILSCALE, "prepare_native_tcp_services") as tcp):
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default", enroll_apps=persist), state)
            persist.assert_not_called()
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default", requested=True, enroll_apps=persist),
                             {**state, "setupRequested": True, "appEnrollment": "enabled"})
            persist.assert_called_once_with(ROOT, "default")
            direct.assert_not_called()
            tcp.assert_not_called()

    def test_guided_opt_in_resumes_when_the_private_dashboard_and_tag_are_ready(self):
        self.fixture.config = None
        self.advertise.clear()
        self.fixture.data["Self"].pop("Tags")
        status = TAILSCALE.result("connected", dashboard="unavailable")
        saved = {}

        def record(path, value):
            saved[path] = copy.deepcopy(value)

        def read(directory):
            return copy.deepcopy(saved.get(directory / TAILSCALE.TAILNET_APP_POLICY))

        with (tempfile.TemporaryDirectory() as directory,
              patch.object(TAILSCALE, "tailscale_status", return_value=status),
              patch.object(TAILSCALE, "configure_dashboard", return_value=status),
              patch.object(TAILSCALE, "prepare_dashboard_ingress", return_value="ready"),
              patch.object(TAILSCALE, "reconcile_protected_tailnet", return_value={"state": "current"}) as protected,
              patch.object(TAILSCALE, "prepare_native_tcp_services", return_value=[]) as tcp,
              patch.object(TAILSCALE, "prepare_native_udp_services", return_value=[]) as udp):
            root = Path(directory).resolve()
            state = root / "host"

            def manager():
                return TAILSCALE.TailnetAppEnrollment(root, "default", state, request=self.request,
                                                      write=record, read=read)

            report = TAILSCALE.tailscale_guided_setup(
                root, "default", requested=True, enroll_apps=lambda *_: manager().reconcile(requested=True))
            self.assertEqual(report, {**status, "setupRequested": True, "appEnrollment": "waiting-for-dashboard"})
            self.assertEqual(read(state)["node"], self.node[1])
            self.assertEqual(read(state)["seen"], [])
            self.assertIn("app enrollment will resume", TAILSCALE.tailscale_setup_guidance(report))
            self.assertEqual(manager().reconcile(), {"appEnrollment": "waiting-for-dashboard"})
            protected.assert_not_called()
            tcp.assert_not_called()
            udp.assert_not_called()

            self.fixture.data["Self"]["Tags"] = ["tag:apps"]
            self.fixture.config = private_serve()
            self.assertEqual(manager().reconcile()["appEnrollment"], "enabled")
            protected.assert_called_once()
            tcp.assert_called_once()
            udp.assert_called_once()
            self.assertFalse(any(payload is not None for _, payload, _ in self.fixture.calls))

    def test_malformed_policy_is_distinct_from_absent_opt_in(self):
        directory = ROOT / "host-state"
        with (patch.object(TAILSCALE, "ingress_directory_descriptor", return_value=9),
              patch.object(TAILSCALE, "ingress_verify_config_file") as read):
            read.side_effect = FileNotFoundError()
            self.assertIsNone(TAILSCALE.read_tailnet_app_policy(directory))
            read.side_effect = None
            for invalid in (b"null", b"false", b"[]", b'{"seen":[],"seen":[]}'):
                read.return_value = invalid
                with self.assertRaises(ValueError):
                    TAILSCALE.read_tailnet_app_policy(directory)

    def test_opt_in_stages_exact_tcp_ports_and_preserves_existing_native_services(self):
        self.fixture.config.update(Services={"svc:unrelated": {"Tun": True}},
                                   AllowFunnel={"unrelated.fixture.ts.net:443": True})
        self.advertise[:] = ["svc:unrelated"]
        publishers = {(self.urn, self.local): self.owned_id, (self.urn, self.local + 1): self.owned_id}
        result = self.enroll(publishers)
        self.assertEqual(result, [{"app": self.urn, "service": self.service, "ports": [self.local, self.local + 1],
                                   "action": "approve-host"}])
        self.assertEqual(self.fixture.config["Services"], {"svc:unrelated": {"Tun": True},
            self.service: {"TCP": {str(port): {"TCPForward": f"127.0.0.1:{port}"} for _, port in publishers}}})
        self.assertEqual(self.fixture.config["AllowFunnel"], {"unrelated.fixture.ts.net:443": True})
        self.assertEqual(self.advertise, ["svc:unrelated", self.service])
        posts = [payload for _path, payload, _etag in self.fixture.calls if payload is not None]
        self.assertEqual(len(posts), 1)
        self.advertise.remove(self.service)
        refused = Mock()
        result = self.enroll(publishers, advertise=refused)
        self.assertEqual(result[0]["action"], "advertise-host")
        refused.assert_not_called()
        self.assertEqual(len([1 for _path, payload, _etag in self.fixture.calls if payload is not None]), 1)

    def test_defined_service_requires_exact_native_approval_and_unambiguous_ports(self):
        self.fixture.config["Services"] = {}
        self.advertise.clear()
        self.fixture.services[self.service] = {**self.details, "Ports": [{"Proto": 6, "Ports": {"First": self.local, "Last": self.local}}]}
        publishers = {(self.urn, self.local): self.owned_id}
        for rejected in (
            {"service-host": [{self.service: ["100.100.100.99"]}]},
            {"service-host": [{self.service: [self.address], "svc:unrelated": [self.address]}]},
            {},
        ):
            with self.subTest(rejected=rejected):
                self.fixture.data["Self"]["CapMap"] = rejected
                self.assertEqual(self.enroll(publishers)[0]["action"], "review-existing")
                self.assertEqual(self.advertise, [])
        self.fixture.data["Self"]["CapMap"] = {"service-host": [{self.service: [self.address]}]}
        self.fixture.services[self.service]["Ports"][0]["Ports"]["Last"] += 1
        self.assertEqual(self.enroll(publishers)[0]["action"], "review-existing")
        self.fixture.services[self.service]["Ports"][0]["Ports"]["Last"] -= 1
        self.assertEqual(self.enroll(publishers), [])
        self.assertIn(self.service, self.fixture.config["Services"])
        self.assertEqual(self.advertise, [self.service])

    def test_tcp_enrollment_refuses_foreground_funnel_stale_preferences_and_unstable_targets(self):
        publishers = {(self.urn, self.local): self.owned_id}
        for base, prefs in (
            ({"Foreground": {"foreign": {"Services": {self.service: self.forward}}}}, []),
            ({"AllowFunnel": {f"{self.host}:8443": True}}, []),
            ({}, [self.service]),
            ({"Services": {self.service: self.forward}}, []),
        ):
            with self.subTest(base=base, prefs=prefs):
                self.fixture.config = {**private_serve(), **base}
                self.advertise[:] = prefs
                self.assertEqual(self.enroll(publishers)[0]["action"], "review-existing")
        self.fixture.config = private_serve()
        self.advertise.clear()
        self.enroll(Mock(side_effect=[publishers, {}, {}]))
        self.assertFalse(any(payload is not None for _path, payload, _etag in self.fixture.calls))
        self.assertEqual(self.advertise, [])

    def test_tcp_enrollment_reconciles_exact_cas_after_lost_reply_and_refuses_foreign_write(self):
        for applied in (True, False):
            with self.subTest(applied=applied):
                self.fixture.config = private_serve()
                self.fixture.etag = "a" * 64
                self.advertise.clear()
                advertise = Mock()
                publishers = {(self.urn, self.local): self.owned_id}

                def request(path, *, payload=None, etag=None):
                    if path == "/prefs":
                        return {"AdvertiseServices": []}, None
                    if payload is None:
                        return self.fixture.request(path)
                    if applied:
                        self.fixture.request(path, payload=payload, etag=etag)
                    else:
                        self.fixture.config["AllowFunnel"] = {"unrelated.fixture.ts.net:443": True}
                        self.fixture.etag = "c" * 64
                    raise OSError("protected write reply lost")

                self.enroll(publishers, request=request, advertise=advertise)
                if applied:
                    advertise.assert_called_once_with(self.service)
                else:
                    advertise.assert_not_called()
                    self.assertNotIn("Services", self.fixture.config)
                    self.assertTrue(self.fixture.config["AllowFunnel"]["unrelated.fixture.ts.net:443"])

    def test_tcp_enrollment_never_advertises_a_publisher_that_changes_after_native_commit(self):
        self.fixture.config = private_serve()
        self.advertise.clear()
        publishers = {(self.urn, self.local): self.owned_id}
        other = {("other:store", self.local): "d" * 64}
        advertise = Mock()
        self.enroll(Mock(side_effect=[publishers, publishers, other, other, other]), advertise=advertise)
        self.assertNotIn(self.service, self.fixture.config.get("Services", {}))
        self.assertEqual(len([1 for _path, payload, _etag in self.fixture.calls if payload is not None]), 2)
        advertise.assert_not_called()

    def test_guided_install_exposes_tcp_plan_only_after_consent(self):
        ready = TAILSCALE.result("connected", dashboard="ready", dashboard_url="https://" + HOST)
        plan = {"app": self.urn, "service": self.service, "ports": [self.local], "action": "approve-host"}
        with (patch.object(TAILSCALE, "tailscale_status", return_value=ready),
              patch.object(TAILSCALE, "reconcile_protected_tailnet", return_value={"state": "current", "count": 0}),
              patch.object(TAILSCALE, "prepare_native_tcp_services", return_value=[plan]) as prepare):
            self.assertEqual(TAILSCALE.tailscale_guided_setup(ROOT, "default"), ready)
            prepare.assert_not_called()
            configured = TAILSCALE.tailscale_guided_setup(ROOT, "default", requested=True)
            prepare.assert_called_once_with(ROOT, "default", "https://" + HOST)
        self.assertEqual(configured["pendingTcpServices"], [plan])
        guidance = TAILSCALE.tailscale_setup_guidance(configured)
        self.assertIn(f"{self.urn} ({self.service}) on tcp:{self.local}", guidance)
        self.assertIn("approve this host", guidance)
        self.assertNotIn("127.0.0.1", guidance)

    def test_namespace_plan_requires_patched_native_daemon_and_a_qualified_service(self):
        port = 35349
        path = TAILSCALE.namespace_tcp_path(ROOT, self.urn, "broker", port, self.container_port)
        publisher = TAILSCALE.NamespaceAppPublisher(self.owned_id, 321, "/run/docker/netns/abcdef012345",
                                                   "172.18.0.4", self.container_port, path)
        self.fixture.config = private_serve()
        self.advertise.clear()
        self.details["Ports"][0]["Ports"] = {"First": port, "Last": port}
        def request(path, **changes):
            return self.fixture.request(path, **changes) if changes else self.request(path)

        read = lambda: TAILSCALE.prepare_native_tcp_services(
            ROOT, "default", "https://" + HOST, request=request, advertise=self.advertise.append)
        with (patch.object(TAILSCALE, "namespace_app_publishers", return_value={(self.urn, port): publisher}) as inventory,
              patch.object(TAILSCALE, "protected_tcp_publishers", return_value={})):
            for version in ("1.104.3", "1.105.0", "1.106.0-alpha1"):
                self.fixture.data["Version"] = version
                self.assertEqual(read(), [])
                inventory.assert_not_called()
            self.fixture.data["Version"] = "1.104.4-t0aabb-g0ccdd"
            self.assertEqual(read(), [])
            mapping = self.fixture.config["Services"][self.service]
            self.assertEqual(mapping, {"TCP": {str(port): {"TCPForward": f"unix:{path}"}}})
            self.assertEqual(self.advertise, [self.service])
            for replacement, version in ((mapping, "1.104.3"),
                        ({"TCP": {str(port): {"TCPForward": "unix:/run/docker.sock"}}}, "1.104.4")):
                self.fixture.data["Version"] = version
                self.fixture.config["Services"][self.service] = replacement
                self.assertEqual(self.native(), {})
            self.fixture.config["Services"][self.service] = mapping
            native = self.native()
            self.assertEqual(native["aliases"], {(self.host, port): (self.address, path)})
            select_private = TAILSCALE.approved_namespace_tcp
            with patch.object(TAILSCALE, "approved_namespace_tcp", side_effect=lambda *args: select_private(*args, inventory=inventory)):
                self.assertEqual(TAILSCALE.installed_tcp_candidates(ROOT, "default", native),
                                 {(self.urn, self.host, port, self.address, publisher, self.owned_id)})

    def test_namespace_publisher_maps_an_ordinary_host_port_to_the_exact_compose_target(self):
        port = 35349
        networks = {TAILSCALE.MAIN_BRIDGE: {"NetworkID": self.network, "IPAddress": "172.18.0.4"}}
        core = {"app_root": str(ROOT / "apps"), "networks": networks}
        app = {"id": self.owned_id, "pid": 321, "sandbox": "/var/run/docker/netns/1a2b3c4d5e6f",
               "mode": TAILSCALE.MAIN_BRIDGE, "labels": {"com.docker.compose.service": "broker"},
               "networks": networks, "ports": {f"{self.container_port}/tcp": [
                   {"HostPort": str(port), "HostIp": "0.0.0.0"}, {"HostPort": str(port), "HostIp": "::"}]}}
        owned = [(self.urn, app)]
        with (patch.object(TAILSCALE.os, "pidfd_open", create=True),
              patch.object(TAILSCALE, "docker_read", return_value=b'"unix:///run/docker.sock"'),
              patch.object(TAILSCALE, "owned_app_containers", return_value=(core, owned)),
              patch.object(TAILSCALE, "docker_nat_bridge", return_value=True),
              patch.object(TAILSCALE, "installed_web_target", return_value=None),
              patch.object(TAILSCALE, "installed_app_port_declarations", return_value={("broker", port, self.container_port)})):
            read = lambda: TAILSCALE.namespace_app_publishers(ROOT, "default", daemon=lambda: True)
            self.assertEqual(read()[(self.urn, port)].address, "172.18.0.4")
            self.assertEqual(read()[(self.urn, port)].target, self.container_port)
            owned.append((self.urn, {**app, "id": "c" * 64}))
            self.assertEqual(read(), {})
            owned.pop()
            for unsafe in ({"mode": "container:" + "a" * 64}, {"mode": "host"},
                           {"sandbox": "/run/unrelated"}, {"ports": {f"{self.container_port}/udp": app["ports"][
                               f"{self.container_port}/tcp"]}}):
                owned[0] = self.urn, {**app, **unsafe}
                self.assertEqual(read(), {})

    def test_stock_dns_app_qualifies_literal_tcp_and_udp_with_a_configurable_interface(self):
        manifest = """services:
  dns:
    image: dns-fixture
    ports:
      - ${NETWORK_INTERFACE:-0.0.0.0}:53:53/tcp
      - ${NETWORK_INTERFACE:-0.0.0.0}:53:53/udp
      - ${NETWORK_INTERFACE:-0.0.0.0}:853:853/tcp
      - ${NETWORK_INTERFACE:-0.0.0.0}:853:853/udp
      - ${NETWORK_INTERFACE:-0.0.0.0}:${DNS_PORT}:5353/udp
      - ${OTHER_INTERFACE:-0.0.0.0}:5354:5354/udp
    x-runtipi:
      internal_port: 80
      is_main: true
x-runtipi:
  schema_version: 2
"""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            package = root / "apps" / "store" / "broker"
            package.mkdir(parents=True)
            (package / "config.json").write_text('{"available":true,"port":8104}')
            (package / "docker-compose.yml").write_text(manifest)
            bridge = {TAILSCALE.MAIN_BRIDGE: {"NetworkID": self.network, "IPAddress": "172.18.0.4"}}
            core = {"app_root": str(root / "apps"), "networks": bridge}
            bindings = {
                "53/tcp": [{"HostPort": "53", "HostIp": "0.0.0.0"}],
                "53/udp": [{"HostPort": "53", "HostIp": "127.0.0.1"}],
                "853/tcp": [{"HostPort": "953", "HostIp": "0.0.0.0"}],
                "5353/udp": [{"HostPort": "5353", "HostIp": "0.0.0.0"}],
                "5354/udp": [{"HostPort": "5354", "HostIp": "0.0.0.0"}],
            }
            app = {
                "id": self.owned_id, "pid": 321, "sandbox": "/run/docker/netns/abcdef012345",
                "mode": TAILSCALE.MAIN_BRIDGE, "labels": {"com.docker.compose.service": "dns"},
                "networks": bridge, "ports": bindings,
            }
            with (patch.object(TAILSCALE.os, "pidfd_open", create=True),
                  patch.object(TAILSCALE, "docker_read", return_value=b'"unix:///run/docker.sock"'),
                  patch.object(TAILSCALE, "owned_app_containers", return_value=(core, [(self.urn, app)])),
                  patch.object(TAILSCALE, "docker_nat_bridge", return_value=True)):
                for transport in ("tcp", "udp"):
                    with self.subTest(transport=transport):
                        rows = TAILSCALE.namespace_app_publishers(root, "default", daemon=lambda: True,
                                                                 transport=transport)
                        self.assertEqual(set(rows), {(self.urn, 53)})
                        self.assertEqual(rows[self.urn, 53].target, 53)
                        self.assertTrue(rows[self.urn, 53].mixed_web)
                app["labels"]["traefik.http.routers.broker.middlewares"] = "runtipi@file"
                self.assertEqual(TAILSCALE.namespace_app_publishers(root, "default", daemon=lambda: True), {})
                self.assertEqual(TAILSCALE.namespace_app_publishers(root, "default", daemon=lambda: True,
                                                                   transport="udp"), {})
        self.assertEqual(TAILSCALE.yaml_app_port_declarations(manifest), set())

    def test_mixed_app_keeps_https_and_qualifies_only_separate_published_tcp(self):
        manifest = """x-runtipi:
  schema_version: 2
services:
  broker:
    x-runtipi:
      is_main: true
      internal_port: 8096
    ports:
      - "8096:8096"
      - "18096:8096"
      - "1883:1883/tcp"
      - "1883:1883/udp"
      - "7788:7788"
      - target: 8445
        published: 8445
        app_protocol: https
"""
        raw_host = TAILSCALE.native_tcp_alias(self.node, self.urn, True)
        raw_service = "svc:" + raw_host.partition(".")[0]
        raw_address = "100.100.101.101"
        web = TAILSCALE.service_endpoint(self.host, 897)
        self.fixture.config["Services"] = {self.service: web}
        self.fixture.data["Version"] = "1.104.4"
        self.fixture.data["Self"]["CapMap"] = {"service-host": [{self.service: [self.address], raw_service: [raw_address]}]}
        self.fixture.services.update({
            self.service: {"Name": self.service, "Addrs": [self.address],
                           "Ports": [{"Proto": 6, "Ports": {"First": 443, "Last": 443}}]},
            raw_service: {"Name": raw_service, "Addrs": [raw_address],
                          "Ports": [{"Proto": 6, "Ports": {"First": 1883, "Last": 1883}}]},
        })

        def native(path, **changes):
            if path == "/prefs":
                return {"AdvertiseServices": list(self.advertise)}, None
            return self.fixture.request(path, **changes)

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            package = root / "apps" / "store" / "broker"
            package.mkdir(parents=True)
            (package / "config.json").write_text('{"available":true,"no_gui":false,"port":8096}')
            (package / "docker-compose.yml").write_text(manifest)
            networks = {TAILSCALE.MAIN_BRIDGE: {"NetworkID": self.network, "IPAddress": "172.18.0.4"}}
            core = {"app_root": str(root / "apps"), "networks": networks}
            app = {
                "id": self.owned_id, "pid": 321, "sandbox": "/run/docker/netns/abcdef012345", "mode": TAILSCALE.MAIN_BRIDGE,
                "labels": {"com.docker.compose.service": "broker", "traefik.http.services.other.loadbalancer.server.port": "7788"},
                "networks": networks,
                "ports": {f"{port}/tcp": [{"HostPort": str(port), "HostIp": "0.0.0.0"}] for port in (8096, 1883, 7788, 8445)},
            }
            app["ports"]["8096/tcp"].append({"HostPort": "18096", "HostIp": "0.0.0.0"})
            with (patch.object(TAILSCALE.os, "pidfd_open", create=True),
                  patch.object(TAILSCALE, "docker_read", return_value=b'"unix:///run/docker.sock"'),
                  patch.object(TAILSCALE, "owned_app_containers", return_value=(core, [(self.urn, app)])),
                  patch.object(TAILSCALE, "docker_nat_bridge", return_value=True)):
                publishers = TAILSCALE.namespace_app_publishers(root, "default", daemon=lambda: True)
                self.assertEqual(set(publishers), {(self.urn, 1883)})
                app["labels"]["traefik.http.routers.broker.middlewares"] = "runtipi@file"
                self.assertEqual(TAILSCALE.namespace_app_publishers(root, "default", daemon=lambda: True), {})
                app["labels"].pop("traefik.http.routers.broker.middlewares")
            publisher = publishers[self.urn, 1883]
            self.assertTrue(publisher.mixed_web)
            self.assertNotEqual(publisher.path, TAILSCALE.namespace_tcp_path(root, self.urn, "broker", 1883, 1883))
            self.assertEqual(TAILSCALE.prepare_native_tcp_services(
                root, "default", "https://" + HOST, request=native, inventory=lambda *_: publishers,
                advertise=self.advertise.append), [])
            self.assertEqual(self.fixture.config["Services"], {
                self.service: web, raw_service: {"TCP": {"1883": {"TCPForward": f"unix:{publisher.path}"}}},
            })
            tcp = {}
            _, web_aliases = TAILSCALE.native_service_routes(native, tcp=tcp)
            self.assertEqual(web_aliases, {self.host: (self.address, 897)})
            self.assertEqual(tcp["aliases"], {(raw_host, 1883): (raw_address, publisher.path)})
            self.assertEqual(TAILSCALE.approved_namespace_tcp(root, "default", tcp, inventory=lambda *_: publishers),
                             {(raw_host, publisher.path): (self.urn, publisher)})

    def test_staged_app_is_delivered_only_after_native_approval_and_connection(self):
        self.fixture.config = private_serve()
        self.advertise.clear()
        self.fixture.data["Self"].pop("CapMap")
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            local = listener.getsockname()[1]
            self.enroll({(self.urn, local): self.owned_id})
            self.assertEqual(self.native(), {})
            details = {**self.details, "Ports": [{"Proto": 6, "Ports": {"First": local, "Last": local}}]}
            self.fixture.data["Self"]["CapMap"] = {"service-host": [{self.service: [self.address]}]}

            def request(path):
                if path == "/services":
                    return {self.service: details}, None
                return self.request(path)

            def connect(address, port):
                if address == "127.0.0.1":
                    return TAILSCALE.tcp_handshake(address, port)
                return (address, port) == (self.address, local)

            def inventory(_root, _context, native):
                return {(self.urn, self.host, local, self.address, local, self.owned_id)} if native["aliases"] else set()

            result = TAILSCALE.tailscale_routes(ROOT, "default", probes=self.probes, request=request,
                                              tcp_inventory=inventory, connect=connect)
            self.assertEqual(result["tcpEndpoints"], {self.urn: [{"protocol": "tcp", "host": self.host, "port": local}]})
            listener.settimeout(1)
            peer, _ = listener.accept()
            with peer:
                peer.settimeout(1)
                self.assertEqual(peer.recv(1), b"")
            self.advertise.clear()
            self.assertNotIn("tcpEndpoints", TAILSCALE.tailscale_routes(
                ROOT, "default", probes=self.probes, request=request, tcp_inventory=inventory, connect=connect))

    def native(self):
        tcp = {}
        _dashboard, web = TAILSCALE.native_service_routes(self.request, tcp=tcp)
        self.assertEqual(web, {})
        return tcp

    def test_guided_udp_definition_explains_linux_tun_and_verification(self):
        guidance = TAILSCALE.tailscale_setup_guidance({
            "dashboardUrl": "https://" + HOST,
            "pendingUdpServices": [{"app": self.urn, "service": "svc:fixture-udp", "ports": [self.public], "action": "define"}],
        })
        self.assertIn(f"{self.urn} (svc:fixture-udp) on udp:{self.public}", guidance)
        self.assertIn("Linux TUN", guidance)
        self.assertIn("pre-approve this tagged host", guidance)
        self.assertIn("limit access to the intended peers", guidance)
        self.assertIn("UDP routes stay unavailable until Orbis verifies the listed ports and the host firewall", guidance)
        self.assertIn("https://tailscale.com/docs/features/tailscale-services#layer-3-endpoints-network-layer", guidance)
        self.assertNotIn("Create a UDP-only service", guidance)
        self.assertNotIn("tailscale serve", guidance)

    def test_udp_service_requires_exact_ports_private_approval_and_a_guarded_host_route(self):
        host = TAILSCALE.native_udp_alias(self.node, self.urn)
        service = "svc:" + host.partition(".")[0]
        config = {"Tun": True}
        self.fixture.config["Services"] = {service: config}
        self.fixture.data["Version"] = "1.104.4"
        self.advertise[:] = [service]
        caps = {service: [self.address]}
        self.fixture.data["Self"]["CapMap"] = {"service-host": [caps]}
        details = {"Name": service, "Addrs": [self.address], "Ports": [{"Proto": 17, "Ports": {
            "First": self.public, "Last": self.public}}]}
        self.fixture.services[service] = details
        typed = {self.urn: [{"protocol": "udp", "host": host, "port": self.public}]}

        def request(path):
            return ({"AdvertiseServices": self.advertise}, None) if path == "/prefs" else self.fixture.request(path)

        verify = Mock(return_value=typed)
        read = lambda: TAILSCALE.tailscale_routes(ROOT, "default", probes=self.probes, request=request, udp_ready=verify)
        self.assertEqual(read(), {"version": 1, "apps": {}, "udpEndpoints": typed})
        verify.assert_called_once_with({"identity": self.node, "aliases": {host: {(self.address, self.public)}}})
        mutations = [
            (details["Ports"][0], "Proto", 6), (details["Ports"][0]["Ports"], "Last", self.public + 1),
            (self.fixture.data, "Version", "1.104.3"), (config, "Tun", 1),
        ]
        for value, key, rejected in mutations:
            with self.subTest(key=key, rejected=rejected):
                before = value[key]
                value[key] = rejected
                verify.reset_mock()
                self.assertEqual(read(), {"version": 1, "apps": {}})
                verify.assert_not_called()
                value[key] = before
        self.fixture.config["AllowFunnel"] = {f"{host}:{self.public}": True}
        self.assertEqual(read(), {"version": 1, "apps": {}})
        self.fixture.config.pop("AllowFunnel")
        caps["svc:competing"] = [self.address]
        self.assertEqual(read(), {"version": 1, "apps": {}})
        caps.pop("svc:competing")
        self.advertise.clear()
        self.assertEqual(read(), {"version": 1, "apps": {}})

    def test_portless_tun_requires_matched_vips_published_ports_and_boot_and_live_fences(self):
        host = TAILSCALE.native_udp_alias(self.node, self.urn)
        service = "svc:" + host.partition(".")[0]
        ipv6 = "fd7a:115c:a1e0::4719"
        addresses = [self.address, ipv6]
        endpoints = {(address, self.public) for address in addresses}
        details = {"Name": service, "Addrs": addresses}
        self.fixture.services[service] = details
        self.fixture.config["Services"] = {service: {"Tun": True}}
        self.fixture.data["Version"] = "1.106.4"
        approvals = {service: list(addresses)}
        self.fixture.data["Self"]["CapMap"] = {"service-host": [approvals]}
        self.advertise[:] = [service]
        publisher = TAILSCALE.NamespaceAppPublisher(self.owned_id, 42, "/run/docker/netns/example",
                                                    "172.18.0.4", self.container_port, Path("/run/example.sock"))
        inventory = Mock(return_value={(self.urn, self.public): publisher})
        guard = Mock(return_value=endpoints)
        root = Path(__file__).parent
        relay = TAILSCALE.NativeAppUDPRelay(root, "default", root, guard=guard, inventory=inventory)
        policy = dict(version=1, installation=relay.installation, node=self.node[1], tailnet="fixture.ts.net", seen=[service])
        def native():
            udp = {}
            TAILSCALE.native_service_routes(self.request_portless_udp, udp=udp)
            return udp

        self.assertEqual(native().get("portless"), {host: set(addresses)})
        with (patch.object(relay, "policy", return_value=policy),
              patch.object(TAILSCALE, "boot_protected_udp_ports", return_value=endpoints) as boot):
            wanted = {(self.urn, host, address, self.public): publisher for address in addresses}
            self.assertEqual(relay.desired(native()), wanted)
            listeners = {key: (publisher, Mock(listening=Mock(return_value=True))) for key in wanted}
            relay.listeners = listeners
            ready = {self.urn: [{"protocol": "udp", "host": host, "port": self.public}]}
            self.assertEqual(relay.routes(native()), ready)
            listeners.pop((self.urn, host, ipv6, self.public))
            self.assertEqual(relay.routes(native()), {})
            for invalid in ([], None, ["udp:1883"], [{"Proto": 17, "Ports": {}}]):
                details["Ports"] = invalid
                self.assertEqual(relay.desired(native()), {})
            details.pop("Ports")
            approvals[service] = [self.address]
            self.assertEqual(relay.desired(native()), {})
            approvals[service] = addresses
            approvals["svc:competing"] = [ipv6]
            self.assertEqual(relay.desired(native()), {})
            approvals.pop("svc:competing")
            policy["seen"] = []
            self.assertEqual(relay.desired(native()), {})
            policy["seen"] = [service]
            boot.return_value = set()
            self.assertEqual(relay.desired(native()), {})
            boot.return_value = endpoints
            guard.return_value = endpoints | {(self.address, self.public + 1)}
            self.assertEqual(relay.desired(native()), {})
            guard.return_value = endpoints
            inventory.return_value = {(self.urn, self.public + 1): publisher}
            self.assertEqual(relay.desired(native()), {})
            self.fixture.services.clear()
            self.assertEqual(native(), {})

    def request_portless_udp(self, path, **changes):
        if path == "/prefs":
            return {"AdvertiseServices": list(self.advertise)}, None
        return self.fixture.request(path, **changes)

    def test_portless_tun_prepares_exact_boot_fence_before_advertising(self):
        host = TAILSCALE.native_udp_alias(self.node, self.urn)
        service = "svc:" + host.partition(".")[0]
        self.fixture.services[service] = {"Name": service, "Addrs": [self.address]}
        self.fixture.data["Version"] = "1.106.4"
        self.fixture.data["Self"]["CapMap"] = {"service-host": [{service: [self.address]}]}
        publisher = TAILSCALE.NamespaceAppPublisher(self.owned_id, 42, "/run/docker/netns/example",
                                                    "172.18.0.4", self.container_port, Path("/run/example.sock"))
        endpoints = {(self.address, self.public)}
        before = copy.deepcopy(self.fixture.config)

        def guard(allowed):
            self.assertEqual(allowed, endpoints)
            self.assertEqual(self.fixture.config, before)
            return True

        def advertises(candidate):
            self.assertEqual(candidate, service)
            self.assertEqual(self.fixture.config["Services"][candidate], {"Tun": True})
            self.advertise.append(candidate)

        runtime_guard = Mock(return_value=endpoints | {(self.address, self.public + 1)})
        advertise = Mock(side_effect=advertises)

        def prepare():
            return TAILSCALE.prepare_native_udp_services(
                ROOT, "default", "https://" + HOST, request=self.request_portless_udp,
                inventory=lambda *args, **kwargs: {(self.urn, self.public): publisher}, guard=guard,
                runtime_guard=runtime_guard, advertise=advertise)

        self.assertEqual(prepare()[0]["action"], "prepare-guard")
        self.assertEqual(self.fixture.config, before)
        advertise.assert_not_called()
        runtime_guard.return_value = endpoints
        self.assertEqual(prepare(), [])
        advertise.assert_called_once_with(service)

    def test_udp_port_declarations_leave_tcp_default_intact(self):
        text = """x-runtipi:
  schema_version: 2
services:
  broker:
    ports:
      - "4242:2424"
      - "4242:2424/udp"
      - target: 2425
        published: 4243
        protocol: udp
"""
        self.assertEqual(TAILSCALE.yaml_app_port_declarations(text), {("broker", 4242, 2424)})
        self.assertEqual(TAILSCALE.yaml_app_port_declarations(text, namespace=True, transport="udp"),
                         {("broker", 4242, 2424), ("broker", 4243, 2425)})

    def udp_enrollment(self, guard, *, advertise=None, runtime_guard=None, excluded=frozenset()):
        host = TAILSCALE.native_udp_alias(self.node, self.urn)
        service = "svc:" + host.partition(".")[0]
        self.fixture.data["Version"] = "1.104.4"
        self.fixture.services[service] = {"Name": service, "Addrs": [self.address],
                                         "Ports": [{"Proto": 17, "Ports": {"First": self.public, "Last": self.public}}]}
        self.fixture.data["Self"]["CapMap"] = {"service-host": [{service: [self.address]}]}

        def request(path, **kwargs):
            return ({"AdvertiseServices": list(self.advertise)}, None) if path == "/prefs" else self.fixture.request(path, **kwargs)

        pending = TAILSCALE.prepare_native_udp_services(
            ROOT, "default", "https://" + HOST, request=request,
            inventory=Mock(return_value={(self.urn, self.public): object()}), guard=guard,
            runtime_guard=runtime_guard or Mock(return_value={(self.address, self.public)}),
            advertise=advertise or self.advertise.append, excluded=excluded)
        return service, pending

    def test_udp_enrollment_applies_guard_before_safe_serve_and_preserves_other_mappings(self):
        before = copy.deepcopy(self.fixture.config)

        def guard(endpoints):
            self.assertEqual(endpoints, {(self.address, self.public)})
            self.assertEqual(self.fixture.config, before)
            return True

        def advertise(service):
            self.assertEqual(self.fixture.config["Services"][service], {"Tun": True})
            self.advertise.append(service)

        service, pending = self.udp_enrollment(guard, advertise=advertise)
        self.assertEqual(pending, [])
        before["Services"][service] = {"Tun": True}
        self.assertEqual(self.fixture.config, before)
        self.assertEqual(self.advertise, [self.service, service])

    def test_udp_enrollment_rolls_back_a_launch_that_never_started(self):
        before = copy.deepcopy(self.fixture.config)
        service, result = self.udp_enrollment(Mock(return_value=True),
                                              advertise=Mock(side_effect=TAILSCALE.NativeAdvertisementNotStarted()))
        self.assertEqual(result[0]["action"], "prepare-guard")
        self.assertNotIn(service, self.fixture.config["Services"])
        self.assertEqual(self.fixture.config, before)

    def test_udp_enrollment_refuses_failed_guard_and_refreshes_approval_before_writing(self):
        before = copy.deepcopy(self.fixture.config)
        advertise = Mock()
        service, pending = self.udp_enrollment(Mock(return_value=False), advertise=advertise)
        self.assertEqual(pending[0]["action"], "prepare-guard")
        self.assertEqual(self.fixture.config, before)

        def approval_changed(_endpoints):
            self.fixture.services[service]["Addrs"].append("fd7a:115c:a1e0::4719")
            return True

        self.udp_enrollment(approval_changed, advertise=advertise)
        self.assertEqual(self.fixture.config, before)
        advertise.assert_not_called()

    def test_udp_enrollment_refuses_removed_services_and_does_not_advertise_without_live_guard(self):
        host = TAILSCALE.native_udp_alias(self.node, self.urn)
        service = "svc:" + host.partition(".")[0]
        guard, advertise = Mock(return_value=True), Mock()
        _, pending = self.udp_enrollment(guard, advertise=advertise, excluded={service})
        self.assertEqual(pending[0]["action"], "review-existing")
        guard.assert_not_called()
        self.assertNotIn(service, self.fixture.config["Services"])
        _, pending = self.udp_enrollment(guard, advertise=advertise, runtime_guard=Mock(return_value=set()))
        self.assertEqual(pending[0]["action"], "prepare-guard")
        self.assertNotIn(service, self.fixture.config["Services"])
        advertise.assert_not_called()

    def test_ipv6_vip_matches_canonical_approval_and_rejects_duplicate_or_node_ip(self):
        expanded = "fd7a:115c:a1e0:0:0:0:0:1234"
        canonical = "fd7a:115c:a1e0::1234"
        self.details["Addrs"] = [expanded]
        approved = {self.service: [canonical]}
        self.fixture.data["Self"]["CapMap"] = {"service-host": [approved]}
        self.assertEqual(self.native()["aliases"], {(self.host, self.public): (canonical, self.local)})
        approved["svc:overlap"] = [expanded]
        self.assertEqual(self.native(), {})
        approved.pop("svc:overlap")
        self.fixture.data["TailscaleIPs"].append(expanded)
        self.assertEqual(self.native(), {})

    def test_ipv6_literal_native_port_and_bridge_require_unambiguous_scope(self):
        pair = TAILSCALE.literal_app_port_pair
        self.assertEqual(pair("[::1]:22165:1883/tcp", namespace=True), (22165, 1883))
        self.assertEqual(pair({"host_ip": "::", "published": 22165, "target": 1883}, namespace=True), (22165, 1883))
        self.assertIsNone(pair("[::1]:22165:1883/tcp"))
        self.assertIsNone(pair("[fe80::1%eth0]:22165:1883/tcp", namespace=True))
        self.assertIsNone(pair("[fd7a:115c:a1e0::2]:22165:1883/tcp", namespace=True))
        network = {"NetworkID": self.network, "GlobalIPv6Address": "FD45:8620:99C8:0:0:0:0:3"}
        networks = {TAILSCALE.MAIN_BRIDGE: network}
        core = {"app_root": str(ROOT / "apps"), "networks": networks}
        app = {"id": self.owned_id, "pid": 321, "sandbox": "/run/docker/netns/abcdef012345", "mode": TAILSCALE.MAIN_BRIDGE,
               "labels": {"com.docker.compose.service": "broker"}, "networks": networks,
               "ports": {"1883/tcp": [{"HostPort": "22165", "HostIp": "::"}]}}
        with (patch.object(TAILSCALE.os, "pidfd_open", create=True),
              patch.object(TAILSCALE, "docker_read", return_value=b'"unix:///run/docker.sock"'),
              patch.object(TAILSCALE, "owned_app_containers", return_value=(core, [(self.urn, app)])),
              patch.object(TAILSCALE, "installed_web_target", return_value=None),
              patch.object(TAILSCALE, "installed_app_port_declarations", return_value={("broker", 22165, 1883)}),
              patch.object(TAILSCALE, "docker_nat_bridge", side_effect=[True, False, True, True, True, True, True]) as inspected):
            self.assertEqual(TAILSCALE.namespace_app_publishers(ROOT, "default", daemon=lambda: True), {})
            publisher = TAILSCALE.namespace_app_publishers(ROOT, "default", daemon=lambda: True)[self.urn, 22165]
            self.assertEqual(publisher.address, "fd45:8620:99c8::3")
            self.assertEqual(publisher.target, 1883)
            inspected.assert_called_with(ROOT, "default", self.network, published_loopback=False, require_ipv6=True)
            network["IPAddress"] = "172.18.0.3"
            publisher = TAILSCALE.namespace_app_publishers(ROOT, "default", daemon=lambda: True)[self.urn, 22165]
            self.assertEqual(publisher.address, "fd45:8620:99c8::3")
            app["ports"]["1883/tcp"].append({"HostPort": "22165", "HostIp": "0.0.0.0"})
            publisher = TAILSCALE.namespace_app_publishers(ROOT, "default", daemon=lambda: True)[self.urn, 22165]
            self.assertEqual(publisher.address, "172.18.0.3")

    def test_typed_wire_proves_local_origin_and_approved_numeric_vip_without_exposing_either(self):
        expected = {"identity": self.node, "aliases": {(self.host, self.public): (self.address, self.local)}}
        self.assertEqual(self.native(), expected)
        inventory = Mock(return_value={(self.urn, self.host, self.public, self.address, self.local, self.owned_id)})
        dial = Mock(return_value=True)
        result = TAILSCALE.tailscale_routes(ROOT, "default", probes=self.probes, request=self.request,
                                           tcp_inventory=inventory, connect=dial)
        self.assertEqual(result, {"version": 1, "apps": {}, "tcpEndpoints": {self.urn: [
            {"protocol": "tcp", "host": self.host, "port": self.public}]}})
        inventory.assert_called_once_with(ROOT, "default", expected)
        self.assertEqual([call.args for call in dial.call_args_list], [("127.0.0.1", self.local), (self.address, self.public)])
        self.assertTrue(all(payload is None for _, payload, _ in self.fixture.calls))
        self.fixture.data["Self"]["CapMap"].clear()
        self.assertEqual(TAILSCALE.tailscale_routes(ROOT, "default", probes=self.probes, request=self.request,
                                                 tcp_inventory=inventory, connect=dial), {"version": 1, "apps": {}})

    def test_wrong_port_type_tls_web_tun_funnel_and_foreground_are_unqualified(self):
        original_config = copy.deepcopy(self.fixture.config)
        wrong = (
            ("udp", lambda: self.details["Ports"][0].update({"Proto": 17})),
            ("unspecified-protocol", lambda: self.details["Ports"][0].pop("Proto")),
            ("different-vip", lambda: self.details.update({"Addrs": ["100.100.101.101"]})),
            ("ambiguous-vip", lambda: self.fixture.data["Self"]["CapMap"]["service-host"][0].update({"svc:other": [self.address]})),
            ("tun", lambda: self.forward.update({"Tun": True})),
            ("tls", lambda: self.forward["TCP"][str(self.public)].update({"TerminateTLS": self.host})),
            ("proxy-protocol", lambda: self.forward["TCP"][str(self.public)].update({"ProxyProtocol": 1})),
            ("non-loopback", lambda: self.forward["TCP"][str(self.public)].update({"TCPForward": "192.168.1.6:902"})),
            ("web", lambda: self.forward.update({"Web": {f"{self.host}:{self.public}": {}}})),
            ("funnel", lambda: self.fixture.config.update({"AllowFunnel": {f"{self.host}:{self.public}": True}})),
            ("foreground", lambda: self.fixture.config.update({"Foreground": {"session": {"Services": {self.service: {}}}}})),
            ("unadvertised", lambda: self.advertise.clear()),
        )
        for label, change in wrong:
            with self.subTest(label=label):
                self.fixture.config = copy.deepcopy(original_config)
                self.forward = self.fixture.config["Services"][self.service]
                self.details.update({"Addrs": [self.address], "Ports": [{"Proto": 6, "Ports": {"First": self.public, "Last": self.public}}]})
                self.fixture.data["Self"]["CapMap"] = {"service-host": [{self.service: [self.address]}]}
                self.advertise[:] = [self.service]
                change()
                self.assertEqual(self.native(), {})

    def test_port_can_match_explicit_tcp_range_but_not_an_adjacent_port(self):
        available = self.details["Ports"][0]["Ports"]
        available.update({"First": self.public - 1, "Last": self.public + 1})
        self.assertEqual(self.native()["aliases"], {(self.host, self.public): (self.address, self.local)})
        available["First"] = self.public + 1
        self.assertEqual(self.native(), {})

    def test_compose_tcp_must_be_literal_declared_and_no_web_interface(self):
        manifest = """x-runtipi:
  schema_version: 2
services:
  broker:
    image: broker
    ports:
      - "127.0.0.1:902:1883/tcp"
      - target: 1884
        published: "903"
        host_ip: 127.0.0.1
        protocol: tcp
      - "904:1885/udp"
      - "905:1886"
      - "906:${PORT}/tcp"
      - target: 1887
        published: "907"
        host_ip: 127.0.0.1
"""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            installs = root / "apps"
            package = installs / "store" / "broker"
            package.mkdir(parents=True)
            config, compose = package / "config.json", package / "docker-compose.yml"
            config.write_text('{"available":true,"no_gui":true}')
            compose.write_text(manifest)
            lookup = lambda: TAILSCALE.installed_app_port_declarations(root, str(installs), self.urn)
            self.assertEqual(lookup(), {("broker", 902, 1883), ("broker", 903, 1884), ("broker", 905, 1886), ("broker", 907, 1887)})
            compose.write_text(manifest.replace("schema_version: 2", "schema_version: 2\n  overrides: []"))
            self.assertEqual(lookup(), set())
            compose.unlink()
            (package / "docker-compose.json").write_text(json.dumps({"services": [{"name": "broker", "addPorts": [
                {"hostPort": 902, "containerPort": 1883, "tcp": True, "udp": True},
                {"hostPort": 904, "containerPort": 1885, "udp": True},
                {"hostPort": 905, "containerPort": 1886},
                {"hostPort": 906, "containerPort": 1887, "udp": "true"},
            ]}]}))
            self.assertEqual(lookup(), {("broker", 902, 1883), ("broker", 905, 1886)})
            config.write_text('{"available":true,"no_gui":false}')
            self.assertEqual(lookup(), set())

    def test_owner_requires_exact_dedicated_alias_compose_port_and_current_safe_docker_publication(self):
        core = {"app_root": str(ROOT / "apps"),
                "networks": {TAILSCALE.MAIN_BRIDGE: {"NetworkID": self.network, "IPAddress": "172.18.0.2"}}}
        app = {"id": self.owned_id,
               "labels": {"com.docker.compose.service": "broker"},
               "networks": {TAILSCALE.MAIN_BRIDGE: {"NetworkID": self.network, "IPAddress": "172.18.0.4"}},
               "ports": {f"{self.container_port}/tcp": [{"HostPort": str(self.local), "HostIp": "127.0.0.1"}]}}
        owned = [(self.urn, app)]
        native = self.native()
        with patch.object(TAILSCALE, "docker_read", return_value=b'"unix:///run/docker.sock"'), \
                patch.object(TAILSCALE, "owned_app_containers", return_value=(core, owned)), \
                patch.object(TAILSCALE, "docker_nat_bridge", return_value=True), \
                patch.object(TAILSCALE, "ingress_protected_port_end", return_value=1024) as upper, \
                patch.object(TAILSCALE, "installed_app_port_declarations", return_value={("broker", self.local, self.container_port)}):
            lookup = lambda: TAILSCALE.installed_tcp_candidates(ROOT, "default", native, daemon=lambda: True)
            self.assertEqual(lookup(), {(self.urn, self.host, self.public, self.address, self.local, self.owned_id)})
            owned.append(("other:store", {**app, "id": "d" * 64}))
            self.assertEqual(lookup(), set())
            owned.pop()
            native["identity"] = (HOST, "another-node", True)
            self.assertEqual(lookup(), set())
            native["identity"] = self.node
            upper.return_value = self.local
            self.assertEqual(lookup(), set())
            upper.return_value = 1024
            app["ports"][f"{self.container_port}/tcp"][0]["HostIp"] = "0.0.0.0"
            self.assertEqual(lookup(), set())
            app["ports"][f"{self.container_port}/tcp"][0]["HostIp"] = "127.0.0.1"
            app["ports"][f"{self.container_port}/udp"] = app["ports"].pop(f"{self.container_port}/tcp")
            self.assertEqual(lookup(), set())

    def test_tcp_socket_is_numeric_bound_to_native_interface_and_sends_no_payload(self):
        sock = Mock()
        resource = Mock()
        resource.__enter__ = Mock(return_value=sock)
        resource.__exit__ = Mock(return_value=None)
        with patch.object(TAILSCALE.socket, "socket", return_value=resource), \
                patch.object(TAILSCALE.socket, "SO_BINDTODEVICE", 25, create=True):
            self.assertTrue(TAILSCALE.tcp_handshake(self.address, self.public))
            sock.setsockopt.assert_called_once_with(TAILSCALE.socket.SOL_SOCKET, 25, b"tailscale0\0")
            sock.connect.assert_called_once_with((self.address, self.public))
            self.assertFalse(TAILSCALE.tcp_handshake("192.168.1.6", self.public))
            self.assertEqual(sock.connect.call_count, 1)
            sock.send.assert_not_called()
            sock.sendall.assert_not_called()
            sock.recv.assert_not_called()

    def test_actual_loopback_application_receives_only_connection_and_close(self):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            listener.settimeout(1)
            self.assertTrue(TAILSCALE.tcp_handshake("127.0.0.1", listener.getsockname()[1]))
            client, address = listener.accept()
            self.assertEqual(address[0], "127.0.0.1")
            with client:
                client.settimeout(1)
                self.assertEqual(client.recv(1), b"")


if __name__ == "__main__":
    unittest.main()
