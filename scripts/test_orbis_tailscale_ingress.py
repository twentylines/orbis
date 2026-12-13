import copy
import importlib.util
import json
import os
import subprocess
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import Mock, patch


SOURCE = Path(__file__).with_name("orbis-host-discovery.py")
SPEC = importlib.util.spec_from_file_location("orbis_tailscale_ingress", SOURCE)
INGRESS = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(INGRESS)
PORTS = (762, 974, 954)
IDENTIFIER = "a" * 64
IMAGE_ID = "sha256:" + "b" * 64
TRANSACTION = "c" * 32


def container(root, transaction=TRANSACTION, *, running=False):
    return {"Id": IDENTIFIER, "Name": "/" + INGRESS.ingress_container_name(root), "Image": IMAGE_ID,
            "State": {"Running": running, "Paused": False, "Restarting": False,
                      "Status": "running" if running else "created", "Pid": 42},
            "Path": INGRESS.INGRESS_BINARY, "Args": list(INGRESS.INGRESS_ARGUMENTS),
            "Config": {"Cmd": list(INGRESS.INGRESS_ARGUMENTS), "Entrypoint": [INGRESS.INGRESS_BINARY], "Image": INGRESS.INGRESS_IMAGE,
                       "User": "0:0", "Tty": False, "OpenStdin": False, "Env": ["PATH=/usr/local/bin:/usr/bin:/bin"],
                       "Labels": INGRESS.ingress_owner_labels(root, transaction)},
            "HostConfig": {"NetworkMode": "host", "ReadonlyRootfs": True, "Privileged": False,
                           "IpcMode": "private", "PidMode": "", "UTSMode": "", "CapDrop": ["ALL"],
                           "CapAdd": ["NET_BIND_SERVICE"], "SecurityOpt": ["no-new-privileges=true"],
                           "RestartPolicy": {"Name": "unless-stopped", "MaximumRetryCount": 0},
                           "PublishAllPorts": False, "LogConfig": {"Type": "json-file", "Config": {"max-size": "1m", "max-file": "2"}},
                           "Mounts": [{"Type": "bind", "Source": INGRESS.ingress_mount_source(root), "Target": INGRESS.INGRESS_CONTAINER_DIRECTORY,
                                       "ReadOnly": True, "BindOptions": {"NonRecursive": True}}]},
            "Mounts": [{"Type": "bind", "Source": INGRESS.ingress_mount_source(root), "Destination": INGRESS.INGRESS_CONTAINER_DIRECTORY,
                        "RW": False, "Propagation": "rprivate"}]}


class GatewayTests(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.addCleanup(self.folder.cleanup)
        self.root = Path(self.folder.name)
        (self.root / "traefik").mkdir()
        self.data = None
        self.commands = []
        self.reservations = []
        self.result = INGRESS.DedicatedGateway(IDENTIFIER, *PORTS)

        def docker(*arguments, timeout=3):
            self.commands.append(arguments)
            if arguments[:3] == ("image", "inspect", INGRESS.INGRESS_IMAGE):
                return IMAGE_ID + "\n"
            if arguments[:2] == ("image", "inspect") and arguments[2] in INGRESS.INGRESS_PREDECESSORS:
                return "sha256:" + "d" * 64 + "\n"
            if arguments[:2] == ("container", "create"):
                label = next(argument for argument in arguments if argument.startswith(INGRESS.INGRESS_LABEL_PREFIX + "transaction="))
                self.data = container(self.root, label.partition("=")[2])
                return IDENTIFIER
            if arguments == ("container", "start", IDENTIFIER):
                self.data["State"].update({"Status": "running", "Running": True})
                return IDENTIFIER
            if arguments == ("container", "rm", "--force", IDENTIFIER):
                self.data = None
                return IDENTIFIER
            raise AssertionError(arguments)

        @contextmanager
        def reserve(upper, previous=None):
            self.reservations.append((upper, previous))
            yield previous or PORTS

        def patcher(attr, **args):
            instance = patch.object(INGRESS, attr, **args)
            value = instance.start()
            self.addCleanup(instance.stop)
            return value

        patcher("ingress_docker", side_effect=docker)
        patcher("INGRESS_STATE_DIRECTORY", new=self.root / "owned-state")
        patcher("ingress_local_authority", return_value=True)
        patcher("ingress_protected_port_end", return_value=1024)
        patcher("ingress_named_container", side_effect=lambda _root: self.data)
        patcher("ingress_reserved_ports", side_effect=reserve)
        patcher("ingress_running_listeners", return_value=True)
        patcher("ingress_api_agrees", return_value=True)
        # Test the production permission shape on macOS as a regular developer.
        original = os.fstat

        def root_owned(descriptor):
            details = original(descriptor)
            fields = list(details)
            fields[4:6] = (0, 0)
            return os.stat_result(fields)

        instance = patch.object(INGRESS.os, "fstat", side_effect=root_owned)
        instance.start()
        self.addCleanup(instance.stop)

    def test_existing_observation_has_no_docker_or_filesystem_mutations(self):
        self.assertIsNone(INGRESS.DedicatedIngress.inspect(self.root, "default"))
        self.assertEqual(self.commands, [])
        self.assertFalse(Path(INGRESS.ingress_mount_source(self.root)).exists())

    def test_setup_isolated_container_inserts_exact_bind_and_retains_saved_ports(self):
        unrelated = self.root / "traefik" / "public.yml"
        unrelated.write_text("unrelated: true\n")
        unrelated.parent.chmod(0o777)  # Stock upgrades can retain this writable directory.
        self.assertEqual(INGRESS.DedicatedIngress.ensure(self.root, "default"), self.result)
        creates = [command for command in self.commands if command[:2] == ("container", "create")]
        self.assertEqual(len(creates), 1)
        create = creates[0]
        for option, value in {"--network": "host", "--cap-drop": "ALL", "--cap-add": "NET_BIND_SERVICE",
                              "--user": "0:0", "--restart": "unless-stopped", "--security-opt": "no-new-privileges=true"}.items():
            self.assertEqual(create[create.index(option) + 1], value)
        self.assertIn("--read-only", create)
        self.assertEqual(create.count("--mount"), 1)
        self.assertNotIn("--publish", create)
        self.assertNotIn("docker.sock", " ".join(create))
        self.assertEqual(create[-2:], (INGRESS.INGRESS_IMAGE, INGRESS.INGRESS_ARGUMENTS[0]))
        leaf = Path(INGRESS.ingress_mount_source(self.root))
        self.assertEqual(leaf.parent, self.root / "owned-state")
        config = leaf / INGRESS.INGRESS_STATIC
        self.assertEqual(config.read_bytes(), INGRESS.ingress_static_bytes(PORTS))
        self.assertEqual(config.stat().st_mode & 0o777, 0o600)
        self.assertEqual(leaf.stat().st_mode & 0o777, 0o700)
        self.assertEqual((leaf / INGRESS.INGRESS_DYNAMIC).stat().st_mode & 0o777, 0o700)
        self.assertEqual(unrelated.read_text(), "unrelated: true\n")
        generation = config.stat().st_ino
        self.commands.clear()
        self.assertEqual(INGRESS.DedicatedIngress.inspect(self.root, "default"), self.result)
        self.assertEqual(INGRESS.DedicatedIngress.ensure(self.root, "default"), self.result)
        self.assertTrue(all(command[:2] == ("image", "inspect") for command in self.commands))
        self.assertEqual(config.stat().st_ino, generation)
        self.data = None  # A deleted managed container may be recreated at the same addresses.
        self.assertEqual(INGRESS.DedicatedIngress.ensure(self.root, "default"), self.result)
        self.assertEqual(self.reservations, [(1024, None), (1024, PORTS)])
        self.assertEqual(config.stat().st_ino, generation)

    def test_foreign_container_is_preserved_and_refused_before_creating_files(self):
        self.data = container(self.root)
        self.data["Config"]["Labels"].clear()
        self.assertIsNone(INGRESS.ingress_ensure(self.root, "default"))
        self.assertEqual(self.commands, [])
        self.assertFalse(Path(INGRESS.ingress_mount_source(self.root)).exists())
        self.assertIsNotNone(self.data)

    def test_rollback_only_removes_the_exact_new_container(self):
        with patch.object(INGRESS, "ingress_await_live", return_value=None):
            self.assertIsNone(INGRESS.ingress_ensure(self.root, "default"))
        self.assertIn(("container", "rm", "--force", IDENTIFIER), self.commands)
        self.assertIsNone(self.data)
        self.assertEqual((Path(INGRESS.ingress_mount_source(self.root)) / INGRESS.INGRESS_STATIC).read_bytes(), INGRESS.ingress_static_bytes(PORTS))
        self.data = container(self.root)
        self.commands.clear()
        with patch.object(INGRESS, "ingress_await_live", return_value=None):
            self.assertIsNone(INGRESS.ingress_ensure(self.root, "default"))
        self.assertIn(("container", "start", IDENTIFIER), self.commands)
        self.assertFalse(any(command[:2] == ("container", "rm") for command in self.commands))

    def test_create_timeout_checks_exact_transaction_before_rollback(self):
        original = INGRESS.ingress_docker.side_effect

        def timed_out(*args, **kwargs):
            result = original(*args, **kwargs)
            if args[:2] == ("container", "create"):
                self.data["Config"]["Labels"] = INGRESS.ingress_owner_labels(self.root, TRANSACTION)
                raise subprocess.TimeoutExpired("docker", 120)
            return result

        with patch.object(INGRESS.ingress_docker, "side_effect", timed_out):
            self.assertIsNone(INGRESS.ingress_ensure(self.root, "default"))
        self.assertIsNotNone(self.data)
        self.assertFalse(any(command[:2] == ("container", "rm") for command in self.commands))

    def test_malformed_allocation_or_unsafe_host_sysctl_preserves_current_container(self):
        self.assertEqual(INGRESS.ingress_ensure(self.root, "default"), self.result)
        config = Path(INGRESS.ingress_mount_source(self.root)) / INGRESS.INGRESS_STATIC
        state = self.data
        self.commands.clear()
        with patch.object(INGRESS, "ingress_protected_port_end", return_value=900):
            self.assertIsNone(INGRESS.ingress_inspect(self.root, "default"))
            self.assertIsNone(INGRESS.ingress_ensure(self.root, "default"))
        self.assertIs(state, self.data)
        config.write_text('{"entryPoints":{"web":{"address":"0.0.0.0:80"}}}')
        self.assertIsNone(INGRESS.ingress_inspect(self.root, "default"))
        self.assertIsNone(INGRESS.ingress_ensure(self.root, "default"))
        self.assertTrue(all(command[:2] == ("image", "inspect") for command in self.commands))

    def test_static_proof_refuses_open_network_or_extra_permissions(self):
        good = container(self.root)
        self.assertTrue(INGRESS.ingress_owned_container(self.root, good))
        for key, value in {"NetworkMode": "bridge", "PortBindings": {"80/tcp": []}, "CapAdd": ["NET_ADMIN"],
                           "Privileged": True, "PidMode": "host", "SecurityOpt": [], "ReadonlyRootfs": False}.items():
            with self.subTest(key=key):
                other = copy.deepcopy(good)
                other["HostConfig"][key] = value
                self.assertFalse(INGRESS.ingress_owned_container(self.root, other))
        other = copy.deepcopy(good)
        other["Mounts"].append({"Destination": "/var/run/docker.sock"})
        self.assertFalse(INGRESS.ingress_owned_container(self.root, other))

    def test_existing_exact_predecessor_is_verified_without_replacing_the_gateway(self):
        self.assertEqual(INGRESS.ingress_ensure(self.root, "default"), self.result)
        predecessor, = INGRESS.INGRESS_PREDECESSORS
        self.data["Config"]["Image"] = predecessor
        self.data["Image"] = "sha256:" + "d" * 64
        self.commands.clear()
        self.assertEqual(INGRESS.ingress_ensure(self.root, "default"), self.result)
        self.assertTrue(self.commands)
        self.assertTrue(all(command[:3] == ("image", "inspect", predecessor) for command in self.commands))
        self.assertFalse(INGRESS.ingress_owned_container(self.root, self.data, transaction="0" * 32))
        self.data["Image"] = IMAGE_ID
        self.assertIsNone(INGRESS.ingress_inspect(self.root, "default"))
        self.data["Config"]["Image"] = "traefik@sha256:" + "e" * 64
        self.assertIsNone(INGRESS.ingress_inspect(self.root, "default"))

    def test_custom_dynamic_file_or_symlink_cannot_gain_the_gateway(self):
        self.assertEqual(INGRESS.ingress_ensure(self.root, "default"), self.result)
        folder = Path(INGRESS.ingress_mount_source(self.root)) / INGRESS.INGRESS_DYNAMIC
        custom = folder / "custom.yml"
        custom.write_text("unrelated: true\n")
        self.assertIsNone(INGRESS.ingress_inspect(self.root, "default"))
        self.assertIsNone(INGRESS.ingress_ensure(self.root, "default"))
        self.assertTrue(custom.exists())
        custom.unlink()
        (folder / "orbis-tailnet.yml").symlink_to("/dev/null")
        self.assertIsNone(INGRESS.ingress_inspect(self.root, "default"))

    def test_exact_kernel_socket_table_rejects_nonloopback_ports_and_foreign_owner(self):
        def table(owned_addresses):
            lines = ["header"]
            for index, (addr, port, inode) in enumerate(owned_addresses):
                lines.append(f"{index}: {addr}:{port:04X} 00000000:0000 0A 00000000:00000000 00:00000000 00000000 0 0 {inode}")
            return "\n".join(lines)

        rows = [("0100007F", port, str(index)) for index, port in enumerate(PORTS, 1)]
        with patch.object(INGRESS, "ingress_proc_text", side_effect=lambda path, _: table(rows) if path.name == "tcp" else "header"):
            self.assertTrue(INGRESS.ingress_exact_listeners(Path("/proc/example/net"), {"1", "2", "3"}, PORTS))
            self.assertFalse(INGRESS.ingress_exact_listeners(Path("/proc/example/net"), {"1", "2"}, PORTS))
            rows.append(("00000000", PORTS[1], "99"))
            self.assertFalse(INGRESS.ingress_exact_listeners(Path("/proc/example/net"), {"1", "2", "3"}, PORTS))
            rows.pop()
            rows[0] = ("00000000", PORTS[0], "1")
            self.assertFalse(INGRESS.ingress_exact_listeners(Path("/proc/example/net"), {"1", "2", "3"}, PORTS))

    def test_runtime_api_matches_only_the_expected_three_named_entrypoints(self):
        payload = [{"name": name, "address": f"127.0.0.1:{port}"} for name, port in zip(INGRESS.INGRESS_ENTRYPOINTS, PORTS)]
        response = Mock(status=200)
        response.read.side_effect = lambda _: json.dumps(payload).encode()
        connection = Mock()
        connection.getresponse.return_value = response

        @contextmanager
        def response_context():
            yield response

        connection.getresponse.side_effect = response_context
        api_agrees = INGRESS.ingress_api_agrees
        # Bypass the setUp stub by loading the original method from its spec.
        original = importlib.util.module_from_spec(SPEC)
        SPEC.loader.exec_module(original)
        self.assertIsInstance(api_agrees, Mock)
        with patch.object(original.http.client, "HTTPConnection", return_value=connection):
            self.assertTrue(original.ingress_api_agrees(PORTS))
            payload[0]["address"] = f"0.0.0.0:{PORTS[0]}"
            self.assertFalse(original.ingress_api_agrees(PORTS))

    def test_attests_only_an_established_flow_owned_by_the_verified_gateway(self):
        source = {"source": "172.20.1.1", "sourcePort": 53781, "destination": "172.20.1.2", "destinationPort": 3000}
        kernel_row = "0: 010114AC:D215 020114AC:0BB8 01 0:0 0:0 0 0 0 404"
        directory = Path("/proc/140/net")
        gateway = INGRESS.DedicatedGateway("b" * 64, *PORTS)
        process = (directory.parent, {"404"})
        state = {"Id": gateway.id, "State": {"Pid": 140, "Running": True}}
        with (patch.object(INGRESS, "owned_core_container", return_value=({"id": "a" * 64}, None)),
              patch.object(INGRESS, "private_controller_address", return_value=source["destination"]),
              patch.object(INGRESS, "ingress_inspect", return_value=gateway),
              patch.object(INGRESS, "ingress_named_container", return_value=state),
              patch.object(INGRESS, "ingress_owned_container", return_value=True),
              patch.object(INGRESS, "ingress_process_sockets", return_value=process) as descriptors,
              patch.object(INGRESS, "ingress_proc_text", return_value=f"header\n{kernel_row}") as kernel):
            self.assertTrue(INGRESS.ingress_attest_connection(self.root, "default", source))
            self.assertFalse(INGRESS.ingress_attest_connection(self.root, "default", {**source, "sourcePort": 53782}))
            self.assertFalse(INGRESS.ingress_attest_connection(self.root, "default", {**source, "destinationPort": 443}))
            self.assertFalse(INGRESS.ingress_attest_connection(self.root, "default", {**source, "destination": "172.20.1.3"}))
            kernel.return_value = f"header\n{kernel_row}\n{kernel_row}"
            self.assertFalse(INGRESS.ingress_attest_connection(self.root, "default", source))
            kernel.return_value = f"header\n{kernel_row.replace(' 01 ', ' 06 ')}"
            self.assertFalse(INGRESS.ingress_attest_connection(self.root, "default", source))
            kernel.return_value = f"header\n{kernel_row}"
            descriptors.side_effect = [process, (directory.parent, {"405"})]
            self.assertFalse(INGRESS.ingress_attest_connection(self.root, "default", source))


if __name__ == "__main__":
    unittest.main()
