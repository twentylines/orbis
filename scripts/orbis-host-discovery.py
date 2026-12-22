"""Discover nearby LAN hints and verify native private-access endpoints."""

import errno
import ctypes
import fcntl
import hashlib
import http.client
import ipaddress
import json
import os
import re
import secrets
import select
import selectors
import shutil
import socket
import struct
import subprocess
import stat
import sys
import threading
import time
import tempfile
from collections import defaultdict, namedtuple
from concurrent.futures import ThreadPoolExecutor, wait
from contextlib import ExitStack, contextmanager
from pathlib import Path
from datetime import datetime, timezone
from typing import NamedTuple
from urllib.parse import parse_qs, urljoin, urlsplit, urlunsplit

GROUP, PORT = "224.0.0.251", 5353
SERVICE = "_orbis._tcp.local"
PACKET_LIMIT, RECORD_LIMIT, CANDIDATE_LIMIT = 1232, 32, 16
IP_PKTINFO, IP_RECVTTL = 8, 12
PRIVATE = tuple(ipaddress.ip_network(value) for value in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
ULA = ipaddress.IPv6Network("fc00::/7")


def private_ip(value):
    try:
        address = ipaddress.IPv4Address(value)
        return any(address in block for block in PRIVATE)
    except (ValueError, TypeError):
        return False


def secure_origin(value):
    if not isinstance(value, str) or not 1 <= len(value.encode("utf-8")) <= 240 or not value.isascii() or any(ord(c) < 33 for c in value):
        raise ValueError("Enter a complete private HTTPS origin")
    try:
        url = urlsplit(value)
        port = url.port if url.port is not None else 443
        host = url.hostname
        if url.scheme != "https" or not host or url.username or url.password or url.path not in ("", "/") or url.query or url.fragment:
            raise ValueError()
        if not 1 <= port <= 65535 or not re.fullmatch(r"[a-zA-Z0-9.-]{1,200}", host):
            raise ValueError()
        try:
            if not private_ip(str(ipaddress.ip_address(host))):
                raise ValueError()
        except ValueError:
            if re.fullmatch(r"[0-9.]+", host) or "." not in host or host.startswith(".") or host.endswith(".") or ".." in host:
                raise ValueError()
        return f"https://{host.lower()}" + (f":{port}" if port != 443 else ""), port
    except (ValueError, TypeError):
        raise ValueError("Use a private HTTPS origin without credentials, path, query or fragment") from None


def eligible_interfaces(rows):
    if not isinstance(rows, list) or len(rows) > 64:
        raise ValueError("Interface inventory exceeded its limit")
    result = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        name, index, flags = row.get("ifname"), row.get("ifindex"), row.get("flags", [])
        if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,15}", name) or type(index) is not int or index <= 0:
            continue
        if re.match(r"^(lo$|docker|veth|br-|virbr|tun|tap|wg|tailscale)", name) or row.get("link_type") != "ether":
            continue
        if not isinstance(flags, list) or not {"UP", "MULTICAST"}.issubset(flags) or "POINTOPOINT" in flags:
            continue
        link = row.get("linkinfo") or {}
        if not isinstance(link, dict) or link.get("info_kind") not in (None, "vlan", "bond"):
            continue
        addresses = row.get("addr_info", [])
        if not isinstance(addresses, list) or len(addresses) > 32:
            continue
        ipv4 = [item for item in addresses if isinstance(item, dict) and item.get("family") == "inet"]
        if len(ipv4) != 1 or not private_ip(ipv4[0].get("local")):
            continue
        prefix = ipv4[0].get("prefixlen")
        if type(prefix) is not int or not 8 <= prefix <= 30:
            continue
        interface = ipaddress.IPv4Interface(f"{ipv4[0]['local']}/{prefix}")
        if not any(interface.network.subnet_of(block) for block in PRIVATE) or interface.ip in (interface.network.network_address, interface.network.broadcast_address):
            continue
        result.append({"id": name, "index": index, "address": str(interface.ip), "prefixLength": prefix})
    return result[:32]


def preferred_interface(rows, routes):
    if len(rows) == 1:
        return rows[0]["id"]
    if not isinstance(routes, list) or len(routes) > 64:
        return None
    choices = []
    for route in routes:
        if not isinstance(route, dict):
            return None
        if route.get("dst") != "default" or route.get("table", "main") not in ("main", 254):
            continue
        metric = route.get("metric", 0)
        if type(metric) is not int or not 0 <= metric <= 2147483647:
            return None
        selected = next((item for item in rows if item["id"] == route.get("dev")), None)
        device = None
        if route.get("type", "unicast") == "unicast" and "multipath" not in route and "nexthops" not in route and selected is not None and private_ip(route.get("gateway")):
            network = ipaddress.IPv4Network(f"{selected['address']}/{selected['prefixLength']}", strict=False)
            gateway = ipaddress.IPv4Address(route["gateway"])
            if gateway in network and gateway not in (network.network_address, network.broadcast_address, ipaddress.IPv4Address(selected["address"])):
                device = selected["id"]
        # Retain uncertain defaults so a higher-metric backup cannot become preferred.
        choices.append((metric, device))
    if not choices:
        return None
    best = min(metric for metric, _ in choices)
    devices = {name for metric, name in choices if metric == best}
    return next(iter(devices)) if len(devices) == 1 else None


def interfaces():
    if sys.platform != "linux" or not hasattr(socket, "SO_BINDTODEVICE"):
        raise ValueError("Nearby discovery requires the Linux host service; enter an address manually")
    completed = subprocess.run(["ip", "-j", "-d", "-4", "address", "show"], capture_output=True, check=False, timeout=2)
    if completed.returncode or len(completed.stdout) > 64 * 1024:
        raise ValueError("Private LAN interfaces are unavailable; enter an address manually")
    rows = eligible_interfaces(json.loads(completed.stdout))
    routes = []
    if len(rows) > 1:
        try:
            route = subprocess.run(["ip", "-j", "-4", "route", "show", "table", "main", "default"], capture_output=True, check=False, timeout=2)
            if route.returncode == 0 and len(route.stdout) <= 64 * 1024:
                routes = json.loads(route.stdout)
        except (OSError, ValueError, subprocess.SubprocessError):
            pass
    preferred = preferred_interface(rows, routes)
    return [{**item, "preferred": item["id"] == preferred} for item in rows]


def select_interface(name, rows=None):
    if not isinstance(name, str):
        raise ValueError("Choose one private LAN interface")
    found = next((item for item in (interfaces() if rows is None else rows) if item["id"] == name), None)
    if found is None:
        raise ValueError("The selected private LAN interface is unavailable")
    return found


def encode_name(value):
    labels = value.rstrip(".").split(".")
    if any(not label or len(label.encode("ascii")) > 63 for label in labels):
        raise ValueError("Invalid DNS name")
    encoded = b"".join(bytes([len(label)]) + label.encode("ascii") for label in labels) + b"\0"
    if len(encoded) > 255:
        raise ValueError("DNS name exceeds limit")
    return encoded


def decode_name(data, offset):
    labels, visited, end, expanded = [], set(), None, 1
    for _ in range(128):
        if not 0 <= offset < len(data) or offset in visited:
            raise ValueError("Invalid DNS name pointer")
        visited.add(offset)
        length = data[offset]
        if length & 0xC0 == 0xC0:
            if offset + 1 >= len(data):
                raise ValueError("Truncated DNS pointer")
            pointer = ((length & 63) << 8) | data[offset + 1]
            if pointer >= offset or len(visited) > 16:
                raise ValueError("Invalid DNS pointer chain")
            if end is None:
                end = offset + 2
            offset = pointer
            continue
        if length & 0xC0 or length > 63:
            raise ValueError("Invalid DNS label")
        offset += 1
        if not length:
            return ".".join(labels).lower(), end if end is not None else offset
        if offset + length > len(data):
            raise ValueError("Truncated DNS label")
        label = data[offset:offset + length].decode("ascii")
        if any(ord(c) < 33 or c in ".\\" for c in label):
            raise ValueError("Invalid DNS label text")
        labels.append(label)
        expanded += length + 1
        if expanded > 255:
            raise ValueError("Expanded DNS name exceeds limit")
        offset += length
    raise ValueError("DNS name exceeds work limit")


def parse_packet(data):
    if not 12 <= len(data) <= PACKET_LIMIT:
        raise ValueError("DNS packet length exceeds limit")
    identifier, flags, questions, answers, authorities, additional = struct.unpack_from("!6H", data)
    if questions > 4 or answers + authorities + additional > RECORD_LIMIT or flags & 0x7A0F:
        raise ValueError("Unsupported DNS packet")
    position, query, records = 12, [], []
    for _ in range(questions):
        name, position = decode_name(data, position)
        if position + 4 > len(data):
            raise ValueError("Truncated DNS question")
        kind, klass = struct.unpack_from("!HH", data, position)
        position += 4
        query.append((name, kind, klass & 0x7FFF))
    for _ in range(answers + authorities + additional):
        name, position = decode_name(data, position)
        if position + 10 > len(data):
            raise ValueError("Truncated DNS record")
        kind, klass, ttl, length = struct.unpack_from("!HHIH", data, position)
        position += 10
        end, value = position + length, None
        if end > len(data):
            raise ValueError("Truncated DNS record data")
        if kind == 12:
            value, consumed = decode_name(data, position)
            if consumed != end:
                raise ValueError("Invalid PTR length")
        elif kind == 33:
            if length < 7:
                raise ValueError("Truncated SRV")
            priority, weight, port = struct.unpack_from("!HHH", data, position)
            target, consumed = decode_name(data, position + 6)
            if consumed != end or priority or weight or not port:
                raise ValueError("Unsupported SRV")
            value = (target, port)
        elif kind == 1:
            if length != 4:
                raise ValueError("Invalid IPv4 record")
            value = socket.inet_ntoa(data[position:end])
        elif kind == 16:
            if length > 512:
                raise ValueError("TXT exceeds limit")
            value, cursor = {}, position
            while cursor < end:
                size = data[cursor]
                cursor += 1
                if not size or cursor + size > end or len(value) >= 8:
                    raise ValueError("Invalid TXT length")
                text = data[cursor:cursor + size].decode("ascii")
                key, separator, item = text.partition("=")
                if not separator or key in value or any(ord(c) < 32 or ord(c) == 127 for c in text):
                    raise ValueError("Invalid TXT field")
                value[key] = item
                cursor += size
        records.append((name, kind, klass & 0x7FFF, ttl, value))
        position = end
    if position != len(data):
        raise ValueError("Unexpected trailing DNS data")
    return identifier, flags, query, records


def query_packet(identifier):
    return struct.pack("!6H", identifier, 0, 1, 0, 0, 0) + encode_name(SERVICE) + struct.pack("!HH", 12, 1)


def response_packet(identifier, ephemeral, origin, address, ttl=10, legacy=True, hint_port=None):
    if hint_port is None:
        origin, port = secure_origin(origin)
        txt = ["product=orbis", "proto=1", f"origin={origin}", f"id={ephemeral}"]
    else:
        if origin is not None or type(hint_port) is not int or not 1 <= hint_port <= 65535:
            raise ValueError("Invalid address hint port")
        port = hint_port
        txt = ["product=orbis", "proto=2", f"id={ephemeral}"]
    if not re.fullmatch(r"[0-9a-f]{32}", ephemeral) or not private_ip(address):
        raise ValueError("Invalid discovery advertisement")
    instance, host = f"orbis-{ephemeral}.{SERVICE}", f"orbis-{ephemeral}.local"
    text = b"".join(bytes([len(item)]) + item.encode("ascii") for item in txt)
    values = [(SERVICE, 12, encode_name(instance)), (instance, 33, struct.pack("!HHH", 0, 0, port) + encode_name(host)), (instance, 16, text), (host, 1, socket.inet_aton(address))]
    question = encode_name(SERVICE) + struct.pack("!HH", 12, 1) if legacy else b""
    records = b"".join(encode_name(name) + struct.pack("!HHIH", kind, 1, ttl, len(value)) + value for name, kind, value in values)
    packet = struct.pack("!6H", identifier if legacy else 0, 0x8400, 1 if legacy else 0, 1, 0, 3) + question + records
    if len(packet) > PACKET_LIMIT:
        raise ValueError("Advertisement exceeds packet limit")
    return packet


def candidate(data, identifier, source):
    response_id, flags, questions, records = parse_packet(data)
    if response_id != identifier or not flags & 0x8000 or questions != [(SERVICE, 12, 1)]:
        return None
    pointers = [row for row in records if row[:3] == (SERVICE, 12, 1) and row[3] > 0]
    ptr = pointers[0][4] if len(pointers) == 1 else None
    if not isinstance(ptr, str) or not re.fullmatch(r"orbis-[0-9a-f]{32}\." + re.escape(SERVICE), ptr):
        return None
    srv = [row for row in records if row[:3] == (ptr, 33, 1) and row[3] > 0]
    txt = [row for row in records if row[:3] == (ptr, 16, 1) and row[3] > 0]
    if len(srv) != 1 or len(txt) != 1:
        return None
    fields = txt[0][4]
    hint = fields.get("proto") == "2"
    expected = {"product", "proto", "id"} if hint else {"product", "proto", "origin", "id"}
    if set(fields) != expected or fields["product"] != "orbis" or fields["proto"] not in ("1", "2") or ptr.split(".")[0] != "orbis-" + fields["id"]:
        return None
    host, advertised_port = srv[0][4]
    origin, port = (None, advertised_port) if hint else secure_origin(fields["origin"])
    addresses = [row for row in records if row[:3] == (host, 1, 1) and row[3] > 0]
    if not 1 <= port <= 65535 or port != advertised_port or len(addresses) != 1 or addresses[0][4] != source or not private_ip(source):
        return None
    if not hint and re.fullmatch(r"[0-9.]+", urlsplit(origin).hostname or "") and urlsplit(origin).hostname != source:
        return None
    result = {"id": fields["id"], "address": source, "port": port, "ttl": min(10, *(row[3] for row in [pointers[0], srv[0], txt[0], addresses[0]])), "verified": False}
    return {**result, "kind": "address"} if hint else {**result, "origin": origin}


def peer_allowed(source, selected):
    if not private_ip(source) or source == selected["address"]:
        return False
    network = ipaddress.IPv4Network(f"{selected['address']}/{selected['prefixLength']}", strict=False)
    address = ipaddress.IPv4Address(source)
    return address in network and address not in (network.network_address, network.broadcast_address)


def bound_socket(selected, advertise=False):
    if sys.platform != "linux" or socket.if_nametoindex(selected["id"]) != selected["index"]:
        raise ValueError("The selected LAN interface changed")
    connection = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        connection.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, selected["id"].encode("ascii") + b"\0")
        connection.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(selected["address"]))
        connection.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
        connection.setsockopt(socket.IPPROTO_IP, socket.IP_TTL, 255)
        connection.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 0)
        connection.setsockopt(socket.IPPROTO_IP, IP_PKTINFO, 1)
        connection.setsockopt(socket.IPPROTO_IP, IP_RECVTTL, 1)
        connection.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 32768)
        if advertise:
            connection.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            connection.setsockopt(socket.IPPROTO_IP, 49, 0)  # Linux IP_MULTICAST_ALL: accept only this socket's membership.
            connection.bind(("0.0.0.0", PORT))
            membership = socket.inet_aton(GROUP) + socket.inet_aton(selected["address"]) + struct.pack("=i", selected["index"])
            connection.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, membership)
        else:
            connection.bind((selected["address"], 0))
        connection.settimeout(0.2)
        return connection
    except BaseException:
        connection.close()
        raise


def receive(connection, selected, multicast):
    data, ancillary, flags, peer = connection.recvmsg(PACKET_LIMIT + 1, 128)
    index, destination, ttl = None, None, None
    for level, kind, value in ancillary:
        if level == socket.IPPROTO_IP and kind == IP_PKTINFO and len(value) == 12:
            index, _, raw_destination = struct.unpack("=I4s4s", value)
            destination = socket.inet_ntoa(raw_destination)
        if level == socket.IPPROTO_IP and kind == socket.IP_TTL and len(value) >= 4:
            ttl = struct.unpack_from("=i", value)[0]
    if flags & (socket.MSG_TRUNC | socket.MSG_CTRUNC) or len(data) > PACKET_LIMIT or index != selected["index"] or ttl != 255:
        return None
    if destination != (GROUP if multicast else selected["address"]) or not peer_allowed(peer[0], selected):
        return None
    return data, peer


class Discovery:
    def __init__(self, clock=time.monotonic, wall=time.time, socket_factory=bound_socket, interface_reader=interfaces, policy_path=None):
        self.clock, self.wall, self.socket_factory, self.interface_reader = clock, wall, socket_factory, interface_reader
        self.lock, self.scan_lock = threading.Lock(), threading.Lock()
        self.operation_lock = threading.RLock()
        self.stop, self.scan_stop = threading.Event(), threading.Event()
        self.lease, self.connection, self.worker = None, None, None
        self.policy_path = Path(policy_path) if policy_path is not None else None

    def policy_enabled(self):
        if self.policy_path is None:
            raise ValueError("Persistent nearby discovery is unavailable")
        try:
            descriptor = os.open(self.policy_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return True
        with os.fdopen(descriptor, "rb") as stream:
            before = os.fstat(stream.fileno())
            if not stat.S_ISREG(before.st_mode) or before.st_uid != os.geteuid() or before.st_nlink != 1 or stat.S_IMODE(before.st_mode) & 0o077 or before.st_size > 1024:
                raise ValueError("Nearby discovery policy is invalid")
            raw = stream.read(1025)
            after = os.fstat(stream.fileno())
            if len(raw) > 1024 or (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns):
                raise ValueError("Nearby discovery policy changed")
        def unique_fields(pairs):
            value = {}
            for key, item in pairs:
                if key in value:
                    raise ValueError("Duplicate discovery policy field")
                value[key] = item
            return value
        value = json.loads(raw, object_pairs_hook=unique_fields)
        if not isinstance(value, dict) or set(value) != {"version", "enabled"} or type(value["version"]) is not int or value["version"] != 1 or type(value["enabled"]) is not bool:
            raise ValueError("Nearby discovery policy is invalid")
        return value["enabled"]

    def write_policy(self, enabled):
        self.policy_enabled()
        descriptor, name = tempfile.mkstemp(prefix=".discovery-policy-", dir=self.policy_path.parent)
        try:
            with os.fdopen(descriptor, "wb") as stream:
                os.fchmod(stream.fileno(), 0o600)
                stream.write(json.dumps({"version": 1, "enabled": enabled}, separators=(",", ":")).encode("ascii"))
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(name, self.policy_path)
            directory = os.open(self.policy_path.parent, os.O_RDONLY | os.O_NOFOLLOW)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            Path(name).unlink(missing_ok=True)

    def policy_status(self):
        try:
            with self.operation_lock:
                enabled = self.policy_enabled()
                if not enabled and (self.lease is not None or self.connection is not None):
                    self.disable(stop_scan=False)
                return {**self.status(), "policyVersion": 1, "enabled": enabled, "hintVersion": 2}
        except (ValueError, OSError):
            self.disable(stop_scan=False)
            return {"available": False, "reason": "Nearby discovery is unavailable; enter an address manually"}

    def configure(self, name, origin, address):
        with self.operation_lock:
            try:
                if self.policy_enabled():
                    self.advertise(name, origin, address, 180)
                else:
                    self.disable(stop_scan=False)
                return self.policy_status()
            except (ValueError, OSError, RuntimeError, subprocess.SubprocessError):
                self.disable(stop_scan=False)
                raise

    def set_policy(self, enabled, configuration=None):
        if type(enabled) is not bool:
            raise ValueError("Choose a nearby discovery preference")
        with self.operation_lock:
            if not enabled:
                try:
                    self.write_policy(False)
                finally:
                    self.disable(stop_scan=False)
            else:
                self.policy_enabled()
                if not isinstance(configuration, dict):
                    raise ValueError("A private HTTPS endpoint is required")
                try:
                    if set(configuration) == {"interface", "origin", "address"}:
                        result = self.advertise(configuration["interface"], configuration["origin"], configuration["address"], 180)
                    elif set(configuration) == {"kind", "interface", "port"} and configuration["kind"] == "address":
                        result = self.advertise_address(configuration["interface"], configuration["port"])
                    else:
                        raise ValueError("Provide one private LAN discovery configuration")
                    if not result["available"] or result["sharing"] is None:
                        raise ValueError("Nearby discovery is unavailable")
                    self.write_policy(True)
                except (ValueError, OSError, RuntimeError, subprocess.SubprocessError):
                    self.disable(stop_scan=False)
                    raise
            return self.policy_status()

    def inventory(self):
        try:
            return {"available": True, "interfaces": self.interface_reader()}
        except (OSError, ValueError, subprocess.SubprocessError):
            return {"available": False, "interfaces": [], "reason": "Nearby discovery is unavailable; enter an address manually"}

    def status(self):
        with self.lock:
            lease = self.lease if self.lease and self.lease["until"] > self.clock() and not self.stop.is_set() else None
            keys = ("id", "kind", "address", "port", "interface", "expiresAt") if lease and lease.get("kind") == "address" else ("id", "origin", "interface", "expiresAt")
            return {"available": sys.platform == "linux", "sharing": None if lease is None else {key: lease[key] for key in keys}}

    def disable(self, stop_scan=True):
        with self.operation_lock:
            self.stop.set()
            if stop_scan:
                self.scan_stop.set()
            with self.lock:
                if self.connection:
                    self.connection.close()
                self.connection, self.lease = None, None
            if self.worker and self.worker is not threading.current_thread():
                self.worker.join(timeout=0.5)
            return self.status()

    def advertise(self, name, origin, address, seconds=120):
        if type(seconds) is not int or not 30 <= seconds <= 300:
            raise ValueError("Nearby visibility must last 30 to 300 seconds")
        normalized, _ = secure_origin(origin)
        selected = select_interface(name, self.interface_reader())
        if address != selected["address"]:
            raise ValueError("The private HTTPS address must match the selected LAN interface")
        return self._activate(selected, {"origin": normalized}, seconds)

    def advertise_address(self, name, port):
        if type(port) is not int or not 1 <= port <= 65535:
            raise ValueError("Use the configured private HTTP port")
        inventory = self.interface_reader()
        selected = select_interface(name, inventory)
        preferred = inventory if len(inventory) == 1 else [item for item in inventory if item.get("preferred") is True]
        if len(preferred) != 1 or preferred[0]["id"] != name:
            raise ValueError("The preferred private LAN interface changed or is ambiguous")
        return self._activate(selected, {"kind": "address", "address": selected["address"], "port": port}, 180)

    def configure_address(self, name, port):
        with self.operation_lock:
            try:
                if self.policy_enabled():
                    self.advertise_address(name, port)
                else:
                    self.disable(stop_scan=False)
                return self.policy_status()
            except (ValueError, OSError, RuntimeError, subprocess.SubprocessError):
                self.disable(stop_scan=False)
                raise

    def _activate(self, selected, details, seconds):
        if type(seconds) is not int or not 30 <= seconds <= 300:
            raise ValueError("Nearby visibility must last 30 to 300 seconds")
        with self.operation_lock:
            self.disable(stop_scan=False)
            connection = self.socket_factory(selected, True)
            stop = threading.Event()
            lease = {"id": secrets.token_hex(16), **details, "interface": selected["id"], "until": self.clock() + seconds, "expiresAt": datetime.fromtimestamp(self.wall() + seconds, timezone.utc).isoformat()}
            with self.lock:
                self.stop, self.connection, self.lease = stop, connection, lease
            worker = threading.Thread(target=self.respond, args=(connection, selected, lease, stop), daemon=True, name="orbis-nearby")
            self.worker = worker
            worker.start()
            return self.status()

    def respond(self, connection, selected, lease, stop):
        last_response, window, sent, examined = {}, self.clock(), 0, 0
        try:
            while not stop.is_set() and self.clock() < lease["until"]:
                try:
                    now = self.clock()
                    if now - window >= 1:
                        last_response, window, sent, examined = {}, now, 0, 0
                    if sent >= 8 or examined >= 128:
                        stop.wait(0.05)
                        continue
                    received = receive(connection, selected, True)
                    examined += 1
                    if received is None:
                        continue
                    now = self.clock()
                    if stop.is_set() or now >= lease["until"]:
                        break
                    data, peer = received
                    identifier, flags, questions, _ = parse_packet(data)
                    if flags & 0x8000 or questions != [(SERVICE, 12, 1)] or peer[1] < 1024 or now - last_response.get(peer[0], float("-inf")) < 0.5:
                        continue
                    legacy = peer[1] != PORT
                    packet = response_packet(identifier, lease["id"], lease.get("origin"), selected["address"], 10 if legacy else 30, legacy, lease.get("port"))
                    if stop.is_set() or self.clock() >= lease["until"]:
                        break
                    connection.sendto(packet, peer if legacy else (GROUP, PORT))
                    sent += 1
                    last_response[peer[0]] = now
                except socket.timeout:
                    continue
                except (ValueError, UnicodeError, struct.error):
                    continue
        except OSError:
            pass
        finally:
            connection.close()
            with self.lock:
                if self.connection is connection:
                    self.connection, self.lease = None, None

    def scan(self, name):
        if not self.scan_lock.acquire(blocking=False):
            raise ValueError("A nearby search is already running")
        stop = threading.Event()
        self.scan_stop = stop
        try:
            selected = select_interface(name, self.interface_reader())
            with self.socket_factory(selected) as connection:
                identifier = secrets.randbelow(65535) + 1
                query = query_packet(identifier)
                connection.sendto(query, (GROUP, PORT))
                deadline, second_query, examined, found = self.clock() + 5, self.clock() + 1, 0, {}
                while not stop.is_set() and self.clock() < deadline and examined < 256:
                    if second_query and self.clock() >= second_query:
                        connection.sendto(query, (GROUP, PORT))
                        second_query = None
                    try:
                        received = receive(connection, selected, False)
                        examined += 1
                        if received is None:
                            continue
                        data, peer = received
                        if peer[1] != PORT:
                            continue
                        item = candidate(data, identifier, peer[0])
                        if item and len(found) < CANDIDATE_LIMIT:
                            item["expiresAt"] = datetime.fromtimestamp(self.wall() + item.pop("ttl"), timezone.utc).isoformat()
                            found[item["id"]] = item
                    except socket.timeout:
                        continue
                    except (ValueError, UnicodeError, struct.error):
                        continue
            current_wall = self.wall()
            fresh = [item for item in found.values() if datetime.fromisoformat(item["expiresAt"]).timestamp() > current_wall]
            return {"available": True, "candidates": fresh}
        finally:
            self.scan_lock.release()


# Native Tailscale access uses the system daemon and has no LAN discovery side effects.
TAILSCALE_SOCKET = Path("/var/run/tailscale/tailscaled.sock")
LOCAL_HOST = "local-tailscaled.sock"
LOCAL_API = "/localapi/v0"
MAX_JSON = 256 * 1024
NATIVE_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
DNS = re.compile(rf"{LABEL}(?:\.{LABEL})+\.ts\.net")
CONTEXT = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
APP_PART = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}")
SERVICE_NAME = re.compile(rf"svc:({LABEL})")
TAILNET_RANGES = (ipaddress.ip_network("100.64.0.0/10"), ipaddress.ip_network("fd7a:115c:a1e0::/48"))
DEFAULT_SERVE_PORT = 8443
TAILNET_ENTRYPOINT = "orbis-tailnet"
TAILNET_CONTAINER_PORT = 8445
TAILNET_SCHEME = "orbis-tailnet-scheme@file"
TAILNET_AUTH = "orbis-tailnet-auth@file"
DASHBOARD_ENTRYPOINT = "orbis-tailnet-dashboard"
DASHBOARD_CONTAINER_PORT = 8446
DASHBOARD_ROUTE_FILE = "orbis-tailnet-dashboard.yml"
DASHBOARD_ROUTE_NAME = DASHBOARD_ENTRYPOINT + "@file"
DASHBOARD_SCHEME = DASHBOARD_ENTRYPOINT + "-scheme@file"
MAIN_BRIDGE = "runtipi_tipi_main_network"
CORE_BRIDGE = "runtipi_tipi_core_network"
INGRESS_STATE_DIRECTORY = Path("/var/lib/orbis/tailnet-ingress")
DedicatedProxy = namedtuple("DedicatedProxy", "identity bridge address port")
MANAGED_TAILNET_FILE = "orbis-tailnet.yml"
MANAGED_TAILNET_HEADER = b"# Orbis managed private app routes v1 sha256="
HEALTH = "/api/health"
PAGE_LIMIT = 256 * 1024
PAGE_ROOT = re.compile(rb'<(?:main|div)\s+id="root"(?:\s[^<>]*)?>')
INSTALL_HELP = "https://tailscale.com/docs/install/linux"
HTTPS_HELP = "https://tailscale.com/docs/how-to/set-up-https-certificates"
STATE = {
    "NeedsLogin": "needs-login",
    "NeedsMachineAuth": "needs-approval",
    "Stopped": "disconnected",
    "Starting": "connecting",
    "Running": "connected",
}


class LocalConnection(http.client.HTTPConnection):
    def connect(self):
        path = TAILSCALE_SOCKET
        details = path.lstat()
        if not stat.S_ISSOCK(details.st_mode) or details.st_uid != 0:
            raise OSError("Untrusted Tailscale socket")
        descriptor = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            descriptor.settimeout(self.timeout)
            descriptor.connect(str(path))
            pid, uid, _gid = struct.unpack("3i", descriptor.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
            if pid <= 0 or uid != 0:
                raise OSError("Untrusted Tailscale peer")
        except (OSError, ValueError, AttributeError, struct.error):
            descriptor.close()
            raise
        self.sock = descriptor


class StaleServeConfig(OSError):
    pass


def local_request(path, *, payload=None, etag=None):
    """Use the daemon's own Unix HTTP API, with bounded self-only reads."""
    connection = LocalConnection(LOCAL_HOST, timeout=0.8)
    headers = {"Connection": "close"}
    if payload is not None:
        headers.update({"Content-Type": "application/json", "If-Match": etag})
    try:
        connection.request("GET" if payload is None else "POST", LOCAL_API + path, body=payload, headers=headers)
        with connection.getresponse() as response:
            if path == "/serve-config" and payload is not None and response.status == 412:
                raise StaleServeConfig("The Tailscale Serve configuration changed")
            if response.status != 200:
                raise OSError("The Tailscale daemon refused the request")
            body = response.read(MAX_JSON + 1)
            if len(body) > MAX_JSON:
                raise ValueError("The Tailscale daemon response exceeded its limit")
            return (json.loads(body) if payload is None else None), response.getheader("ETag")
    finally:
        connection.close()


def valid_dns(value):
    if not isinstance(value, str) or len(value) > 254:
        return None
    name = value.lower().removesuffix(".")
    return name if DNS.fullmatch(name) else None


def node_dns_name(status):
    self = status.get("Self")
    tailnet = status.get("CurrentTailnet")
    if not isinstance(self, dict) or not isinstance(tailnet, dict):
        return None
    name = valid_dns(self.get("DNSName"))
    suffix = tailnet.get("MagicDNSSuffix")
    if not isinstance(suffix, str) or name is None or name.partition(".")[2] != suffix.lower().removesuffix("."):
        return None
    return name


def node_name(status):
    name = node_dns_name(status)
    domains = status.get("CertDomains")
    return name if name is not None and isinstance(domains, list) and name in {valid_dns(domain) for domain in domains} else None


def key_expiry(self, now):
    stamp = self.get("KeyExpiry")
    if not isinstance(stamp, str) or len(stamp) > 40:
        return None, self.get("Expired") is True
    try:
        expiry = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        if expiry.tzinfo is None or expiry.year < 1970:
            raise ValueError
        expiry = expiry.astimezone(timezone.utc)
    except (ValueError, OverflowError):
        return None, self.get("Expired") is True
    return expiry.isoformat(timespec="seconds").replace("+00:00", "Z"), self.get("Expired") is True or expiry <= now


def result(state, *, dashboard="not-configured", dashboard_url=None, expiry=None, package_detected=False, native_node=None):
    value = {"version": 1, "state": state, "dashboard": dashboard, "dashboardUrl": dashboard_url, "keyExpiresAt": expiry}
    if package_detected:
        value["nativeInstalled"] = True
    if native_node is not None:
        value["nativeNode"] = native_node
    return value


def native_installed():
    return bool(shutil.which("tailscale", path=NATIVE_PATH) or shutil.which("tailscaled", path=NATIVE_PATH))


def docker_read(root, context, args, *, maximum=MAX_JSON):
    inspected = subprocess.run(["docker", "--context", context, *args], cwd=root, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, check=True, timeout=0.8)
    if len(inspected.stdout) > maximum:
        raise ValueError("The controller inspection exceeded its limit")
    return inspected.stdout


def local_docker(root, context):
    if not CONTEXT.fullmatch(context):
        return False
    endpoint = json.loads(docker_read(root, context, ["context", "inspect", context, "--format", "{{json .Endpoints.docker.Host}}"]))
    return isinstance(endpoint, str) and endpoint.startswith("unix:///")


def published_http_port(binding):
    if not isinstance(binding, dict) or binding.get("HostIp") not in ("0.0.0.0", "127.0.0.1"):
        return None
    port = binding.get("HostPort")
    if isinstance(port, str) and re.fullmatch(r"[0-9]{1,5}", port) and 1 <= int(port) <= 65535:
        return int(port)
    return None


def healthy_dashboard(connection, name):
    headers = {"Host": name, "X-Forwarded-Proto": "https", "Connection": "close"}
    try:
        connection.request("GET", HEALTH, headers=headers)
        with connection.getresponse() as response:
            if response.status != 200:
                return False
            payload = response.read(8193)
            if len(payload) > 8192:
                return False
            health = json.loads(payload)
            if (not isinstance(health, dict) or health.get("status") != "ok"
                    or health.get("details", {}).get("queue", {}).get("status") != "up"):
                return False
        connection.request("GET", "/", headers=headers)
        with connection.getresponse() as response:
            if response.status != 200 or not response.getheader("Content-Type", "").startswith("text/html"):
                return False
            page = response.read(PAGE_LIMIT + 1)
            return len(page) <= PAGE_LIMIT and b"<title>Orbis</title>" in page and PAGE_ROOT.search(page) is not None
    finally:
        connection.close()


def dashboard_port(root, context, name):
    try:
        gateway = dashboard_gateway(root, context)
        if gateway is None:
            return None
        proxy, core_address, runtime = gateway
        port = proxy[3]
        desired = dashboard_route_file(name, core_address)
        if (dashboard_runtime_matches(runtime, desired, require_active=True)
                and healthy_dashboard(http.client.HTTPConnection("127.0.0.1", port, timeout=0.4), name)):
            return port
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException, subprocess.SubprocessError):
        pass
    return None


def tailnet_addresses(addresses):
    if not isinstance(addresses, list):
        return set()
    candidates = set()
    for address in addresses[:8]:
        if not isinstance(address, str) or "%" in address:
            continue
        try:
            ip = ipaddress.ip_address(address)
        except ValueError:
            continue
        if any(ip in network for network in TAILNET_RANGES):
            candidates.add(ip)
    return candidates


def tailnet_address(addresses):
    candidates = tailnet_addresses(addresses)
    return str(min(candidates, key=lambda ip: (ip.version, int(ip)))) if candidates else None


def app_bridge_address(value):
    if not isinstance(value, str) or "%" in value:
        return None
    try:
        address = ipaddress.ip_address(value)
    except ValueError:
        return None
    if address.version == 4:
        return address if private_ip(value) else None
    if (address.ipv4_mapped is not None or address.is_multicast or address.is_reserved
            or address in TAILNET_RANGES[1] or not (address.is_global or address in ULA)):
        return None
    return address


class TailnetHTTPSConnection(http.client.HTTPSConnection):
    """Connect to a native tailnet IP while verifying the configured TLS name."""

    def __init__(self, name, port, address):
        super().__init__(name, port, timeout=0.65)
        self.address = address
        self._create_connection = self.connect_numeric

    def connect_numeric(self, endpoint, timeout, source_address):
        return socket.create_connection((self.address, endpoint[1]), timeout, source_address)


def dashboard_https(name, port, address):
    try:
        return healthy_dashboard(TailnetHTTPSConnection(name, port, address), name)
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException):
        return False


def settings_map(data, key):
    value = data.get(key)
    if value is None:
        return {}
    if not isinstance(value, dict):
        raise ValueError("The Tailscale Serve configuration is invalid")
    return value


def binding_present(config, name, port):
    return (str(port) in settings_map(config, "TCP") or
            any(key.startswith(name + ":") or key.endswith(f":{port}") for key in settings_map(config, "Web")) or
            any(key.startswith(name + ":") for key in settings_map(config, "AllowFunnel")))


def loopback_handler(config, name, port):
    """Read only a dedicated, root HTTPS proxy to an exact loopback HTTP port."""
    authority = f"{name}:{port}"
    tcp = settings_map(config, "TCP").get(str(port))
    web = settings_map(config, "Web").get(authority)
    if tcp != {"HTTPS": True} or not isinstance(web, dict):
        return None
    handlers = settings_map(web, "Handlers")
    handler = handlers.get("/")
    if set(handlers) != {"/"} or not isinstance(handler, dict) or set(handler) != {"Proxy"}:
        return None
    proxy = handler["Proxy"]
    match = re.fullmatch(r"http://127\.0\.0\.1:([1-9][0-9]{0,4})/?", proxy) if isinstance(proxy, str) else None
    return int(match[1]) if match and int(match[1]) <= 65535 else None


def dashboard_route(config, name, port):
    web = settings_map(config, "Web")
    ports = [key.rpartition(":")[2] for key in web if key.startswith(name + ":")]
    if len(ports) > 1 or any(key.startswith(name + ":") and allowed for key, allowed in settings_map(config, "AllowFunnel").items()):
        return "conflict", None
    listen = ports[0] if ports else str(DEFAULT_SERVE_PORT)
    if not re.fullmatch(r"[1-9][0-9]{0,4}", listen) or int(listen) > 65535:
        return "conflict", None
    listen = int(listen)
    foreground = settings_map(config, "Foreground").values()
    if any(not isinstance(item, dict) or binding_present(item, name, listen) for item in foreground):
        return "conflict", None
    if not ports:
        return ("conflict", None) if binding_present(config, name, listen) else ("not-configured", listen)
    target = loopback_handler(config, name, listen)
    if target is None or (port is not None and target != port):
        return "conflict", None
    return ("unavailable", None) if port is None else ("ready", listen)


def observe(root, context, *, request=local_request, origin=dashboard_port, installed=native_installed, https=dashboard_https):
    """Return sanitized public status and private, one-use configuration inputs."""
    try:
        data, _ = request("/status?peers=false")
    except FileNotFoundError:
        detected = installed()
        return result("unavailable" if detected else "not-installed", package_detected=detected), None
    except (OSError, ValueError, http.client.HTTPException):
        return result("unavailable", package_detected=installed()), None
    if not isinstance(data, dict):
        return result("unavailable", package_detected=installed()), None
    self = data.get("Self")
    expiry, expired = key_expiry(self if isinstance(self, dict) else {}, datetime.now(timezone.utc))
    backend = data.get("BackendState")
    state = STATE.get(backend, "unavailable") if isinstance(backend, str) else "unavailable"
    if expired:
        state = "key-expired"
    if state != "connected":
        return result(state, expiry=expiry, package_detected=state == "unavailable" and installed()), None
    version = data.get("Version")
    if not isinstance(version, str) or len(version) > 80 or not re.fullmatch(r"\d+\.\d+\.\d+[A-Za-z0-9.+-]*", version):
        version = None
    hostname = node_dns_name(data)
    addresses = [str(ip) for ip in sorted(tailnet_addresses(data.get("TailscaleIPs")), key=lambda ip: (ip.version, int(ip)))][:8]
    native_node = {"hostname": hostname, "version": version, "addresses": addresses} if hostname or version or addresses else None
    name = node_name(data)
    if name is None:
        setup = result(state, dashboard="unavailable", expiry=expiry, native_node=native_node)
        tailnet = data.get("CurrentTailnet")
        if (isinstance(tailnet, dict) and tailnet.get("MagicDNSEnabled") is True
                and node_dns_name(data) is not None and "CertDomains" in data and data["CertDomains"] in (None, [])):
            setup["dashboardSetup"] = "enable-https"
        return setup, None
    try:
        config, etag = request("/serve-config")
        if config is not None and not isinstance(config, dict):
            raise ValueError
        config = {} if config is None else config
        port = origin(root, context, name)
        dashboard, listen = dashboard_route(config, name, port)
    except (OSError, ValueError, http.client.HTTPException):
        return result(state, dashboard="unavailable", expiry=expiry, native_node=native_node), None
    url = None
    if dashboard == "ready":
        address = tailnet_address(data.get("TailscaleIPs"))
        if address and https(name, listen, address):
            url = "https://" + name + (f":{listen}" if listen != 443 else "")
        else:
            dashboard = "unavailable"
    return result(state, dashboard=dashboard, dashboard_url=url, expiry=expiry, native_node=native_node), (config, etag, name, port, listen)


def tailscale_status(root, context):
    return observe(root, context)[0]


def configure_dashboard(root, context, *, observe_status=observe, request=local_request):
    """Called only after host-operator approval. Never replace an existing listener."""
    current, inputs = observe_status(root, context)
    if inputs is None or current["dashboard"] != "not-configured":
        return current
    config, etag, name, port, listen = inputs
    if port is None or not isinstance(etag, str) or not re.fullmatch(r"[a-f0-9]{64}", etag):
        return {**current, "dashboard": "unavailable"}
    try:
        data, _ = request("/status?peers=false")
        if (not isinstance(data, dict) or data.get("BackendState") != "Running" or node_name(data) != name
                or not isinstance(data.get("Self"), dict) or key_expiry(data["Self"], datetime.now(timezone.utc))[1]):
            return {**current, "dashboard": "unavailable"}
        config["TCP"] = {**settings_map(config, "TCP"), str(listen): {"HTTPS": True}}
        config["Web"] = {**settings_map(config, "Web"), f"{name}:{listen}": {"Handlers": {"/": {"Proxy": f"http://127.0.0.1:{port}"}}}}
        payload = json.dumps(config, separators=(",", ":")).encode()
        if len(payload) > MAX_JSON:
            raise ValueError
        request("/serve-config", payload=payload, etag=etag)
    except (OSError, ValueError, http.client.HTTPException):
        # A concurrent control-plane edit or a lost acknowledgement could leave
        # the expected route in place. Read its actual state before returning.
        observed, _ = observe_status(root, context)
        return {**observed, "dashboard": "unavailable"} if observed["dashboard"] == "not-configured" else observed
    return observe_status(root, context)[0]


def owned_core_container(root, context):
    output = ('{"id":{{json .Id}},"imageId":{{json .Image}},"running":{{json .State.Running}},"image":{{json .Config.Image}},"mounts":{{json .Mounts}},'
              '"networks":{{json .NetworkSettings.Networks}}}')
    core = json.loads(docker_read(root, context, ["container", "inspect", "runtipi", "--format", output]))
    image = core.get("image")
    mounts = core.get("mounts")
    if (core.get("running") is not True or not isinstance(image, str)
            or not re.fullmatch(r"ghcr\.io/twentylines/orbis[:@][A-Za-z0-9._:a-f-]{1,128}", image)
            or not isinstance(mounts, list)):
        return None, None
    apps = [mount.get("Source") for mount in mounts if isinstance(mount, dict)
            and mount.get("Type") == "bind" and mount.get("Destination") == "/data/apps"]
    if len(apps) != 1 or apps[0] not in (str(root / "apps"), str(root / "data" / "apps")):
        return None, None
    return core, apps[0]


def owned_app_containers(root, context):
    if not local_docker(root, context):
        return None, []
    core, app_root = owned_core_container(root, context)
    if core is None:
        return None, []
    core["app_root"] = app_root
    identifiers = docker_read(root, context, ["container", "ls", "--no-trunc", "--quiet",
        "--filter", "label=runtipi.managed=true", "--filter", "label=runtipi.appurn"]).decode().splitlines()
    if not identifiers or not all(re.fullmatch(r"[a-f0-9]{64}", value) for value in identifiers):
        return core, []
    output = ('{"id":{{json .Id}},"running":{{json .State.Running}},"labels":{{json .Config.Labels}},'
              '"pid":{{json .State.Pid}},"sandbox":{{json .NetworkSettings.SandboxKey}},'
              '"mode":{{json .HostConfig.NetworkMode}},'
              '"ports":{{json .NetworkSettings.Ports}},"networks":{{json .NetworkSettings.Networks}}}')
    rows = docker_read(root, context, ["container", "inspect", "--format", output, *identifiers],
                       maximum=8 * 1024 * 1024).splitlines()
    if len(rows) != len(identifiers):
        return None, []
    owned = []
    for row in rows:
        app = json.loads(row)
        labels = app.get("labels")
        if app.get("running") is not True or not isinstance(labels, dict) or labels.get("runtipi.managed") != "true":
            continue
        urn = labels.get("runtipi.appurn")
        if not isinstance(urn, str):
            continue
        name, _separator, store = urn.partition(":")
        if not APP_PART.fullmatch(name) or not APP_PART.fullmatch(store):
            continue
        working_directory = labels.get("com.docker.compose.project.working_dir")
        expected = (str(Path(app_root) / store / name), str(Path("/data/apps") / store / name))
        if working_directory not in expected or labels.get("com.docker.compose.project") != f"{name}_{store}":
            continue
        owned.append((urn, app))
    return core, owned


def uses_orbis_auth(labels):
    return any(isinstance(value, str) and key.lower().startswith("traefik.http.routers.") and key.lower().endswith(".middlewares")
               and any(middleware.strip().lower().partition("@")[0] == "runtipi" for middleware in value.split(","))
               for key, value in labels.items())


def labeled_web_port(urn, labels):
    name, _, store = urn.partition(":")
    service = f"{name}-{store}"
    if (str(labels.get("traefik.enable", "")).lower() == "true"
            and labels.get("traefik.docker.network") == MAIN_BRIDGE):
        return metadata_port(labels.get(f"traefik.http.services.{service}.loadbalancer.server.port"))
    return None


def app_ports(root, context):
    """Resolve running app URNs from this controller to their exact published ports."""
    _, owned = owned_app_containers(root, context)
    owners = defaultdict(list)
    protected_apps = set()
    for urn, app in owned:
        if uses_orbis_auth(app["labels"]):
            protected_apps.add(urn)
            continue
        published = set()
        for protocol, bindings in settings_map(app, "ports").items():
            if protocol.endswith("/tcp") and isinstance(bindings, list):
                for binding in bindings:
                    if (port := published_http_port(binding)) is not None:
                        published.add(port)
        for port in published:
            owners[port].append(urn)
    return {port: urns for port, urns in owners.items() if protected_apps.isdisjoint(urns)}


def app_https(name, address, login_origin=None, path="/"):
    visited = set()
    try:
        # A launch can pass through several application login paths. Every
        # outgoing request stays on the originally verified hostname and IP.
        for _ in range(5):
            if path in visited:
                return False
            visited.add(path)
            for method in ("HEAD", "GET"):
                connection = TailnetHTTPSConnection(name, 443, address)
                try:
                    connection.request(method, path, headers={"Connection": "close"})
                    with connection.getresponse() as response:
                        if method == "HEAD" and response.status in (405, 501):
                            continue
                        readiness, redirect = app_https_result(response, name, path, login_origin)
                        break
                finally:
                    connection.close()
            if redirect is None:
                return readiness
            path = redirect
    except (OSError, ValueError, http.client.HTTPException):
        pass
    return False


def app_https_result(response, name, path, login_origin):
    status = response.status
    success = "application" if login_origin is not None else True
    if 200 <= status < 300 or (login_origin is None and status in (401, 403)):
        return success, None
    # Core denies unknown and unapproved app routes with a bare 401.
    if status == 401 and response.getheader("WWW-Authenticate"):
        return success, None
    if status not in (301, 302, 303, 307, 308):
        return False, None
    location = response.getheader("Location")
    if not location or len(location) > 4096 or re.search(r"[^!-~]|\\", location):
        return False, None
    target = urlsplit(urljoin("https://" + name + path, location))
    if login_origin is not None and status == 302:
        expected = urlsplit(login_origin)
        if ((target.scheme, target.netloc, target.path, target.fragment) == ("https", expected.netloc, "/login", "")
                and response.getheader("Cache-Control") == "no-store"
                and response.getheader("Referrer-Policy") == "no-referrer"
                and parse_qs(target.query, strict_parsing=True, max_num_fields=2) == {
                    "redirect_url": ["https://" + name + path], "app": [name.partition(".")[0]]}):
            return "orbis", None
    if target.scheme != "https" or target.netloc.lower() not in (name, name + ":443") or target.path.startswith("//"):
        return "redirect-outside-private-origin", None
    return False, urlunsplit(("", "", target.path or "/", target.query, ""))


def tcp_service_port_bounds(endpoint, *, allow_legacy_unspecified=False):
    # Tailscale LocalAPI serializes ProtoPortRange as text.
    if isinstance(endpoint, str):
        parsed = re.fullmatch(r"tcp:([1-9][0-9]{0,4})(?:-([1-9][0-9]{0,4}))?", endpoint)
        if parsed is None:
            return None
        first = int(parsed[1])
        last = int(parsed[2]) if parsed[2] else first
    elif isinstance(endpoint, dict):
        protocol = endpoint.get("Proto", 0)
        if type(protocol) is not int or (protocol != 6 and not (allow_legacy_unspecified and protocol == 0)):
            return None
        bounds = endpoint.get("Ports")
        if not isinstance(bounds, dict) or set(bounds) != {"First", "Last"}:
            return None
        first, last = bounds.get("First"), bounds.get("Last")
    else:
        return None
    if type(first) is int and type(last) is int and 1 <= first <= last <= 65535:
        return first, last
    return None


def service_website(details, service, *, only_https=False):
    if not isinstance(details, dict) or details.get("Name") != service:
        return None
    ports = details.get("Ports")
    if not isinstance(ports, list) or (only_https and len(ports) != 1):
        return None
    for endpoint in ports:
        if tcp_service_port_bounds(endpoint, allow_legacy_unspecified=True) == (443, 443):
            return tailnet_address(details.get("Addrs"))
    return None


class TailscaleAppProbes:
    """Coalesce repeated checks and continue verifying every current app on a shared pool."""

    def __init__(self, *, reply_wait=0.75):
        self.lock = threading.Lock()
        self.pool = ThreadPoolExecutor(max_workers=16, thread_name_prefix="orbis-tailscale-probe")
        self.entries = {}
        self.tcp_entries = {}
        self.reply_wait = reply_wait
        self.closed = False

    @staticmethod
    def _probe(https, host, address, login_origin, path):
        try:
            if login_origin is not None:
                available = https(host, address, login_origin, path)
            else:
                available = https(host, address)
        except (OSError, ValueError, http.client.HTTPException):
            available = False
        return available, time.monotonic()

    def verify(self, candidates, https):
        pending = set()
        results = {}
        for urn, aliases in candidates.items():
            if len(aliases) == 1:
                alias = next(iter(aliases))
                host, address, port = alias[:3]
                login_origin, path = alias[3:] if len(alias) == 5 else (None, "/")
                pending.add((urn, host, address, port, login_origin, path))
            else:
                results[urn] = {"state": "unavailable", "url": None, "reason": "route-conflict"}
        def submit(key):
            _urn, host, address, _port, login_origin, path = key
            return self.pool.submit(self._probe, https, host, address, login_origin, path)

        for key, proof in self._settled(pending, self.entries, submit).items():
            urn, host, _address, _port, login_origin, _path = key
            if proof is None:
                results[urn] = {"state": "unavailable", "url": None, "reason": "checking"}
            elif proof in (("orbis", "application") if login_origin is not None else (True,)):
                results[urn] = {"state": "ready", "url": "https://" + host, "reason": None}
                if login_origin is not None:
                    results[urn]["authentication"] = proof
            else:
                reason = proof if proof == "redirect-outside-private-origin" else "offline"
                results[urn] = {"state": "unavailable", "url": None, "reason": reason}
        return results

    def _settled(self, keys, cache, submit):
        pending = {}
        with self.lock:
            if self.closed:
                return {}
            for key in cache.keys() - keys:
                cache.pop(key).cancel()
            now = time.monotonic()
            for key in keys:
                future = cache.get(key)
                if future is None or (future.done() and now - future.result()[1] >= 5):
                    future = submit(key)
                    cache[key] = future
                pending[key] = future
        if pending:
            wait(pending.values(), timeout=self.reply_wait)
        with self.lock:
            return {key: future.result()[0] if future.done() else None
                    for key, future in pending.items() if cache.get(key) == future}

    @staticmethod
    def _tcp_probe(connect, address, public, local):
        try:
            available = (connect(local, None) if isinstance(local, NamespaceAppPublisher) else connect("127.0.0.1", local))
            available = available and connect(address, public)
        except (OSError, ValueError):
            available = False
        return available, time.monotonic()

    def verify_tcp(self, candidates, connect):
        def submit(key):
            _urn, _host, public, address, local, _owner = key
            return self.pool.submit(self._tcp_probe, connect, address, public, local)

        ready = defaultdict(list)
        settled = self._settled(candidates, self.tcp_entries, submit)
        for (urn, host, port, _vip, _local, _owner), ok in sorted(settled.items(), key=lambda item: item[0][:4]):
            if ok is True:
                ready[urn].append({"protocol": "tcp", "host": host, "port": port})
        return dict(ready)

    def close(self):
        with self.lock:
            self.closed = True
            self.entries.clear()
            self.tcp_entries.clear()
            self.pool.shutdown(wait=False, cancel_futures=True)


def native_service_host_approvals(status):
    approvals = settings_map(status["Self"], "CapMap").get("service-host")
    return approvals[0] if isinstance(approvals, list) and len(approvals) == 1 and isinstance(approvals[0], dict) else {}


def approved_service_addresses(service, details, approvals, node_ips):
    if (not isinstance(details, dict) or details.get("Name") != service or not isinstance(details.get("Ports"), list)
            or not isinstance(details.get("Addrs"), list)):
        return set()
    approved = approvals.get(service)
    if not isinstance(approved, list):
        return set()
    candidates = (tailnet_addresses(approved) & tailnet_addresses(details["Addrs"])) - tailnet_addresses(node_ips)
    for name, vips in approvals.items():
        if name != service:
            candidates.difference_update(tailnet_addresses(vips))
    return candidates


def private_tcp_forward(config, service_config, service, host, details, approvals, node_ips, *, unix=False):
    candidates = approved_service_addresses(service, details, approvals, node_ips)
    address = str(min(candidates, key=lambda ip: (ip.version, int(ip)))) if candidates else None
    if not address:
        return {}
    result = {}
    for key, handler in settings_map(service_config, "TCP").items():
        listen = metadata_port(key)
        if not listen or not isinstance(handler, dict) or set(handler) != {"TCPForward"}:
            continue
        target = handler["TCPForward"]
        loopback = re.fullmatch(r"127\.0\.0\.1:([1-9][0-9]{0,4})", target) if isinstance(target, str) else None
        backend = metadata_port(loopback[1]) if loopback else None
        if backend is None and unix and isinstance(target, str):
            local = re.fullmatch(rf"unix:({re.escape(str(PRIVATE_APP_TCP_DIR))}/[a-f0-9]{{32}}\.sock)", target)
            if local:
                backend = Path(local[1])
        if backend is None:
            continue
        authority = f"{host}:{listen}"
        if (any(settings_map(scope, "AllowFunnel").get(authority) or authority in settings_map(scope, "Web")
                for scope in (config, service_config))
                or any(not isinstance(foreground, dict) or service in settings_map(foreground, "Services")
                       or settings_map(foreground, "AllowFunnel").get(authority) or authority in settings_map(foreground, "Web")
                       for foreground in settings_map(config, "Foreground").values())):
            continue
        if any(approved_tcp_port(item, listen) for item in details["Ports"]):
            result[(host, listen)] = (address, backend)
    return result


def approved_tcp_port(item, port):
    bounds = tcp_service_port_bounds(item)
    return bounds is not None and bounds[0] <= port <= bounds[1]


def portless_udp_service_addresses(config, service, host, details, approvals, node_ips):
    # A TUN Service can omit Ports. This observation establishes only its VIPs.
    if (not isinstance(details, dict) or details.get("Name") != service or "Ports" in details
            or not isinstance(details.get("Addrs"), list) or native_tcp_service_conflict(config, host, service)):
        return set()
    listed, approved = details["Addrs"], approvals.get(service)
    addresses = tailnet_addresses(listed)
    if (not addresses or not isinstance(approved, list) or len(addresses) != len(listed)
            or len(addresses) != len(approved) or addresses != tailnet_addresses(approved)
            or addresses & tailnet_addresses(node_ips)):
        return set()
    if any(addresses & tailnet_addresses(vips) for name, vips in approvals.items() if name != service):
        return set()
    return {str(address) for address in addresses}


def udp_publisher_ports(publishers):
    ports = defaultdict(set)
    for (urn, port), publisher in publishers.items():
        if isinstance(publisher, NamespaceAppPublisher) and type(port) is int and metadata_port(port) is not None:
            ports[urn].add(port)
    return ports


def udp_endpoint_pairs(addresses, ports):
    return {(address, port) for address in addresses for port in ports} if 0 < len(ports) <= 32 else set()


def exact_udp_guard_ports(guarded, endpoints):
    addresses = {address for address, _ in endpoints}
    return bool(endpoints) and {(address, port) for address, port in guarded if address in addresses} == endpoints


def private_udp_binding(config, service, host, details, approvals, node_ips):
    addresses = approved_service_addresses(service, details, approvals, node_ips)
    if not addresses or native_tcp_service_conflict(config, host, service):
        return set()
    # TUN applies to all service addresses, so a partial approval cannot fence it.
    if addresses != tailnet_addresses(details["Addrs"]) or len(addresses) != len(details["Addrs"]):
        return set()
    ports = set()
    for entry in details["Ports"]:
        bounds = entry.get("Ports") if isinstance(entry, dict) and entry.get("Proto") == 17 else None
        if (not isinstance(bounds, dict) or type(port := bounds.get("First")) is not int
                or metadata_port(port) is None or type(bounds.get("Last")) is not int or bounds["Last"] != port):
            return set()
        ports.add(port)
    if len(ports) != len(details["Ports"]) or len(ports) > 32:
        return set()
    return {(str(address), port) for address in addresses for port in ports}


def native_service_routes(request, *, tcp=None, udp=None, configured_web=None):
    try:
        status, _ = request("/status?peers=false")
        if not isinstance(status, dict) or status.get("BackendState") != "Running":
            return None, {}
        name = node_name(status)
        if name is None or key_expiry(status["Self"], datetime.now(timezone.utc))[1]:
            return None, {}
        tags = status["Self"].get("Tags")
        if not isinstance(tags, list) or not any(isinstance(tag, str) and tag.startswith("tag:") for tag in tags):
            return None, {}
        config, _ = request("/serve-config")
        if not isinstance(config, dict):
            return None, {}
        dashboard = None
        web = settings_map(config, "Web")
        listening = [key.rpartition(":")[2] for key in web if key.startswith(name + ":")]
        if len(listening) == 1 and re.fullmatch(r"[1-9][0-9]{0,4}", listening[0]):
            listen = int(listening[0])
            mapped = loopback_handler(config, name, listen)
            if listen <= 65535 and mapped and dashboard_route(config, name, mapped) == ("ready", listen):
                dashboard = "https://" + name + (f":{listen}" if listen != 443 else "")
        configs = settings_map(config, "Services")
        if not configs:
            return dashboard, {}
        prefs, _ = request("/prefs")
        advertised = prefs.get("AdvertiseServices") if isinstance(prefs, dict) else None
        if not advertised or not isinstance(advertised, list):
            return dashboard, {}
        services, _ = request("/services")
        if not isinstance(services, dict):
            return dashboard, {}
        suffix = name.partition(".")[2]
        node_ips = status.get("TailscaleIPs")
        if not isinstance(node_ips, list):
            return dashboard, {}
        identifier = status["Self"].get("ID")
        approved = native_service_host_approvals(status)
        authorized = approved and isinstance(identifier, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", identifier)
        tcp_aliases = {}
        udp_aliases = {}
        portless_udp = {}
        aliases = {}
        for service, service_config in configs.items():
            label = SERVICE_NAME.fullmatch(service)
            if label is None or service not in advertised or not isinstance(service_config, dict):
                continue
            host = f"{label[1]}.{suffix}"
            if name == host or valid_dns(host) is None:
                continue
            if label[1].startswith("orbis-udp-"):
                if (udp is not None and dashboard and authorized and namespace_tcp_version(status)
                        and re.fullmatch(r"orbis-udp-[a-f0-9]{24}", label[1]) and service_config == {"Tun": True}
                        and service_config.get("Tun") is True):
                    private = private_udp_binding(config, service, host, services.get(service), approved, node_ips)
                    if private:
                        udp_aliases[host] = private
                    elif (addresses := portless_udp_service_addresses(config, service, host, services.get(service),
                                                                     approved, node_ips)):
                        portless_udp[host] = addresses
                continue
            if service_config.get("Tun"):
                continue
            if not label[1].startswith("orbis-tcp-") and not settings_map(config, "AllowFunnel").get(host + ":443"):
                port = loopback_handler(service_config, host, 443)
                details = services.get(service)
                address = service_website(details, service)
                if port and address and address not in node_ips:
                    if configured_web is not None:
                        configured_web[host] = (address, port)
                    if authorized and (addresses := approved_service_addresses(service, details, approved, node_ips)):
                        aliases[host] = (str(min(addresses, key=lambda ip: (ip.version, int(ip)))), port)
            if tcp is not None and authorized and ORBIS_APP_SERVICE.fullmatch(service):
                try:
                    tcp_aliases.update(private_tcp_forward(config, service_config, service, host, services.get(service),
                                                           approved, node_ips, unix=namespace_tcp_version(status)))
                except (TypeError, ValueError):
                    continue
        if tcp is not None and tcp_aliases:
            tcp.update({"identity": (name, identifier, True), "aliases": tcp_aliases})
        if udp is not None and (udp_aliases or portless_udp):
            udp.update({"identity": (name, identifier, True), "aliases": udp_aliases})
            if portless_udp:
                udp["portless"] = portless_udp
        return dashboard, aliases
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException, subprocess.SubprocessError):
        return None, {}


def native_node_identity(request):
    try:
        status, _ = request("/status?peers=false")
        return native_status_identity(status)
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException):
        return None


def native_status_identity(status):
    if not isinstance(status, dict) or status.get("BackendState") != "Running" or not (name := node_name(status)):
        return None
    actor = status["Self"]
    identifier = actor.get("ID")
    if (not isinstance(identifier, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", identifier)
            or key_expiry(actor, datetime.now(timezone.utc))[1]):
        return None
    tags = actor.get("Tags")
    tagged = isinstance(tags, list) and any(isinstance(tag, str) and tag.startswith("tag:") for tag in tags)
    return name, identifier, tagged


def bridge_member(value, name=MAIN_BRIDGE, *, allow_ipv6=False):
    network = settings_map(value, "networks").get(name)
    if not isinstance(network, dict):
        return None
    address, identifier = network.get("IPAddress"), network.get("NetworkID")
    if not isinstance(identifier, str) or not re.fullmatch(r"[a-f0-9]{64}", identifier):
        return None
    if isinstance(address, str) and private_ip(address):
        return identifier, address
    if allow_ipv6 and (address := app_bridge_address(network.get("GlobalIPv6Address"))) and address.version == 6:
        return identifier, str(address)
    return None


def private_controller_address(root, context, core):
    member = bridge_member(core, CORE_BRIDGE)
    identifier = core.get("id")
    if member is None or not isinstance(identifier, str) or not re.fullmatch(r"[a-f0-9]{64}", identifier):
        return None
    network = json.loads(docker_read(root, context, ["network", "inspect", "--format", "{{json .}}", member[0]]))
    labels = settings_map(network, "Labels")
    audited_root = labels.get("orbis.managed") == "true" and labels.get("io.orbis.root.sha256") == hashlib.sha256(os.fsencode(root)).hexdigest()
    # Docker may record the default bind address even on an internal bridge.
    # It applies to published ports only. This route uses the verified private
    # controller IP, never a published port or this address.
    options = settings_map(network, "Options")
    binding = "com.docker.network.bridge.host_binding_ipv4"
    if options:
        if set(options) != {binding} or not isinstance(options[binding], str):
            return None
        try:
            ipaddress.IPv4Address(options[binding])
        except ValueError:
            return None
    stock_compose = (labels.get("com.docker.compose.project") == "runtipi"
                     and labels.get("com.docker.compose.network") == "tipi_core_network")
    if (network.get("Id") != member[0] or network.get("Name") != CORE_BRIDGE
            or network.get("Scope") != "local" or network.get("Driver") != "bridge"
            or network.get("Internal") is not True or network.get("Ingress") is not False
            or not (audited_root or stock_compose)):
        return None
    endpoints = settings_map(network, "Containers")
    candidates = {"runtipi", "runtipi-db", "runtipi-queue"}
    for endpoint_id, endpoint in endpoints.items():
        if not re.fullmatch(r"[a-f0-9]{64}", endpoint_id) or not isinstance(endpoint, dict):
            return None
        name = endpoint.get("Name")
        if name not in candidates:
            return None
        candidates.remove(name)
        if (name == "runtipi") != (endpoint_id == identifier):
            return None
    if candidates == {"runtipi-queue"} and re.fullmatch(r"sha256:[a-f0-9]{64}", str(core.get("imageId"))):
        backend = json.loads(docker_read(root, context, ["image", "inspect", "--format",
            '{{json (index .Config.Labels "io.orbis.queue.backend")}}', core["imageId"]]))
        if backend == "postgres.v1":
            candidates.clear()
    if candidates or str(ipaddress.IPv4Interface(endpoints[identifier].get("IPv4Address")).ip) != member[1]:
        return None
    return member[1]


def local_proxy(root, context, *, container_port=TAILNET_CONTAINER_PORT):
    output = ('{"id":{{json .Id}},"running":{{json .State.Running}},"image":{{json .Config.Image}},'
              '"labels":{{json .Config.Labels}},"mounts":{{json .Mounts}},'
              '"ports":{{json .NetworkSettings.Ports}},"networks":{{json .NetworkSettings.Networks}}}')
    proxy = json.loads(docker_read(root, context, ["container", "inspect", "runtipi-reverse-proxy", "--format", output]))
    labels, mounts, image = proxy.get("labels"), proxy.get("mounts"), proxy.get("image")
    if (proxy.get("running") is not True or not isinstance(labels, dict) or not isinstance(mounts, list)
            or not isinstance(image, str) or not re.fullmatch(r"(?:docker\.io/library/)?traefik[:@][A-Za-z0-9._:-]{1,128}", image)
            or labels.get("com.docker.compose.project.working_dir") != str(root)
            or labels.get("com.docker.compose.service") != "runtipi-reverse-proxy"):
        return None
    binds = [mount for mount in mounts if isinstance(mount, dict) and mount.get("Destination") == "/etc/traefik"]
    if (len(binds) != 1 or binds[0].get("Source") != str(root / "traefik")
            or binds[0].get("Type") != "bind" or binds[0].get("RW") is not False):
        return None
    ports = settings_map(proxy, "ports")
    listener = ports.get(f"{container_port}/tcp")
    if (not isinstance(listener, list) or len(listener) != 1 or not isinstance(listener[0], dict)
            or listener[0].get("HostIp") != "127.0.0.1"
            or ports.get(f"{container_port}/udp") or ports.get("8080/tcp")):
        return None
    port = published_http_port(listener[0])
    bridge = bridge_member(proxy)
    identity = proxy.get("id")
    if port is None or bridge is None or not isinstance(identity, str) or not re.fullmatch(r"[a-f0-9]{64}", identity):
        return None
    return identity, bridge[0], bridge[1], port


def docker_nat_bridge(root, context, identifier, *, published_loopback=True, require_ipv6=False):
    version = json.loads(docker_read(root, context, ["version", "--format", "{{json .Server.Version}}"]))
    match = re.match(r"^([0-9]{1,4})\.[0-9]+\.[0-9]+(?:[-+].*)?$", version) if isinstance(version, str) else None
    if match is None or int(match[1]) < (28 if published_loopback else 25):
        return False
    bridge = json.loads(docker_read(root, context, ["network", "inspect", "--format", "{{json .}}", identifier]))
    opts = settings_map(bridge, "Options")
    return (bridge.get("Id") == identifier and bridge.get("Name") == MAIN_BRIDGE
            and bridge.get("Scope") == "local" and bridge.get("Driver") == "bridge"
            and bridge.get("Internal") is False and bridge.get("Ingress") is False
            and (not require_ipv6 or bridge.get("EnableIPv6") is True)
            and not opts.get("com.docker.network.bridge.trusted_host_interfaces")
            and all(opts.get(f"com.docker.network.bridge.gateway_mode_{family}", "nat") == "nat"
                    for family in ("ipv4", "ipv6")))


def docker_daemon_allows_loopback_only():
    """Require the stock local daemon socket and refuse direct routing or disabled filtering."""
    if sys.platform != "linux":
        return False
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(0.4)
        connection.connect("/var/run/docker.sock")
        pid, uid, _ = struct.unpack("3i", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i")))
    if uid != 0 or pid <= 0:
        return False
    if pid == 1 and Path(os.readlink("/proc/1/exe")).name == "systemd":
        # systemd's listener may be inherited by the daemon started with -H fd://.
        main = subprocess.run(["/usr/bin/systemctl", "show", "docker.service", "--property=MainPID", "--value"],
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=0.5).stdout.strip()
        if not re.fullmatch(rb"[1-9][0-9]{0,9}", main):
            return False
        pid = int(main)
        with open("/proc/net/unix", "rb") as sockets:
            table = sockets.read(2 * 1024 * 1024 + 1)
        if len(table) > 2 * 1024 * 1024:
            return False
        listeners = []
        for entry in table.splitlines():
            fields = entry.split()
            if (len(fields) == 8 and fields[3:5] == [b"00010000", b"0001"]
                    and fields[7] in {b"/var/run/docker.sock", b"/run/docker.sock"}):
                listeners.append("socket:[" + fields[6].decode("ascii") + "]")
        if len(listeners) != 1:
            return False
        with os.scandir(f"/proc/{pid}/fd") as descriptors:
            for descriptor in descriptors:
                try:
                    if os.readlink(descriptor.path) == listeners[0]:
                        break
                except FileNotFoundError:
                    continue
            else:
                return False
    if Path(os.readlink(f"/proc/{pid}/exe")).name != "dockerd":
        return False
    with open(f"/proc/{pid}/cmdline", "rb") as command:
        args = command.read(65537).rstrip(b"\0").split(b"\0")
    if sum(len(arg) for arg in args) > 65536:
        return False
    for arg in args[1:]:
        if (arg.partition(b"=")[0] in {b"--config-file", b"--allow-direct-routing", b"--default-network-opt"}
                or arg in {b"--iptables=false", b"--ip6tables=false", b"--iptables=0", b"--ip6tables=0"}):
            return False
    try:
        fd = os.open("/etc/docker/daemon.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return True
    with os.fdopen(fd, "rb") as config:
        details = os.fstat(config.fileno())
        if (not stat.S_ISREG(details.st_mode) or details.st_uid != 0 or details.st_mode & 0o022 or details.st_nlink != 1
                or details.st_size > 65536):
            return False
        body = config.read(65537)
    data = json.loads(body) if len(body) <= 65536 else None
    return (isinstance(data, dict) and data.get("allow-direct-routing", False) is False
            and data.get("iptables", True) is True and data.get("ip6tables", True) is True
            and not data.get("default-network-opts"))


def traefik_runtime(address, path, *, port=8080):
    connection = http.client.HTTPConnection(address, port, timeout=0.65)
    try:
        connection.request("GET", path, headers={"Connection": "close"})
        with connection.getresponse() as response:
            if response.status != 200 or not response.getheader("Content-Type", "").startswith("application/json"):
                return None
            # Traefik resets the pagination cursor to 1 on the final page.
            if path == "/api/entrypoints" and response.getheader("X-Next-Page") not in (None, "1"):
                return None
            body = response.read(8 * 1024 * 1024 + 1)
            return json.loads(body) if len(body) <= 8 * 1024 * 1024 else None
    finally:
        connection.close()


def default_isolated_entrypoint(entrypoint, name, port, *, host="", allow_default=False):
    if (not isinstance(entrypoint, dict) or entrypoint.get("name") != name
            or entrypoint.get("address") not in {f"{host}:{port}", f"{host}:{port}/tcp"}
            or (not allow_default and entrypoint.get("asDefault") is True) or entrypoint.get("reusePort")
            or entrypoint.get("proxyProtocol") is not None or entrypoint.get("http3") is not None):
        return False
    forwarded = settings_map(entrypoint, "forwardedHeaders")
    http = settings_map(entrypoint, "http")
    return (not any(forwarded.get(key) for key in ("insecure", "trustedIPs", "connection"))
            and http.get("redirections") is None and http.get("tls") is None and not http.get("middlewares"))


def stock_entrypoint_isolation(entries, *, name=TAILNET_ENTRYPOINT, port=TAILNET_CONTAINER_PORT):
    if not isinstance(entries, list) or not all(isinstance(entry, dict) and isinstance(entry.get("name"), str) for entry in entries):
        return False
    by_name = {entry["name"]: entry for entry in entries}
    defaults = {entry["name"] for entry in entries if entry.get("asDefault") is True}
    return (len(by_name) == len(entries) and defaults == {"web", "websecure"}
            and default_isolated_entrypoint(by_name.get(name), name, port))


def dedicated_gateway_present(root):
    # A conflicting entry cannot switch a previously approved Serve
    # route to a different listener.
    return os.path.lexists(ingress_mount_source(root))


def dedicated_runtime(root, context, member, runtime, *, dashboard):
    if member is None or not docker_nat_bridge(root, context, member[0], published_loopback=False):
        return None
    gateway = DedicatedIngress.inspect(root, context)
    if gateway is None:
        return None
    host = "127.0.0.1"
    expected = {TAILNET_ENTRYPOINT: gateway.appsPort, DASHBOARD_ENTRYPOINT: gateway.dashboardPort, "traefik": gateway.apiPort}
    entries = runtime(host, "/api/entrypoints", port=gateway.apiPort)
    if (not isinstance(entries, list) or len(entries) != len(expected)
            or not all(isinstance(entry, dict) and isinstance(entry.get("name"), str) for entry in entries)):
        return None
    by_name = {entry["name"]: entry for entry in entries}
    if not all(default_isolated_entrypoint(by_name.get(name), name, port, host=host, allow_default=name == "traefik")
               for name, port in expected.items()):
        return None
    data = runtime(host, "/api/rawdata", port=gateway.apiPort)
    if not isinstance(data, dict) or DedicatedIngress.inspect(root, context) != gateway:
        return None
    port = gateway.dashboardPort if dashboard else gateway.appsPort
    return DedicatedProxy(gateway.id, member[0], host, port), data


def ensure_dedicated_gateway(root, context, *, daemon=docker_daemon_allows_loopback_only):
    if not CONTEXT.fullmatch(context) or not daemon():
        return False
    endpoint = json.loads(docker_read(root, context, ["context", "inspect", context, "--format", "{{json .Endpoints.docker.Host}}"]))
    if endpoint not in {"unix:///var/run/docker.sock", "unix:///run/docker.sock"}:
        return False
    core, _ = owned_core_container(root, context)
    member = bridge_member(core) if core is not None else None
    return bool(member and private_controller_address(root, context, core)
                and docker_nat_bridge(root, context, member[0], published_loopback=False) and DedicatedIngress.ensure(root, context))


def enabled_runtime_object(value):
    return isinstance(value, dict) and value.get("status") == "enabled" and not value.get("error")


def active_on_tailnet(router, name=TAILNET_ENTRYPOINT):
    return isinstance(router, dict) and (name in (router.get("entryPoints") or []) or name in (router.get("using") or []))


def dashboard_config(name, service, url):
    if name is None or name != valid_dns(name):
        raise ValueError("The private Dashboard route has no verified host.")
    http = {
        "routers": {DASHBOARD_ENTRYPOINT: {
            "rule": f"Host(`{name}`)", "entryPoints": [DASHBOARD_ENTRYPOINT],
            "middlewares": [DASHBOARD_SCHEME], "service": service}},
        "middlewares": {DASHBOARD_SCHEME.removesuffix("@file"): {
            "headers": {"customRequestHeaders": {"X-Forwarded-Proto": "https", "Forwarded": ""}}}},
    }
    if url is not None:
        http["services"] = {service.removesuffix("@file"): {
            "loadBalancer": {"servers": [{"url": url}], "passHostHeader": True}}}
    return {"http": http}


def dashboard_route_file(name, address):
    if not private_ip(address):
        raise ValueError("The private Dashboard route has no verified backend.")
    return dashboard_config(name, DASHBOARD_ROUTE_NAME, f"http://{address}:3000")


DASHBOARD_OPERATION = re.compile(r"([a-f0-9]{8})-([a-f0-9]{4})-(4[a-f0-9]{3})-([89ab][a-f0-9]{3})-([a-f0-9]{12})")
DASHBOARD_HANDOFF_SERVICE = re.compile(r"orbis-maintenance-([a-f0-9]{8})([a-f0-9]{4})(4[a-f0-9]{3})([89ab][a-f0-9]{3})([a-f0-9]{12})@(file|docker)")
DASHBOARD_HANDOFF_ENDPOINT = "/_orbis/private-update-readiness"
DASHBOARD_HANDOFF_HEADER = "X-Orbis-Private-Update-Probe"


def dashboard_handoff_route(name, identifier, port):
    if not isinstance(identifier, str) or not DASHBOARD_OPERATION.fullmatch(identifier):
        raise ValueError("The private update route has no verified operation.")
    if port is not None and (type(port) is not int or not INGRESS_PORT_START <= port < INGRESS_PORT_END):
        raise ValueError("The private update route must use a protected loopback port.")
    provider = "docker" if port is None else "file"
    service = f"orbis-maintenance-{identifier.replace('-', '')}@{provider}"
    return dashboard_config(name, service, f"http://127.0.0.1:{port}" if port is not None else None)


def dashboard_target(data, service):
    config = settings_map(settings_map(settings_map(data, "http"), "services"), service.removesuffix("@file"))
    servers = settings_map(config, "loadBalancer").get("servers")
    if isinstance(servers, list) and len(servers) == 1 and isinstance(servers[0], dict):
        return servers[0].get("url")
    return None


def generated_dashboard_shape(data, *, handoff=None):
    router = settings_map(settings_map(settings_map(data, "http"), "routers"), DASHBOARD_ENTRYPOINT)
    name = exact_router_host(router.get("rule"))
    if name is None:
        return False
    service = router.get("service")
    if service == DASHBOARD_ROUTE_NAME:
        url = dashboard_target(data, service)
        backend = re.fullmatch(r"http://([0-9.]+):3000", url) if isinstance(url, str) else None
        return bool(backend and private_ip(backend[1]) and data == dashboard_route_file(name, backend[1]))
    match = DASHBOARD_HANDOFF_SERVICE.fullmatch(service) if isinstance(service, str) else None
    if handoff not in {"stock", "dedicated"} or match is None:
        return False
    identifier = "-".join(match.groups()[:5])
    if handoff == "stock":
        return match[6] == "docker" and data == dashboard_handoff_route(name, identifier, None)
    url = dashboard_target(data, service)
    port = re.fullmatch(r"http://127\.0\.0\.1:([0-9]{3,4})", url) if isinstance(url, str) else None
    return (match[6] == "file" and port is not None and INGRESS_PORT_START <= int(port[1]) < INGRESS_PORT_END
            and data == dashboard_handoff_route(name, identifier, int(port[1])))


def dashboard_runtime_matches(runtime, expected, *, require_active, reserved_name=None, responder_address=None):
    """Compare the live private Dashboard route without consuming its own public URL."""
    private_routers = settings_map(runtime, "routers")
    http = settings_map(expected or {}, "http")
    router = settings_map(settings_map(http, "routers"), DASHBOARD_ENTRYPOINT)
    host = reserved_name or exact_router_host(router.get("rule"))
    target = router.get("service", DASHBOARD_ROUTE_NAME)
    for identifier, other in private_routers.items():
        if not isinstance(other, dict):
            return False
        if active_on_tailnet(other, DASHBOARD_ENTRYPOINT):
            if (identifier != DASHBOARD_ROUTE_NAME or not router or any(other.get(key) != item for key, item in router.items())
                    or other.get("tls") is not None or other.get("parentRefs")
                    or (other.get("using") or []) not in ([], [DASHBOARD_ENTRYPOINT])
                    or (require_active and (not enabled_runtime_object(other) or other.get("using") != [DASHBOARD_ENTRYPOINT]))):
                return False
        else:
            service = other.get("service")
            middlewares = other.get("middlewares") or []
            relative = identifier.endswith("@file") and (
                service == DASHBOARD_ENTRYPOINT or DASHBOARD_SCHEME.removesuffix("@file") in middlewares)
            if (identifier == DASHBOARD_ROUTE_NAME or service == DASHBOARD_ROUTE_NAME or DASHBOARD_SCHEME in middlewares
                    or relative or (host and host in str(other.get("rule", "")).lower())):
                return False
        if any(parent in {DASHBOARD_ROUTE_NAME, DASHBOARD_ENTRYPOINT} for parent in (other.get("parentRefs") or [])):
            return False
    if any(active_on_tailnet(other, DASHBOARD_ENTRYPOINT) for key in ("tcpRouters", "udpRouters")
           for other in settings_map(runtime, key).values()):
        return False
    scheme = settings_map(runtime, "middlewares").get(DASHBOARD_SCHEME)
    service = settings_map(runtime, "services").get(target)
    if require_active and (DASHBOARD_ROUTE_NAME not in private_routers
                           or not enabled_runtime_object(scheme) or not enabled_runtime_object(service)):
        return False
    if scheme is not None:
        expected_scheme = settings_map(http, "middlewares").get(DASHBOARD_SCHEME.removesuffix("@file"))
        if (not isinstance(scheme, dict) or not set(scheme.get("usedBy", [])) <= {DASHBOARD_ROUTE_NAME}
                or {key: item for key, item in scheme.items() if key not in {"status", "usedBy"}} != expected_scheme):
            return False
    if service is not None:
        if target.endswith("@docker"):
            public = {target.removesuffix("@docker") + "-dashboard" + suffix + "@docker" for suffix in ("", "-secure")}
            return (private_ip(responder_address) and managed_web_backend(service, f"http://{responder_address}:3000")
                    and set(service.get("usedBy", [])) <= {DASHBOARD_ROUTE_NAME, *public})
        if (not isinstance(service, dict) or not set(service.get("usedBy", [])) <= {DASHBOARD_ROUTE_NAME}
                or set(service) - {"loadBalancer", "status", "serverStatus", "usedBy", "error"}):
            return False
        intended = settings_map(settings_map(settings_map(http, "services"), target.removesuffix("@file")), "loadBalancer")
        actual = dict(settings_map(service, "loadBalancer"))
        if actual.get("strategy") == "wrr":
            actual.pop("strategy")
        if actual.get("responseForwarding") == {"flushInterval": "100ms"}:
            actual.pop("responseForwarding")
        if not intended or actual != intended:
            return False
        url = actual["servers"][0]["url"]
        if require_active and settings_map(service, "serverStatus").get(url) not in (None, "UP"):
            return False
    return True


def dashboard_gateway(root, context, *, daemon=docker_daemon_allows_loopback_only, runtime=traefik_runtime):
    try:
        endpoint = json.loads(docker_read(root, context, ["context", "inspect", context, "--format", "{{json .Endpoints.docker.Host}}"]))
        if endpoint not in {"unix:///var/run/docker.sock", "unix:///run/docker.sock"} or not daemon():
            return None
        if dedicated_gateway_present(root):
            core, app_root = owned_core_container(root, context)
            member = bridge_member(core) if core is not None else None
            controller = private_controller_address(root, context, core) if member else None
            if controller is None:
                return None
            gateway = dedicated_runtime(root, context, member, runtime, dashboard=True)
            if gateway is None:
                return None
            newest, newest_root = owned_core_container(root, context)
            if (newest is None or newest_root != app_root or newest.get("id") != core.get("id")
                    or bridge_member(newest) != member or private_controller_address(root, context, newest) != controller):
                return None
            return gateway[0], controller, gateway[1]
        proxy = local_proxy(root, context, container_port=DASHBOARD_CONTAINER_PORT)
        if proxy is None or not docker_nat_bridge(root, context, proxy[1]):
            return None
        core, _ = owned_core_container(root, context)
        core_member = bridge_member(core) if core is not None else None
        if core_member is None or core_member[0] != proxy[1] or core_member[1] == proxy[2]:
            return None
        entries = runtime(proxy[2], "/api/entrypoints")
        if not stock_entrypoint_isolation(entries, name=DASHBOARD_ENTRYPOINT, port=DASHBOARD_CONTAINER_PORT):
            return None
        configuration = runtime(proxy[2], "/api/rawdata")
        if not isinstance(configuration, dict) or local_proxy(root, context, container_port=DASHBOARD_CONTAINER_PORT) != proxy:
            return None
        return proxy, core_member[1], configuration
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException, subprocess.SubprocessError, struct.error):
        return None


def free_dashboard_responder_port():
    upper = ingress_protected_port_end()
    candidates = list(range(INGRESS_PORT_START, upper))
    secrets.SystemRandom().shuffle(candidates)
    for port in candidates:
        try:
            with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
                listener.bind((INGRESS_LOOPBACK, port))
            return port
        except OSError as error:
            if error.errno != errno.EADDRINUSE:
                raise
    raise ValueError("No protected loopback port is available for private update progress.")


def capture_dashboard_handoff(root, context, source):
    """Capture only the existing owned private Dashboard, before any update effect."""
    dedicated = dedicated_gateway_present(root)
    path = Path(ingress_mount_source(root)) if dedicated else root / "traefik"
    if not os.path.lexists(path / "dynamic" / DASHBOARD_ROUTE_FILE):
        return None
    gateway = dashboard_gateway(root, context)
    if gateway is None:
        return None
    try:
        observed = dashboard_setup_observation(local_request)
    except (OSError, ValueError, http.client.HTTPException):
        # A disconnected optional tailnet must not prevent a local update.
        return None
    if observed is None:
        return None
    proxy, address, runtime = gateway
    name, config, _etag = observed
    if dashboard_route(config, name, proxy[3])[0] != "ready":
        return None
    source_networks = source["container"]["NetworkSettings"]["Networks"]
    source_bridge = source_networks.get(MAIN_BRIDGE, {}).get("NetworkID")
    source_address = source_networks.get(CORE_BRIDGE if dedicated else MAIN_BRIDGE, {}).get("IPAddress")
    if source["overlay"]["network"] != MAIN_BRIDGE or source_bridge != proxy[1] or source_address != address:
        raise ValueError("The private Dashboard and update responder do not share the verified installation.")
    if dedicated != isinstance(proxy, DedicatedProxy) or (not dedicated and proxy[0] != source["overlay"]["proxyId"]):
        raise ValueError("The private Dashboard gateway changed during update preparation.")
    canonical = dashboard_route_file(name, address)
    with tailnet_dynamic_directory(root, dedicated=dedicated) as directory:
        _body, old, _details = read_tailnet_file(directory, name=DASHBOARD_ROUTE_FILE, shape=generated_dashboard_shape)
        if old != canonical or not dashboard_runtime_matches(runtime, canonical, require_active=True):
            raise ValueError("The private Dashboard route needs review before the update.")
    if dedicated and not docker_nat_bridge(root, context, source_bridge):
        # Retain local update support when secure Docker publishing is absent.
        return None
    return {"name": name, "gatewayId": proxy[0], "bridge": source_bridge, "listen": proxy[3], "source": address,
            "kind": "dedicated" if dedicated else "stock", "responderPort": free_dashboard_responder_port() if dedicated else None}


def dashboard_handoff_settings(record):
    handoff = record.get("tailnetDashboard")
    if handoff is None:
        return None
    if (type(handoff) is not dict or set(handoff) != {"name", "gatewayId", "bridge", "listen", "source", "kind", "responderPort"}
            or handoff["kind"] not in {"stock", "dedicated"} or not private_ip(handoff["source"])
            or any(not isinstance(handoff[key], str) or not re.fullmatch(r"[a-f0-9]{64}", handoff[key]) for key in ("gatewayId", "bridge"))
            or type(handoff["listen"]) is not int or not 1 <= handoff["listen"] <= 65535
            or (handoff["kind"] == "dedicated") != (handoff["responderPort"] is not None)
            or handoff["listen"] == handoff["responderPort"]
            or not isinstance(record.get("nonce"), str) or not re.fullmatch(r"[a-f0-9]{64}", record["nonce"])):
        raise ValueError("The private update route has invalid protected settings.")
    temporary = dashboard_handoff_route(handoff["name"], record["id"], handoff["responderPort"])
    challenge = hashlib.sha256(f"orbis.private-update-probe.v1\n{record['id']}\n{record['nonce']}".encode("ascii")).hexdigest()
    return handoff, temporary, challenge


def dashboard_handoff_runtime(root, context, handoff):
    endpoint = json.loads(docker_read(root, context, ["context", "inspect", context, "--format", "{{json .Endpoints.docker.Host}}"]))
    dedicated = handoff["kind"] == "dedicated"
    if (endpoint not in INGRESS_SAFE_ENDPOINTS or dedicated_gateway_present(root) != dedicated
            or not docker_daemon_allows_loopback_only() or not docker_nat_bridge(root, context, handoff["bridge"])):
        raise ValueError("The private update gateway no longer has its reviewed isolation.")
    if dedicated:
        if handoff["responderPort"] >= ingress_protected_port_end():
            raise ValueError("The private update loopback port is no longer protected.")
        gateway = dedicated_runtime(root, context, (handoff["bridge"], None), traefik_runtime, dashboard=True)
        proxy, runtime = gateway if gateway is not None else (None, None)
    else:
        proxy = local_proxy(root, context, container_port=DASHBOARD_CONTAINER_PORT)
        entries = traefik_runtime(proxy[2], "/api/entrypoints") if proxy else None
        runtime = (traefik_runtime(proxy[2], "/api/rawdata")
                   if stock_entrypoint_isolation(entries, name=DASHBOARD_ENTRYPOINT, port=DASHBOARD_CONTAINER_PORT) else None)
        if proxy and local_proxy(root, context, container_port=DASHBOARD_CONTAINER_PORT) != proxy:
            raise ValueError("The private update gateway changed during inspection.")
    if (proxy is None or (proxy[0], proxy[1], proxy[3]) != (handoff["gatewayId"], handoff["bridge"], handoff["listen"])
            or not isinstance(runtime, dict)):
        raise ValueError("The private update gateway no longer matches its reviewed identity.")
    return runtime


def dashboard_responder_probe(port, name, challenge):
    connection = http.client.HTTPConnection(INGRESS_LOOPBACK, port, timeout=0.6)
    try:
        connection.request("HEAD", DASHBOARD_HANDOFF_ENDPOINT,
                           headers={"Host": name, "Connection": "close", DASHBOARD_HANDOFF_HEADER: challenge})
        with connection.getresponse() as response:
            return response.status == 204 and response.getheader("Cache-Control") == "no-store"
    except (OSError, http.client.HTTPException):
        return False
    finally:
        connection.close()


def switch_dashboard_handoff(root, context, record, responder, *, release=False):
    """Change the same managed router and wait for the reviewed backend to answer."""
    settings = dashboard_handoff_settings(record)
    if settings is None:
        return
    handoff, temporary, challenge = settings
    name, port, dedicated = handoff["name"], handoff["listen"], handoff["kind"] == "dedicated"
    original = dashboard_route_file(name, handoff["source"])
    # A crash may leave the written route one generation ahead of the watcher.
    # The file and live router may independently match either exact endpoint.
    chosen = dashboard_gateway(root, context) if release else None
    if release and (chosen is None or (chosen[0][0], chosen[0][1], chosen[0][3]) !=
                    (handoff["gatewayId"], handoff["bridge"], port)):
        raise ValueError("The healthy private Dashboard destination could not be verified.")
    desired = dashboard_route_file(name, chosen[1]) if release else temporary
    responder_address = None
    if not dedicated:
        member = bridge_member({"networks": responder["NetworkSettings"]["Networks"]})
        if member is not None and member[0] == handoff["bridge"]:
            responder_address = member[1]
    if not release and dedicated:
        expected = {"3000/tcp": [{"HostIp": INGRESS_LOOPBACK, "HostPort": str(handoff["responderPort"])}]}
        if (responder["NetworkSettings"].get("Ports") != expected
                or not dashboard_responder_probe(handoff["responderPort"], name, challenge)):
            raise ValueError("The protected loopback port does not reach the update responder.")
    if not release and not dedicated and not responder_address:
        raise ValueError("The private update responder has no verified Docker endpoint.")
    with tailnet_dynamic_directory(root, dedicated=dedicated) as directory:
        shape = lambda data: generated_dashboard_shape(data, handoff=handoff["kind"])
        previous, old, details = read_tailnet_file(directory, name=DASHBOARD_ROUTE_FILE, shape=shape)
        if old not in (original, temporary, desired):
            raise ValueError("The private Dashboard file changed outside the update.")
        runtime = dashboard_handoff_runtime(root, context, handoff)
        options = {"require_active": True, "responder_address": responder_address}
        prior_options = {**options, "require_active": not release}
        if not any(dashboard_runtime_matches(runtime, candidate, **prior_options) for candidate in (old, desired, original, temporary)):
            raise ValueError("The private Dashboard router changed outside the update.")
        content = route_file_bytes(desired)
        if previous != content:
            write_tailnet_file(directory, content, details, name=DASHBOARD_ROUTE_FILE)
        deadline = time.monotonic() + 5
        while True:
            runtime = dashboard_handoff_runtime(root, context, handoff)
            if dashboard_runtime_matches(runtime, desired, **options):
                if release:
                    try:
                        if healthy_dashboard(http.client.HTTPConnection(INGRESS_LOOPBACK, port, timeout=0.8), name):
                            return
                    except (OSError, ValueError, http.client.HTTPException):
                        pass
                elif dashboard_responder_probe(port, name, challenge):
                    return
            if time.monotonic() >= deadline:
                raise ValueError("The private Dashboard gateway did not confirm the update route.")
            time.sleep(0.2)


def router_name(urn):
    return "orbis-tailnet-" + urn_digest(urn) + "@file"


def urn_digest(urn):
    return hashlib.sha256(urn.encode("ascii")).hexdigest()[:24]


def native_app_alias(identity, urn):
    name, node_id, _tagged = identity
    digest = hashlib.sha256(f"orbis-native-service-v1\n{node_id}\n{urn}".encode("ascii")).hexdigest()[:24]
    return valid_dns(f"orbis-app-{digest}.{name.partition('.')[2]}")


def native_tcp_alias(identity, urn, mixed_web):
    alias = native_app_alias(identity, urn)
    return alias.replace("orbis-app-", "orbis-tcp-", 1) if alias and mixed_web else alias


def native_udp_alias(identity, urn):
    alias = native_app_alias(identity, urn)
    return alias.replace("orbis-app-", "orbis-udp-", 1) if alias else None


def route_middleware(core_address):
    return {
        TAILNET_SCHEME.removesuffix("@file"): {"headers": {"customRequestHeaders": {"X-Forwarded-Proto": "https", "Forwarded": ""}}},
        TAILNET_AUTH.removesuffix("@file"): {"forwardAuth": {
            "address": f"http://{core_address}:3000/api/auth/traefik", "trustForwardHeader": True,
            "authRequestHeaders": ["Cookie", "X-Forwarded-Proto"], "maxResponseBodySize": 8192}},
    }


def exact_router_host(rule):
    match = re.fullmatch(r"Host\(`([a-z0-9.-]{1,253})`\)", rule) if isinstance(rule, str) else None
    return valid_dns(match[1]) if match else None


def exact_web_backend(service, backend):
    return (enabled_runtime_object(service) and not set(service) - {"loadBalancer", "status", "serverStatus", "usedBy"}
            and settings_map(service, "loadBalancer").get("servers") == [{"url": backend}]
            and settings_map(service, "serverStatus").get(backend) in (None, "UP"))


def managed_web_backend(service, backend):
    if not exact_web_backend(service, backend):
        return False
    config = dict(settings_map(service, "loadBalancer"))
    if config.get("strategy") == "wrr":
        config.pop("strategy")
    if config.get("responseForwarding") == {"flushInterval": "100ms"}:
        config.pop("responseForwarding")
    return config == {"servers": [{"url": backend}], "passHostHeader": True}

def protected_web_services(owned, bridge):
    services = defaultdict(list)
    for urn, app in owned:
        labels = app["labels"]
        name, _, store = urn.partition(":")
        service = f"{name}-{store}"
        target = labeled_web_port(urn, labels)
        member = bridge_member(app, allow_ipv6=True)
        if not member or member[0] != bridge or not uses_orbis_auth(labels) or target is None:
            continue
        services[service + "@docker"].append((urn, app_bridge_url("http", member[1], target)))
    return services


def unique_json(text):
    def fields(pairs):
        value = dict(pairs)
        if len(value) != len(pairs):
            raise ValueError("Duplicate metadata field.")
        return value
    return json.loads(text, object_pairs_hook=fields)


def installed_app_file(root, app_root, urn, filename):
    name, _, store = urn.partition(":")
    if (not APP_PART.fullmatch(name) or not APP_PART.fullmatch(store)
            or app_root not in {str(root / "apps"), str(root / "data" / "apps")}):
        return None
    parts = (*Path(app_root).relative_to(root).parts, store, name)
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC | os.O_NOFOLLOW
    with installed_app_directory(root, parts, flags) as directory:
        try:
            fd = os.open(filename, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC | os.O_NOFOLLOW, dir_fd=directory)
        except FileNotFoundError:
            return None
        with os.fdopen(fd, "rb") as source:
            details = os.fstat(source.fileno())
            if (not stat.S_ISREG(details.st_mode) or details.st_nlink != 1 or details.st_mode & 0o022
                    or details.st_uid not in {0, os.fstat(directory).st_uid} or details.st_size > MAX_JSON):
                raise ValueError("Unreviewed installed app metadata.")
            data = source.read(MAX_JSON + 1)
            if len(data) > MAX_JSON:
                raise ValueError("Installed app metadata exceeds its limit.")
            return data.decode()


@contextmanager
def installed_app_directory(root, parts, flags):
    held = []
    try:
        held.append(os.open(root, flags))
        owners = {0, os.fstat(held[0]).st_uid}
        for part in parts:
            held.append(os.open(part, flags, dir_fd=held[-1]))
            details = os.fstat(held[-1])
            if details.st_mode & 0o022 or details.st_uid not in owners:
                raise ValueError("Unreviewed installed app directory.")
        yield held[-1]
    finally:
        for descriptor in reversed(held):
            os.close(descriptor)


def metadata_port(value):
    if type(value) is int:
        return value if 1 <= value <= 65535 else None
    if isinstance(value, str) and re.fullmatch(r"[1-9][0-9]{0,4}", value):
        return metadata_port(int(value))
    return None


def yaml_main_service(text):
    """Read literal catalog v1/v2 main-service metadata without evaluating Compose."""
    fields, services, children = {}, {}, {}
    section = name = None
    in_metadata = False
    for line in text.splitlines():
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        if "\t" in line or re.search(r"(?:^|\s)(?:[&*!][^\s]+|<<:)", line):
            return None
        indent = len(line) - len(line.lstrip(" "))
        if indent > 6:
            continue
        key, sep, value = line.strip().partition(":")
        if not sep:
            if indent == 0:
                return None
            continue
        value = value.partition(" #")[0].strip()
        key = key.strip("'\"")
        if indent == 0:
            if key in fields or key in {"include", "extends"}:
                return None
            fields[key] = value
            section, name, in_metadata = key, None, False
        elif indent == 2 and section == "x-runtipi":
            if key in children or key == "overrides":
                return None
            children[key] = value
        elif indent == 2 and section == "services":
            if not APP_PART.fullmatch(key) or key in services or value:
                return None
            name, in_metadata = key, False
            services[name] = {}
        elif indent == 4 and section == "services" and name:
            if key == "extends":
                return None
            in_metadata = key == "x-runtipi"
            if in_metadata:
                if value or services[name]:
                    return None
                services[name]["x-runtipi"] = True
        elif indent == 6 and in_metadata:
            if key in services[name]:
                return None
            services[name][key] = value
    if fields.get("services") != "" or fields.get("x-runtipi") != "" or children.get("schema_version") not in {"1", "2"}:
        return None
    if any(values.get("is_main", "false") not in {"true", "false"} for values in services.values()):
        return None
    main = [(name, metadata_port(values.get("internal_port", "").strip("'\"")))
            for name, values in services.items() if values.get("is_main") == "true"]
    return main[0] if len(main) == 1 and main[0][1] else None


def installed_web_target(root, app_root, urn, containers):
    config_text = installed_app_file(root, app_root, urn, "config.json")
    config = unique_json(config_text) if config_text is not None else None
    if (not isinstance(config, dict) or config.get("available") is not True
            or config.get("no_gui", False) is not False or type(config.get("https", False)) is not bool):
        return None
    scheme = "https" if config.get("https", False) else "http"
    yaml = installed_app_file(root, app_root, urn, "docker-compose.yml")
    source = yaml_main_service(yaml) if yaml is not None else None
    if yaml is None or not re.search(r"^['\"]?x-runtipi['\"]?\s*:", yaml, re.MULTILINE):
        raw = installed_app_file(root, app_root, urn, "docker-compose.json")
        if raw is not None:
            manifest = unique_json(raw)
            items = manifest.get("services") if isinstance(manifest, dict) else None
            if isinstance(items, list):
                mains = [(item.get("name"), metadata_port(item.get("internalPort"))) for item in items
                         if isinstance(item, dict) and item.get("isMain") is True]
                if len(mains) == 1:
                    source = mains[0]
    if source is not None:
        owner, port = source
        if not isinstance(owner, str) or not APP_PART.fullmatch(owner) or not port:
            return None
        if yaml and re.search(r"^['\"]?x-orbis-umbrel['\"]?\s*:", yaml, re.MULTILINE):
            # The installed Umbrel builder namespaces every generated service on the shared bridge.
            owner = f"umbrel_{urn_digest(urn)[:20]}_{owner}"
        matches = [app for app in containers if app["labels"].get("com.docker.compose.service") == owner]
        return (matches[0], port, scheme) if len(matches) == 1 else None
    labeled = [(app, port) for app in containers if (port := labeled_web_port(urn, app["labels"])) is not None]
    if labeled:
        return (*labeled[0], scheme) if len(labeled) == 1 else None
    configured = metadata_port(config.get("port"))
    matches = []
    for app in containers:
        for protocol, bindings in settings_map(app, "ports").items():
            target, _, transport = protocol.partition("/")
            if (configured and transport == "tcp" and (port := metadata_port(target)) and isinstance(bindings, list)
                    and any(published_http_port(binding) == configured for binding in bindings)):
                matches.append((app, port))
    return (*matches[0], scheme) if len(matches) == 1 else None


def web_protocol_hint(value):
    return isinstance(value, str) and value.lower() in {"http", "https", "h2", "h2c", "http2", "http3", "grpc", "grpcs", "ws", "wss", "websocket"}


def literal_app_port_pair(declaration, *, namespace=False, mixed_web=False, transport="tcp"):
    if isinstance(declaration, str):
        # Stock DNS apps can configure the bind interface, but their ports are literal.
        # Namespace inventory below still requires the matching live Docker publication.
        match = re.fullmatch(
            r"(?:([0-9.]+|\[[0-9A-Fa-f:]+\]|\$\{NETWORK_INTERFACE:-0\.0\.0\.0\}):)?"
            r"([1-9][0-9]{0,4}):([1-9][0-9]{0,4})(?:/(tcp|udp))?",
            declaration,
        )
        if not match or (match[4] or "tcp") != transport:
            return None
        address, published, target = match.groups()[:3]
        address = address[1:-1] if address and address.startswith("[") else address or "127.0.0.1"
    elif (isinstance(declaration, dict) and declaration.get("protocol", "tcp") == transport
          and not set(declaration) - {"published", "target", "host_ip", "protocol", "mode", "name", "app_protocol"}):
        if mixed_web and web_protocol_hint(declaration.get("app_protocol")):
            return None
        address = declaration.get("host_ip", "127.0.0.1")
        published, target = declaration.get("published"), declaration.get("target")
    else:
        return None
    if address != "127.0.0.1" and not (namespace and isinstance(address, str)
                                       and (address in ("0.0.0.0", "::", "::1", "${NETWORK_INTERFACE:-0.0.0.0}")
                                            or app_bridge_address(address))):
        return None
    port, container = metadata_port(published), metadata_port(target)
    return (port, container) if port and container else None


def yaml_port_token(value):
    if len(value) >= 2 and value[0] in "'\"" and value[-1] == value[0]:
        return value[1:-1]
    return value


def yaml_app_port_declarations(text, *, namespace=False, mixed_web=False, transport="tcp"):
    """Read literal TCP publications, including the Compose default protocol."""
    top, schema, services = {}, {}, {}
    section = name = None
    port_indent = None
    ports = None
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        if "\t" in line or re.search(r"(?:^|\s)(?:[&*!][^\s]+|<<:)", line):
            return set()
        indent = len(line) - len(line.lstrip(" "))
        if ports is not None and indent in (4, 6) and stripped.startswith("- "):
            if port_indent is not None and indent != port_indent:
                return set()
            port_indent = indent
            item = stripped[2:].partition(" #")[0].strip()
            start = re.fullmatch(r"([a-z_]+):(?: (.+))?", item)
            ports.append({start[1]: yaml_port_token(start[2] or "")} if start else yaml_port_token(item))
            continue
        if ports and port_indent is not None and indent == port_indent + 2 and isinstance(ports[-1], dict):
            field = re.fullmatch(r"([a-z_]+): (.+)", stripped.partition(" #")[0])
            if not field or field[1] in ports[-1]:
                return set()
            ports[-1][field[1]] = yaml_port_token(field[2])
            continue
        key, separator, value = stripped.partition(":")
        if not separator:
            if indent == 0:
                return set()
            continue
        key, value = key.strip("'\""), value.partition(" #")[0].strip()
        if indent == 0:
            if key in top or key in {"include", "extends"}:
                return set()
            top[key] = value
            section, name, ports = key, None, None
        elif indent == 2 and section == "x-runtipi":
            if key in schema or key == "overrides":
                return set()
            schema[key] = value
        elif indent == 2 and section == "services":
            if not APP_PART.fullmatch(key) or key in services or value:
                return set()
            name, ports = key, None
            services[name] = {}
        elif indent == 4 and section == "services" and name:
            if key in services[name] or key == "extends":
                return set()
            ports = [] if key == "ports" and not value else None
            services[name][key] = ports if ports is not None else value
            port_indent = None
    if top.get("services") != "" or top.get("x-runtipi") != "" or schema.get("schema_version") not in {"1", "2"}:
        return set()
    return {(name, *pair) for name, fields in services.items() if isinstance(fields.get("ports"), list)
            for item in fields["ports"]
            if (pair := literal_app_port_pair(item, namespace=namespace, mixed_web=mixed_web, transport=transport)) is not None}


def installed_app_port_declarations(root, app_root, urn, *, namespace=False, web_target=None, transport="tcp"):
    config_text = installed_app_file(root, app_root, urn, "config.json")
    config = unique_json(config_text) if config_text is not None else None
    if not isinstance(config, dict) or config.get("available") is not True:
        return set()
    mixed_web = namespace and web_target is not None and config.get("no_gui", False) is False
    if config.get("no_gui") is not True and not mixed_web:
        return set()
    # Additional ports for a web app must be separate from its known web listener.
    web_publication = metadata_port(config.get("port")) if mixed_web else None
    web_service = web_target[0]["labels"].get("com.docker.compose.service") if mixed_web else None
    web_port = web_target[1] if mixed_web else None
    yaml = installed_app_file(root, app_root, urn, "docker-compose.yml")
    if yaml is not None and re.search(r"^['\"]?x-runtipi['\"]?\s*:", yaml, re.MULTILINE):
        declarations = yaml_app_port_declarations(yaml, namespace=namespace, mixed_web=mixed_web, transport=transport)
    else:
        declarations = legacy_app_port_declarations(root, app_root, urn, namespace=namespace, transport=transport)
    return {(service, published, target) for service, published, target in declarations
            if published != web_publication and (service, target) != (web_service, web_port)}


def legacy_app_port_declarations(root, app_root, urn, *, namespace, transport):
    raw = installed_app_file(root, app_root, urn, "docker-compose.json")
    manifest = unique_json(raw) if raw is not None else None
    items = manifest.get("services") if isinstance(manifest, dict) else None
    if not isinstance(items, list):
        return set()
    names = [item.get("name") for item in items if isinstance(item, dict)]
    if len(names) != len(items) or not all(isinstance(name, str) and APP_PART.fullmatch(name) for name in names) or len(set(names)) != len(names):
        return set()
    declarations = set()
    for item in items:
        ports = item.get("addPorts")
        if not isinstance(ports, list):
            continue
        for port in ports:
            if not isinstance(port, dict):
                continue
            tcp, udp = port.get("tcp", False), port.get("udp", False)
            if type(tcp) is bool and type(udp) is bool and (udp if transport == "udp" else tcp or not udp):
                pair = literal_app_port_pair({"protocol": transport, "published": port.get("hostPort"),
                    "target": port.get("containerPort"), "host_ip": port.get("interface", "127.0.0.1")},
                    namespace=namespace, transport=transport)
                if pair:
                    declarations.add((item["name"], *pair))
    return declarations


def protected_tcp_publishers(root, context, *, daemon=docker_daemon_allows_loopback_only, selected_ports=None):
    """Index exact running app publications that are safe for private raw forwarding."""
    if not daemon():
        return {}
    endpoint = json.loads(docker_read(root, context, ["context", "inspect", context, "--format", "{{json .Endpoints.docker.Host}}"]))
    if endpoint not in {"unix:///var/run/docker.sock", "unix:///run/docker.sock"}:
        return {}
    core, owned = owned_app_containers(root, context)
    member = bridge_member(core) if core is not None else None
    if member is None or not docker_nat_bridge(root, context, member[0]):
        return {}
    upper = ingress_protected_port_end()
    by_urn, publishers = defaultdict(list), defaultdict(list)
    for urn, app in owned:
        by_urn[urn].append(app)
        for protocol, bindings in settings_map(app, "ports").items():
            if protocol.endswith("/tcp") and isinstance(bindings, list):
                for binding in bindings:
                    if isinstance(binding, dict) and (port := metadata_port(binding.get("HostPort"))) is not None:
                        publishers[port].append((urn, app.get("id")))
    private_ports = defaultdict(dict)
    for port, owners in publishers.items():
        if port < upper and len(owners) == 1 and (selected_ports is None or port in selected_ports):
            urn, owner = owners[0]
            private_ports[urn][port] = owner
    matches = defaultdict(list)
    for urn, apps in by_urn.items():
        dedicated = private_ports.get(urn)
        if not dedicated or any(uses_orbis_auth(app["labels"]) for app in apps):
            continue
        try:
            declarations = installed_app_port_declarations(root, core.get("app_root"), urn)
        except (OSError, ValueError, TypeError, AttributeError):
            continue
        for app in apps:
            if not isinstance(app.get("id"), str) or not re.fullmatch(r"[a-f0-9]{64}", app["id"]):
                continue
            bridge = bridge_member(app)
            if not bridge or bridge[0] != member[0]:
                continue
            service = app["labels"].get("com.docker.compose.service")
            for declared, published, target in declarations:
                binding = settings_map(app, "ports").get(f"{target}/tcp")
                if (service == declared and dedicated.get(published) == app["id"]
                        and binding == [{"HostIp": "127.0.0.1", "HostPort": str(published)}]):
                    matches[(urn, published)].append(app["id"])
    return {key: owners[0] for key, owners in matches.items() if len(owners) == 1}


PRIVATE_APP_TCP_DIR = Path("/run/orbis/tailnet-apps")


class NamespaceAppPublisher(NamedTuple):
    owner: str
    pid: int
    sandbox: str
    address: str
    target: int
    path: Path
    mixed_web: bool = False


def namespace_tcp_path(root, urn, service, published, target, *, mixed_web=False):
    scope = b"\0mixed-web" if mixed_web else b""
    name = hashlib.sha256(os.fsencode(root) + f"\0{urn}\0{service}\0{published}\0{target}".encode() + scope).hexdigest()[:32]
    return PRIVATE_APP_TCP_DIR / (name + ".sock")


def namespace_tcp_version(status):
    version = status.get("Version")
    match = re.fullmatch(r"1\.(\d{1,4})\.(\d{1,4})(?:-t[a-f0-9]+(?:-g[a-f0-9]+)?)?", version) if isinstance(version, str) else None
    return bool(match and int(match[1]) % 2 == 0 and (int(match[1]), int(match[2])) >= (104, 4))


def namespace_app_publishers(root, context, *, daemon=docker_daemon_allows_loopback_only, transport="tcp"):
    if not hasattr(os, "pidfd_open") or not daemon():
        return {}
    endpoint = json.loads(docker_read(root, context, ["context", "inspect", context, "--format", "{{json .Endpoints.docker.Host}}" ]))
    if endpoint not in {"unix:///var/run/docker.sock", "unix:///run/docker.sock"}:
        return {}
    core, owned = owned_app_containers(root, context)
    member = bridge_member(core, allow_ipv6=True) if core is not None else None
    if member is None or not docker_nat_bridge(root, context, member[0], published_loopback=False):
        return {}
    by_urn, matches = defaultdict(list), defaultdict(list)
    ipv6_enabled = None
    for urn, app in owned:
        by_urn[urn].append(app)
    for urn, apps in by_urn.items():
        if any(uses_orbis_auth(app["labels"]) for app in apps):
            continue
        try:
            web = installed_web_target(root, core["app_root"], urn, apps)
            declarations = installed_app_port_declarations(root, core["app_root"], urn, namespace=True, web_target=web,
                                                      transport=transport)
        except (OSError, ValueError, TypeError, AttributeError):
            continue
        for app in apps:
            owner, pid, sandbox, mode = (app.get(field) for field in ("id", "pid", "sandbox", "mode"))
            bridge = bridge_member(app, allow_ipv6=True)
            if (not isinstance(owner, str) or not re.fullmatch(r"[a-f0-9]{64}", owner)
                    or type(pid) is not int or pid <= 1 or not isinstance(sandbox, str)
                    or not re.fullmatch(r"/(?:var/)?run/docker/netns/[a-f0-9]{12}", sandbox)
                    or not isinstance(mode, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", mode)
                    or mode in {"default", "host", "none"}
                    or bridge is None or bridge[0] != member[0]):
                continue
            service = app["labels"].get("com.docker.compose.service")
            http_ports = {metadata_port(value) for key, value in app["labels"].items()
                          if key.lower().startswith("traefik.http.services.") and key.lower().endswith(".loadbalancer.server.port")}
            network = settings_map(app, "networks").get(MAIN_BRIDGE)
            ipv6_address = app_bridge_address(network.get("GlobalIPv6Address"))
            for declared, published, target in declarations:
                bindings = settings_map(app, "ports").get(f"{target}/{transport}")
                if (service != declared or (web is not None and target in http_ports) or not isinstance(bindings, list)
                        or not (hosts := [binding.get("HostIp") for binding in bindings
                                          if isinstance(binding, dict) and binding.get("HostPort") == str(published)])):
                    continue
                address = bridge[1]
                if ipv6_address and ipv6_address.version == 6 and all(isinstance(host, str) and ":" in host for host in hosts):
                    address = str(ipv6_address)
                if ":" in address:
                    if ipv6_enabled is None:
                        ipv6_enabled = docker_nat_bridge(root, context, member[0], published_loopback=False, require_ipv6=True)
                    if not ipv6_enabled:
                        continue
                path = namespace_tcp_path(root, urn, service, published, target, mixed_web=web is not None)
                matches[(urn, published)].append(NamespaceAppPublisher(owner, pid, sandbox, address, target, path, web is not None))
    return {key: rows[0] for key, rows in matches.items() if len(rows) == 1}


def approved_namespace_tcp(root, context, native, *, inventory=namespace_app_publishers):
    aliases = {(host, path) for (host, _), (_, path) in native.get("aliases", {}).items() if isinstance(path, Path)}
    if not aliases:
        return {}
    return {(host, publisher.path): (urn, publisher)
            for (urn, _), publisher in inventory(root, context).items()
            if (host := native_tcp_alias(native["identity"], urn, publisher.mixed_web)) and (host, publisher.path) in aliases}


def installed_tcp_candidates(root, context, native, *, daemon=docker_daemon_allows_loopback_only):
    if not native:
        return set()
    selected_ports = {local for _, local in native["aliases"].values() if type(local) is int}
    publishers = protected_tcp_publishers(root, context, daemon=daemon, selected_ports=selected_ports) if selected_ports else {}
    private = approved_namespace_tcp(root, context, native)
    by_alias = {(native_app_alias(native["identity"], urn), port): (urn, owner)
                for (urn, port), owner in publishers.items()}
    result = set()
    for (host, public), (address, local) in native["aliases"].items():
        if (owned := by_alias.get((host, local))) is not None:
            result.add((owned[0], host, public, address, local, owned[1]))
        if (owned := private.get((host, local))) is not None:
            result.add((owned[0], host, public, address, owned[1], owned[1].owner))
    return result


def app_bridge_url(scheme, address, port):
    host = f"[{address}]" if ":" in address else address
    return f"{scheme}://{host}:{port}"


def managed_web_services(root, core, owned, bridge):
    by_urn = defaultdict(list)
    for urn, app in owned:
        by_urn[urn].append(app)
    services = {}
    for urn, containers in by_urn.items():
        try:
            target = installed_web_target(root, core.get("app_root"), urn, containers)
        except (OSError, ValueError, TypeError, AttributeError):
            continue
        if target:
            app, port, scheme = target
            member = bridge_member(app, allow_ipv6=True)
            if member and member[0] == bridge:
                services[router_name(urn)] = [(urn, app_bridge_url(scheme, member[1], port))]
    return services


def app_probe_paths(root, context, urns):
    paths = {}
    try:
        if not urns or not local_docker(root, context):
            return paths
        _core, app_root = owned_core_container(root, context)
    except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
        return paths
    for urn in urns:
        try:
            value = installed_app_file(root, app_root, urn, "config.json")
            suffix = unique_json(value).get("url_suffix") if value is not None else None
            if (isinstance(suffix, str) and 1 <= len(suffix) <= 1024 and suffix.startswith("/") and not suffix.startswith("//")
                    and all("!" <= char <= "~" and char != "\\" for char in suffix)):
                paths[urn] = suffix.partition("#")[0]
        except (OSError, ValueError, TypeError, AttributeError):
            continue
    return paths


def tailnet_traefik_bindings(runtime, web, core_address, aliases, *, identity=None):
    if not isinstance(runtime, dict):
        return {}
    if any(active_on_tailnet(router) for key in ("tcpRouters", "udpRouters")
           for router in settings_map(runtime, key).values()):
        return {}
    routers = settings_map(runtime, "routers")
    middleware = settings_map(runtime, "middlewares")
    services = settings_map(runtime, "services")
    scheme, auth = middleware.get(TAILNET_SCHEME), middleware.get(TAILNET_AUTH)
    expected = route_middleware(core_address)
    expected_scheme = expected[TAILNET_SCHEME.removesuffix("@file")]
    expected_auth = expected[TAILNET_AUTH.removesuffix("@file")]["forwardAuth"]
    if not enabled_runtime_object(scheme) or not enabled_runtime_object(auth):
        return {}
    if {key: value for key, value in scheme.items() if key not in {"status", "usedBy"}} != expected_scheme:
        return {}
    effective_auth = dict(settings_map(auth, "forwardAuth"))
    # Traefik v3.6 seeds maxBodySize on this middleware even with no forwarded body.
    if effective_auth.get("maxBodySize") == -1:
        effective_auth.pop("maxBodySize")
    if (effective_auth != expected_auth or set(auth) - {"forwardAuth", "status", "usedBy"}):
        return {}
    managed = {key for key, router in routers.items() if active_on_tailnet(router)}
    for router in routers.values():
        parents = router.get("parentRefs") if isinstance(router, dict) else None
        if parents and (not isinstance(parents, list) or any(
                parent in managed or parent + "@file" in managed for parent in parents if isinstance(parent, str))):
            return {}
    bindings = defaultdict(set)
    hosts = set()
    for identifier, router in routers.items():
        if not active_on_tailnet(router):
            continue
        host = exact_router_host(router.get("rule"))
        service = router.get("service")
        if (not enabled_runtime_object(router) or router.get("entryPoints") != [TAILNET_ENTRYPOINT]
                or router.get("using") != [TAILNET_ENTRYPOINT] or router.get("middlewares") != [TAILNET_SCHEME, TAILNET_AUTH]
                or router.get("tls") is not None or router.get("parentRefs") or host is None
                or not isinstance(service, str) or host in hosts):
            return {}
        hosts.add(host)
        if len(web.get(service, ())) != 1:
            if (service != identifier or not re.fullmatch(r"orbis-tailnet-[a-f0-9]{24}@file", service)
                    or not re.fullmatch(r"orbis-app-[a-f0-9]{24}", host.partition(".")[0])):
                return {}
            continue
        urn, backend = web[service][0]
        if identifier != router_name(urn):
            return {}
        if service.endswith("@file"):
            if identity is None or host != native_app_alias(identity, urn) or service != identifier:
                return {}
            if not managed_web_backend(services.get(service), backend):
                continue
        elif not exact_web_backend(services.get(service), backend):
            return {}
        if host not in aliases:
            continue
        # Disallow explicit alias reuse on any other entrypoint. A generic
        # rule for this app could also match it without the dedicated policy.
        for other in routers.values():
            if not isinstance(other, dict) or other is router:
                continue
            rule = str(other.get("rule", ""))
            if host in rule.lower() or (other.get("service") in {service, service.partition("@")[0]}
                               and not re.fullmatch(r"Host\(`[a-zA-Z0-9.-]+`\)", rule)):
                break
        else:
            bindings[urn].add(host)
    return {urn: next(iter(hosts)) for urn, hosts in bindings.items() if len(hosts) == 1}


def protected_gateway(root, context, daemon, runtime, ports=None):
    try:
        endpoint = json.loads(docker_read(root, context, ["context", "inspect", context, "--format", "{{json .Endpoints.docker.Host}}"]))
        if endpoint not in {"unix:///var/run/docker.sock", "unix:///run/docker.sock"} or not daemon():
            return None
        if dedicated_gateway_present(root):
            core, owned = owned_app_containers(root, context)
            member = bridge_member(core) if core is not None else None
            controller = private_controller_address(root, context, core) if member else None
            if controller is None:
                return None
            gateway = dedicated_runtime(root, context, member, runtime, dashboard=False)
            if gateway is None or (ports is not None and gateway[0].port not in ports):
                return None
            return gateway[0], controller, managed_web_services(root, core, owned, member[0]), gateway[1]
        proxy = local_proxy(root, context)
        if proxy is None:
            return None
        _identity, bridge, proxy_address, proxy_port = proxy
        if (ports is not None and proxy_port not in ports) or not docker_nat_bridge(root, context, bridge):
            return None
        core, owned = owned_app_containers(root, context)
        core_member = bridge_member(core) if core is not None else None
        if core_member is None or core_member[0] != bridge or core_member[1] == proxy_address:
            return None
        if not stock_entrypoint_isolation(runtime(proxy_address, "/api/entrypoints")):
            return None
        data = runtime(proxy_address, "/api/rawdata")
        if not isinstance(data, dict) or local_proxy(root, context) != proxy:
            return None
        web = protected_web_services(owned, bridge)
        web.update(managed_web_services(root, core, owned, bridge))
        return proxy, core_member[1], web, data
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException, subprocess.SubprocessError, struct.error):
        return None


def protected_app_bindings(root, context, aliases, *, daemon=docker_daemon_allows_loopback_only,
                           runtime=traefik_runtime, request=local_request):
    """Prove the selected running router without dialing any app or invoking ForwardAuth."""
    if not aliases:
        return {}
    state = protected_gateway(root, context, daemon, runtime, {port for _ip, port in aliases.values()})
    if state is None:
        return {}
    (_identity, _bridge, _proxy_address, proxy_port), core_address, web, data = state
    selected = {name for name, (_ip, port) in aliases.items() if port == proxy_port}
    try:
        identity = native_node_identity(request) if any(service.endswith("@file") for service in web) else None
        return tailnet_traefik_bindings(data, web, core_address, selected, identity=identity)
    except (ValueError, TypeError, AttributeError):
        return {}


def desired_tailnet_file(web, core_address, aliases, proxy_port, *, identity=None, legacy=None):
    alias_for_id = {}
    for host, (_address, port) in aliases.items():
        label = host.partition(".")[0]
        match = re.fullmatch(r"orbis-app-([a-f0-9]{24})", label)
        if valid_dns(host) and port == proxy_port and match:
            if match[1] in alias_for_id:
                raise ValueError("Multiple native aliases identify the same protected app.")
            alias_for_id[match[1]] = host
    routers, services = {}, {}
    for service, owners in web.items():
        if len(owners) != 1:
            continue
        urn, backend = owners[0]
        identifier = router_name(urn).removesuffix("@file")
        if service.endswith("@file"):
            host = native_app_alias(identity, urn) if identity and urn not in (legacy or {}) else None
            if host:
                services[identifier] = {"loadBalancer": {"servers": [{"url": backend}], "passHostHeader": True}}
        else:
            host = alias_for_id.get(urn_digest(urn)) if legacy is None else legacy.get(urn)
        if host:
            routers[identifier] = {
                "rule": f"Host(`{host}`)", "entryPoints": [TAILNET_ENTRYPOINT],
                "middlewares": [TAILNET_SCHEME, TAILNET_AUTH], "service": service,
            }
    http = {"routers": routers, "middlewares": route_middleware(core_address) if routers else {}}
    if services:
        http["services"] = services
    return {"http": http}


@contextmanager
def tailnet_dynamic_directory(root, *, dedicated=False):
    if dedicated:
        with ingress_gateway_directory(root) as (_leaf, directory):
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
            yield directory
        return
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    held = []
    try:
        held.append(os.open(root, flags))
        for name in ("traefik", "dynamic"):
            held.append(os.open(name, flags, dir_fd=held[-1]))
        for descriptor in held:
            details = os.fstat(descriptor)
            if details.st_uid != os.geteuid() or details.st_mode & 0o022:
                raise ValueError("The selected Traefik file directory is not private to the operator.")
        fcntl.flock(held[-1], fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield held[-1]
    finally:
        for descriptor in reversed(held):
            os.close(descriptor)


def route_file_bytes(data):
    body = (json.dumps(data, indent=2, sort_keys=True, ensure_ascii=True) + "\n").encode("ascii")
    return MANAGED_TAILNET_HEADER + hashlib.sha256(body).hexdigest().encode("ascii") + b"\n" + body


def generated_tailnet_shape(data):
    http = settings_map(data, "http")
    if set(data) != {"http"} or set(http) not in ({"routers", "middlewares"}, {"routers", "middlewares", "services"}):
        return False
    routers = settings_map(http, "routers")
    middleware = settings_map(http, "middlewares")
    services = settings_map(http, "services")
    if not routers:
        return not middleware and not services
    auth = settings_map(middleware, TAILNET_AUTH.removesuffix("@file"))
    address = settings_map(auth, "forwardAuth").get("address")
    match = re.fullmatch(r"http://([0-9.]+):3000/api/auth/traefik", address) if isinstance(address, str) else None
    if not match or not private_ip(match[1]) or middleware != route_middleware(match[1]):
        return False
    managed = set()
    for name, router in routers.items():
        digest = re.fullmatch(r"orbis-tailnet-([a-f0-9]{24})", name)
        if not digest or not isinstance(router, dict) or set(router) != {"rule", "entryPoints", "middlewares", "service"}:
            return False
        host, service = exact_router_host(router["rule"]), router["service"]
        if (host is None or router["entryPoints"] != [TAILNET_ENTRYPOINT]
                or router["middlewares"] != [TAILNET_SCHEME, TAILNET_AUTH] or not isinstance(service, str)):
            return False
        if service == name + "@file" and re.fullmatch(r"orbis-app-[a-f0-9]{24}", host.partition(".")[0]):
            managed.add(name)
            config = settings_map(services, name)
            balancer = settings_map(config, "loadBalancer")
            servers = balancer.get("servers")
            server = servers[0].get("url") if isinstance(servers, list) and len(servers) == 1 and isinstance(servers[0], dict) else None
            endpoint = re.fullmatch(r"(https?)://([0-9.]+|\[[0-9a-f:]+\]):([1-9][0-9]{0,4})", server) if isinstance(server, str) else None
            parsed = app_bridge_address(endpoint[2].strip("[]")) if endpoint else None
            if (not parsed or not metadata_port(endpoint[3]) or server != app_bridge_url(endpoint[1], str(parsed), endpoint[3])
                    or config != {"loadBalancer": {"servers": [{"url": server}], "passHostHeader": True}}):
                return False
        elif host.partition(".")[0] != "orbis-app-" + digest[1] or not re.fullmatch(r"[A-Za-z0-9_.-]+@docker", service):
            return False
    return managed == set(services)


def read_tailnet_file(directory, *, name=MANAGED_TAILNET_FILE, shape=generated_tailnet_shape):
    try:
        descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC, dir_fd=directory)
    except FileNotFoundError:
        return None, None, None
    with os.fdopen(descriptor, "rb") as source:
        details = os.fstat(source.fileno())
        if (details.st_uid != os.geteuid() or not stat.S_ISREG(details.st_mode) or details.st_nlink != 1
                or details.st_mode & 0o077 or details.st_size > MAX_JSON):
            raise ValueError("An existing private route file needs operator review.")
        saved = source.read(MAX_JSON + 1)
    header, _separator, body = saved.partition(b"\n")
    if header != MANAGED_TAILNET_HEADER + hashlib.sha256(body).hexdigest().encode("ascii"):
        raise ValueError("An existing private route file was independently configured.")
    data = json.loads(body)
    if not isinstance(data, dict) or not shape(data) or route_file_bytes(data) != saved:
        raise ValueError("An existing private route file has different ownership.")
    return saved, data, details


def review_route_replacement(runtime, old, desired):
    prior = settings_map(old or {}, "http")
    previous_routers = settings_map(prior, "routers")
    previous_middleware = settings_map(prior, "middlewares")
    routers, middleware = settings_map(runtime, "routers"), settings_map(runtime, "middlewares")
    target_routers = desired["http"]["routers"]
    previous_services = settings_map(prior, "services")
    target_services = settings_map(desired["http"], "services")
    previous_ids = {name + "@file" for name in previous_routers}
    target_ids = {name + "@file" for name in target_routers}
    if any(active_on_tailnet(router) for key in ("tcpRouters", "udpRouters")
           for router in settings_map(runtime, key).values()):
        return False
    for identifier, router in routers.items():
        if not isinstance(router, dict):
            return False
        if active_on_tailnet(router):
            prior_router = previous_routers.get(identifier.removesuffix("@file"))
            if not identifier.endswith("@file") or not isinstance(prior_router, dict) or any(
                    router.get(key) != prior_value for key, prior_value in prior_router.items()):
                return False
        else:
            if identifier in (previous_ids | target_ids):
                return False
            for target in target_routers.values():
                host = exact_router_host(target["rule"])
                rule = str(router.get("rule", ""))
                if (host is None or host in rule.lower() or
                        (router.get("service") in {target["service"], target["service"].partition("@")[0]}
                         and not re.fullmatch(r"Host\(`[a-zA-Z0-9.-]+`\)", rule))):
                    return False
    for identifier, service in settings_map(runtime, "services").items():
        name = identifier.removesuffix("@file")
        if not identifier.endswith("@file") or name not in previous_services.keys() | target_services.keys():
            continue
        prior_service = previous_services.get(name)
        if (not prior_service or not managed_web_backend(service, prior_service["loadBalancer"]["servers"][0]["url"])
                or not isinstance(service.get("usedBy", []), list) or not set(service.get("usedBy", [])) <= previous_ids):
            return False
    for identifier in (TAILNET_SCHEME, TAILNET_AUTH):
        current = middleware.get(identifier)
        if current is None:
            continue
        if not isinstance(current, dict) or not set(current.get("usedBy", [])) <= previous_ids:
            return False
        observed = {key: value for key, value in current.items() if key not in {"status", "usedBy"}}
        if observed.get("forwardAuth", {}).get("maxBodySize") == -1:
            observed["forwardAuth"] = {key: value for key, value in observed["forwardAuth"].items() if key != "maxBodySize"}
        if observed != previous_middleware.get(identifier.removesuffix("@file")):
            return False
    return True


def write_tailnet_file(directory, body, old_details, *, name=MANAGED_TAILNET_FILE):
    temporary = ".orbis-tailnet-" + secrets.token_hex(12) + ".tmp"
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC, mode=0o600, dir_fd=directory)
    try:
        with os.fdopen(descriptor, "wb") as output:
            output.write(body)
            output.flush()
            os.fsync(output.fileno())
        try:
            current = os.stat(name, dir_fd=directory, follow_symlinks=False)
        except FileNotFoundError:
            current = None
        if ((old_details is None) != (current is None) or
                (current is not None and (not os.path.samestat(old_details, current)
                                          or old_details.st_ctime_ns != current.st_ctime_ns))):
            raise ValueError("The selected private route file changed during setup.")
        if old_details is None:
            os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
            os.unlink(temporary, dir_fd=directory)
        else:
            os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass


def dashboard_setup_observation(request):
    node, _ = request("/status?peers=false")
    if not isinstance(node, dict) or node.get("BackendState") != "Running":
        return None
    name = node_name(node)
    if name is None or key_expiry(node["Self"], datetime.now(timezone.utc))[1]:
        return None
    config, etag = request("/serve-config")
    if config is not None and not isinstance(config, dict):
        return None
    return name, config or {}, etag


def prepare_dashboard_ingress(root, context, *, request=local_request, gateway=dashboard_gateway, active=dashboard_port,
                              existing_only=False, provision=ensure_dedicated_gateway):
    """Install only the reviewed private Dashboard route after response to the setup choice."""
    try:
        observed = dashboard_setup_observation(request)
        if observed is None:
            return "unavailable"
        name, serve, _etag = observed
        current = gateway(root, context)
        if current is None:
            native_state, _listen = dashboard_route(serve, name, None)
            if native_state == "conflict":
                return "conflict"
            if (existing_only or native_state != "not-configured" or not provision(root, context)
                    or dashboard_setup_observation(request) != observed):
                return "unavailable"
            current = gateway(root, context)
            if current is None:
                return "unavailable"
        proxy, core_address, runtime = current
        state, _listen = dashboard_route(serve, name, proxy[3])
        if state not in {"not-configured", "ready"}:
            return "conflict"
        if existing_only and state != "ready":
            return "unchanged"
        desired = dashboard_route_file(name, core_address)
        body = route_file_bytes(desired)
        with tailnet_dynamic_directory(root, dedicated=isinstance(proxy, DedicatedProxy)) as directory:
            previous, old, details = read_tailnet_file(directory, name=DASHBOARD_ROUTE_FILE, shape=generated_dashboard_shape)
            if existing_only and (previous is None or exact_router_host(
                    old["http"]["routers"][DASHBOARD_ENTRYPOINT]["rule"]) != name):
                return "unchanged"
            # Preserve independently managed routers and unrelated Serve entries,
            # even when a different gateway could make the new DNS name work.
            if not dashboard_runtime_matches(runtime, old, require_active=False, reserved_name=name):
                return "conflict"
            if previous != body:
                latest = gateway(root, context)
                if (latest is None or latest[:2] != current[:2] or dashboard_setup_observation(request) != observed
                        or not dashboard_runtime_matches(latest[2], old, require_active=False, reserved_name=name)):
                    return "conflict"
                write_tailnet_file(directory, body, details, name=DASHBOARD_ROUTE_FILE)
        deadline = time.monotonic() + 5
        while True:
            if active(root, context, name) == proxy[3]:
                return "ready"
            if time.monotonic() >= deadline:
                return "unavailable"
            time.sleep(0.2)
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException, subprocess.SubprocessError):
        return "conflict"


def reconcile_tailnet_file(root, desired, runtime, *, stable, existing_only=False, dedicated=False):
    with tailnet_dynamic_directory(root, dedicated=dedicated) as directory:
        existing, old, details = read_tailnet_file(directory)
        if existing_only:
            if old is None:
                return {"state": "unchanged", "count": 0}
            previous = old["http"]["routers"]
            revised = desired["http"]
            if any(revised["routers"].get(name) != router for name, router in previous.items()):
                raise ValueError("Existing private app identities changed during the refresh.")
            # Refresh backend addresses for the exact previously written routes.
            # New or newly approved aliases still require the setup workflow.
            http = {"routers": previous, "middlewares": revised["middlewares"] if previous else {}}
            services = {name: value for name, value in settings_map(revised, "services").items() if name in previous}
            if services:
                http["services"] = services
            desired = {"http": http}
        next_file = route_file_bytes(desired)
        count = len(desired["http"]["routers"])
        if len(next_file) > MAX_JSON or not generated_tailnet_shape(desired):
            raise ValueError("The reviewed private route file exceeds its limit.")
        if not review_route_replacement(runtime, old, desired) or not stable():
            raise ValueError("Existing private routes require operator review.")
        if existing == next_file:
            return {"state": "current", "count": count}
        if not count and existing is None:
            return {"state": "awaiting-approved-services", "count": 0}
        write_tailnet_file(directory, next_file, details)
        return {"state": "updated", "count": count}


def pending_service_action(config, host, service, proxy_port):
    authority = host + ":443"
    if (authority in settings_map(config, "Web") or settings_map(config, "AllowFunnel").get(authority)
            or any(not isinstance(other, dict) or authority in settings_map(other, "Web")
                   for other in settings_map(config, "Foreground").values())):
        return "review-existing"
    local_services = settings_map(config, "Services")
    if service not in local_services:
        return "define-and-register"
    if isinstance(local_services[service], dict) and loopback_handler(local_services[service], host, 443) == proxy_port:
        return "approve-host"
    return "review-existing"


def service_endpoint(host, port):
    return {"TCP": {"443": {"HTTPS": True}},
            "Web": {host + ":443": {"Handlers": {"/": {"Proxy": f"http://127.0.0.1:{port}"}}}}}


class NativeAdvertisementNotStarted(OSError):
    """An advertisement known to have made no request to tailscaled."""


def advertise_native_service(service):
    if not SERVICE_NAME.fullmatch(service):
        return
    client = shutil.which("tailscale", path=NATIVE_PATH)
    if not client:
        raise NativeAdvertisementNotStarted("Tailscale advertisement could not start")
    try:
        subprocess.run([client, "--socket", str(TAILSCALE_SOCKET), "serve", "advertise", service],
                       env={"PATH": NATIVE_PATH}, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                       stderr=subprocess.DEVNULL, check=True, timeout=2)
    except (FileNotFoundError, PermissionError) as error:
        # An exec failure never reached tailscaled. Process exits and timeouts
        # are separate errors because the preferences write may have committed.
        raise NativeAdvertisementNotStarted("Tailscale advertisement could not start") from error


def replace_native_services(request, identity, config, etag, services):
    proposed = dict(config)
    if services:
        proposed["Services"] = services
    else:
        proposed.pop("Services", None)
    body = json.dumps(proposed, separators=(",", ":")).encode()
    if len(body) > MAX_JSON:
        return False
    try:
        request("/serve-config", payload=body, etag=etag)
    except (OSError, http.client.HTTPException):
        # Reconcile a lost response only against the exact attempted change.
        pass
    return request("/serve-config")[0] == proposed and native_node_identity(request) == identity


def publish_native_service_additions(request, identity, config, etag, additions):
    return replace_native_services(request, identity, config, etag, {**settings_map(config, "Services"), **additions})


def discard_unstarted_services(request, identity, original, additions, attempted, released):
    """Release this batch's unchanged mappings that never reached advertisement."""
    if released is None or not (unstarted := additions.keys() - attempted):
        return
    current, etag = request("/serve-config")
    expected = {**original, "Services": {**settings_map(original, "Services"), **additions}}
    if current != expected or not isinstance(etag, str) or not re.fullmatch(r"[a-f0-9]{64}", etag):
        return
    prefs, _ = request("/prefs")
    if not isinstance(prefs, dict):
        return
    advertised = prefs.get("AdvertiseServices")
    if advertised is not None and (not isinstance(advertised, list) or any(not isinstance(item, str) for item in advertised)):
        return
    discard = unstarted - set(advertised or ())
    if not discard or native_node_identity(request) != identity or request("/serve-config") != (current, etag):
        return
    local = settings_map(current, "Services")
    if replace_native_services(request, identity, current, etag, {name: value for name, value in local.items() if name not in discard}):
        released(discard)


def registerable_web_services(request, identity, services):
    status, _ = request("/status?peers=false")
    if native_status_identity(status) != identity:
        return {}
    definitions, _ = request("/services")
    if definitions is not None and not isinstance(definitions, dict):
        return {}
    definitions = definitions or {}
    approvals = native_service_host_approvals(status)
    node_ips = status.get("TailscaleIPs")
    return {name: definitions.get(name) for name in services if name not in definitions
            or (service_website(definitions[name], name, only_https=True)
                and approved_service_addresses(name, definitions[name], approvals, node_ips))}


def stage_native_app_services(root, context, gateway, identity, config, etag, plan, *, request, runtime, daemon,
                              advertise=advertise_native_service, publish=publish_native_service_additions,
                              excluded=frozenset(), released=None):
    proxy, core_address, web, _live = gateway
    if not isinstance(proxy, DedicatedProxy) or not identity[2] or not isinstance(etag, str) or not re.fullmatch(r"[a-f0-9]{64}", etag):
        return
    requested = [item for item in plan if item["action"] == "define-and-register" and item["service"] not in excluded]
    if not requested:
        return
    registrations = registerable_web_services(request, identity, (item["service"] for item in requested))
    new = {}
    for item in requested:
        host = native_app_alias(identity, item["app"])
        if host and item["service"] == "svc:" + host.partition(".")[0] and item["service"] in registrations:
            new[item["app"]] = host
    if not new:
        return
    # A file provider refresh can trail the atomic gateway file write. Never
    # advertise a route until the exact private router and its auth are live.
    deadline = time.monotonic() + 5
    while True:
        latest = protected_gateway(root, context, daemon, runtime)
        if latest is None or latest[:3] != (proxy, core_address, web) or native_node_identity(request) != identity:
            return
        active = tailnet_traefik_bindings(latest[3], web, core_address, set(new.values()), identity=identity)
        routes = {urn: host for urn, host in new.items() if active.get(urn) == host}
        if routes == new or time.monotonic() >= deadline:
            break
        time.sleep(0.2)
    if not routes or request("/serve-config") != (config, etag):
        return
    additions = {"svc:" + host.partition(".")[0]: service_endpoint(host, proxy.port) for host in routes.values()}
    expected = {service: registrations[service] for service in additions}
    if registerable_web_services(request, identity, additions) != expected:
        return
    if not publish(request, identity, config, etag, additions):
        return
    deadline = time.monotonic() + 8
    # The provider needs a definition before it can register an advertisement.
    # Keep verified local mappings for the operator to advertise after defining them.
    retained = {service for service, definition in expected.items() if definition is None}
    for service in additions:
        if expected[service] is None:
            continue
        if time.monotonic() >= deadline:
            break
        if registerable_web_services(request, identity, (service,)) != {service: expected[service]}:
            continue
        current, _ = request("/serve-config")
        host = service.removeprefix("svc:") + "." + identity[0].partition(".")[2]
        if (not isinstance(current, dict) or settings_map(current, "Services").get(service) != additions[service]
                or pending_service_action(current, host, service, proxy.port) != "approve-host"):
            continue
        try:
            retained.add(service)
            advertise(service)
        except NativeAdvertisementNotStarted:
            retained.remove(service)
        except (OSError, subprocess.SubprocessError):
            continue
    discard_unstarted_services(request, identity, config, additions, retained, released)


def reported_service_actions(request, identity, plan, port):
    if not plan or native_node_identity(request) != identity:
        return plan
    try:
        config, _ = request("/serve-config")
        prefs, _ = request("/prefs")
        defined, _ = request("/services")
    except (OSError, ValueError, http.client.HTTPException):
        return plan
    advertised = prefs.get("AdvertiseServices") if isinstance(prefs, dict) else None
    if not isinstance(config, dict) or advertised is not None and not isinstance(advertised, list):
        return plan
    suffix = identity[0].partition(".")[2]
    updated = []
    for item in plan:
        service = item["service"]
        host = service.removeprefix("svc:") + "." + suffix
        action = pending_service_action(config, host, service, port)
        definition_visible = isinstance(defined, dict) and service in defined
        if definition_visible and (action == "define-and-register" or (
                action == "approve-host" and not service_website(defined[service], service, only_https=True))):
            action = "review-existing"
        elif action == "approve-host" and service not in (advertised or []):
            action = "advertise-host"
        updated.append({**item, "action": action})
    return updated


def reconcile_protected_tailnet(root, context, *, request=local_request, daemon=docker_daemon_allows_loopback_only,
                                runtime=traefik_runtime, existing_only=False, enroll=False,
                                publish=publish_native_service_additions, excluded=frozenset(), released=None):
    def web_routes():
        configured = {}
        dashboard, approved = native_service_routes(request, configured_web=configured)
        return dashboard, approved, configured

    dashboard, approved, aliases = web_routes()
    identity = native_node_identity(request)
    if identity is None:
        return {"state": "unavailable", "count": 0}
    state = protected_gateway(root, context, daemon, runtime)
    if state is None:
        return {"state": "unavailable", "count": 0}
    proxy, core_address, web, live = state
    try:
        config, etag = request("/serve-config")
        if not isinstance(config, dict):
            return {"state": "unavailable", "count": 0}
        services = settings_map(live, "services")
        selected = {name for name, (_ip, port) in aliases.items() if port == proxy[3]}
        qualified = {name: owners for name, owners in web.items() if len(owners) == 1
                     and (name.endswith("@file") or exact_web_backend(services.get(name), owners[0][1]))}
        active = tailnet_traefik_bindings(live, web, core_address, selected, identity=identity)
        legacy = {urn: host for urn, host in active.items() if host.partition(".")[0] == "orbis-app-" + urn_digest(urn)}
        desired = desired_tailnet_file(qualified, core_address, aliases, proxy[3], identity=identity, legacy=legacy)
        def stable():
            return (protected_gateway(root, context, daemon, runtime) == state
                    and web_routes() == (dashboard, approved, aliases)
                    and native_node_identity(request) == identity and request("/serve-config") == (config, etag))
        plan = []
        for name, owners in qualified.items():
            urn = owners[0][0]
            host = native_app_alias(identity, urn)
            if not host or not name.endswith("@file") or urn in legacy or host in selected:
                continue
            service = "svc:" + host.partition(".")[0]
            plan.append({"app": urn, "service": service, "action": pending_service_action(config, host, service, proxy[3])})
        options = {"existing_only": True} if existing_only else {}
        if isinstance(proxy, DedicatedProxy):
            options["dedicated"] = True
        outcome = reconcile_tailnet_file(root, desired, live, stable=stable, **options)
        if enroll and not existing_only:
            stage_native_app_services(root, context, state, identity, config, etag, plan,
                                      request=request, runtime=runtime, daemon=daemon, publish=publish, excluded=excluded,
                                      released=released)
            plan = reported_service_actions(request, identity, plan, proxy[3])
            plan = [{**item, "action": "review-existing"} if item["service"] in excluded
                    and item["action"] == "define-and-register" else item for item in plan]
        return {**outcome, "approvedCount": sum(host in approved for host in active.values()),
                "nativeNodeTagged": identity[2], "loopbackPort": proxy[3],
                "pendingServices": sorted(plan, key=lambda item: item["app"])}
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException, subprocess.SubprocessError):
        return {"state": "conflict", "count": 0}


def refresh_existing_tailnet(root, context):
    """Refresh the owned route files after Core moves, leaving native Serve untouched."""
    try:
        directory = root / "traefik"
        if dedicated_gateway_present(root):
            directory = Path(ingress_mount_source(root))
        if (directory / "dynamic" / DASHBOARD_ROUTE_FILE).lstat().st_uid != os.geteuid():
            return
        if prepare_dashboard_ingress(root, context, existing_only=True) == "ready":
            reconcile_protected_tailnet(root, context, existing_only=True)
    except (OSError, ValueError, TypeError, subprocess.SubprocessError):
        # A healthy Core update can finish while Tailscale is unavailable.
        return


def tailscale_auth_routes(root, context, *, request=local_request, protected=None):
    _dashboard, aliases = native_service_routes(request)
    bindings = protected(root, context, aliases) if protected is not None else protected_app_bindings(root, context, aliases, request=request)
    return {"version": 1, "apps": {urn: "https://" + host + "/" for urn, host in bindings.items()}}


def tcp_handshake(address, port):
    """Check transport reachability without reading or sending app data."""
    endpoint = ipaddress.ip_address(address)
    loopback = endpoint == ipaddress.IPv4Address("127.0.0.1")
    if not loopback and (not hasattr(socket, "SO_BINDTODEVICE") or not any(endpoint in network for network in TAILNET_RANGES)):
        return False
    with socket.socket(socket.AF_INET if endpoint.version == 4 else socket.AF_INET6, socket.SOCK_STREAM) as connection:
        connection.settimeout(0.45)
        if not loopback:
            # A failed/absent native route cannot fall through to CGNAT on a LAN interface.
            connection.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, b"tailscale0\0")
        connection.connect((str(endpoint), port))
        return True


def descriptor_identity(details):
    return details.st_dev, details.st_ino


def local_interface_address(connection, interface):
    # Linux SIOCGIFADDR returns the interface's primary IPv4 address.
    name = struct.pack("256s", os.fsencode(interface)[:15])
    try:
        return socket.inet_ntoa(fcntl.ioctl(connection, 0x8915, name)[20:24])
    except OSError as error:
        if error.errno in {errno.EADDRNOTAVAIL, errno.ENODEV}:
            return None
        raise


def app_address_interfaces(connection, address):
    interfaces = dict(socket.if_nameindex())
    if address.version == 4:
        return [(index, name) for index, name in interfaces.items() if local_interface_address(connection, name) == str(address)]
    # setns changes only this worker. /proc/self/net would read the main thread's network namespace.
    with open("/proc/thread-self/net/if_inet6", "rb") as source:
        records = source.read(262145)
    if len(records) > 262144:
        raise OSError("The app's IPv6 interface inventory exceeds its limit")
    expected = address.packed.hex().encode("ascii")
    owned = []
    for record in records.splitlines():
        fields = record.split()
        if len(fields) != 6 or fields[0] != expected or fields[3] != b"00":
            continue
        index, flags, name = int(fields[1], 16), int(fields[4], 16), os.fsdecode(fields[5])
        if interfaces.get(index) == name and not flags & (0x08 | 0x40):  # failed DAD or tentative
            owned.append((index, name))
    return owned


class PinnedAppEndpoint:
    """Connect inside one verified Docker namespace, never at a recycled host port."""

    def __init__(self, pid, sandbox, address, port):
        self.address = app_bridge_address(address)
        if type(pid) is not int or pid <= 1 or self.address is None or metadata_port(port) != port:
            raise ValueError("Invalid app upstream")
        self.pid = pid
        self.endpoint = str(self.address), port
        self.lock = threading.Lock()
        self.closed = False
        self.descriptors = ExitStack()
        self.poll = select.poll()
        with ExitStack() as opened:
            self.pidfd = os.pidfd_open(pid)
            opened.callback(os.close, self.pidfd)
            self.poll.register(self.pidfd, select.POLLIN)
            self.namespace = os.open(f"/proc/{pid}/ns/net", os.O_RDONLY | os.O_CLOEXEC)
            opened.callback(os.close, self.namespace)
            expected = descriptor_identity(os.fstat(self.namespace))
            witness = os.open(sandbox, os.O_RDONLY | os.O_CLOEXEC)
            try:
                if (expected != descriptor_identity(os.fstat(witness))
                        or expected == descriptor_identity(os.stat("/proc/self/ns/net"))
                        or not self.alive()):
                    raise ValueError("The app network namespace changed or is shared with the host")
            finally:
                os.close(witness)
            self.descriptors = opened.pop_all()

    def alive(self):
        with self.lock:
            return not self.closed and not self.poll.poll(0)

    def connect(self, *, datagram=False):
        # Only call on a new worker thread. It retains this namespace until it exits.
        with self.lock:
            if self.closed or self.poll.poll(0):
                raise ConnectionRefusedError("The app process has exited")
            setns = ctypes.CDLL(None, use_errno=True).setns
            if setns(self.namespace, 0x40000000) != 0:  # CLONE_NEWNET
                error = ctypes.get_errno()
                raise OSError(error, os.strerror(error))
        family = socket.AF_INET if self.address.version == 4 else socket.AF_INET6
        connection = socket.socket(family, socket.SOCK_DGRAM if datagram else socket.SOCK_STREAM)
        try:
            connection.settimeout(1)
            if family == socket.AF_INET6:
                connection.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            local = app_address_interfaces(connection, self.address)
            if len(local) != 1:
                raise ConnectionRefusedError("The app no longer owns its bridge address")
            _, interface = local[0]
            if not datagram:
                connection.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, os.fsencode(interface) + b"\0")
            # Bind the actual bridge identity, so the app does not see a trusted loopback client.
            # The handshake uses the same local address on both ends and can't complete on a new owner.
            connection.bind((self.endpoint[0], 0))
            connection.connect(self.endpoint)
            if app_address_interfaces(connection, self.address) != local or not self.alive():
                raise ConnectionRefusedError("The app endpoint changed during connection")
            return connection
        except BaseException:
            connection.close()
            raise

    def close(self):
        with self.lock:
            self.closed = True
            self.descriptors.close()

    def datagram_route(self):
        # Force each packet through the isolated namespace's loopback route
        # while keeping its actual bridge IP as the source. A removed address
        # cannot turn this socket into an egress path to another container.
        index = socket.if_nametoindex("lo")
        packed = self.address.packed
        if self.address.version == 4:
            return (socket.IPPROTO_IP, IP_PKTINFO, struct.pack("=I4s4s", index, packed, b"\0" * 4))
        return (socket.IPPROTO_IPV6, socket.IPV6_PKTINFO, struct.pack("=16sI", packed, index))

    def udp_bound(self):
        try:
            with self.lock, ExitStack() as opened:
                if self.closed or self.poll.poll(0):
                    return False
                observed = os.open(f"/proc/{self.pid}/ns/net", os.O_RDONLY | os.O_CLOEXEC)
                opened.callback(os.close, observed)
                if descriptor_identity(os.fstat(observed)) != descriptor_identity(os.fstat(self.namespace)):
                    return False
                filename = "udp" if self.address.version == 4 else "udp6"
                source = opened.enter_context(open(f"/proc/{self.pid}/net/{filename}", "rb"))
                rows = source.read(262145)
                if len(rows) > 262144 or self.poll.poll(0):
                    return False
                inventory = "fib_trie" if self.address.version == 4 else "if_inet6"
                source = opened.enter_context(open(f"/proc/{self.pid}/net/{inventory}", "rb"))
                devices = source.read(262145)
                if len(devices) > 262144 or self.poll.poll(0) or not self.udp_address_present(devices):
                    return False
            packed = self.address.packed
            specific = "".join(f"{int.from_bytes(packed[i:i + 4], sys.byteorder):08X}" for i in range(0, len(packed), 4))
            targets = {f"{address}:{self.endpoint[1]:04X}".encode() for address in (specific, "0" * len(specific))}
            return any(len(fields := row.split()) >= 4 and fields[1] in targets and fields[3] == b"07" for row in rows.splitlines()[1:])
        except OSError:
            return False

    def udp_address_present(self, devices):
        if self.address.version == 4:
            exact = re.escape(str(self.address).encode("ascii"))
            return re.search(rb"(?:^|\n)[ \t]+\|-- " + exact + rb"\n[ \t]+/32 host LOCAL(?:\n|$)", devices) is not None
        exact = self.address.packed.hex().encode("ascii")
        return any(len(fields := line.split()) == 6 and fields[0] == exact and fields[3] == b"00"
                   and not int(fields[4], 16) & (0x08 | 0x40) for line in devices.splitlines())


def relay_app_tcp(client, upstream, active):
    """Keep bounded backpressure in each direction and preserve TCP half-close."""
    peers = {client: upstream, upstream: client}
    pending = {peer: bytearray() for peer in peers}
    receiving = set(peers)
    with selectors.DefaultSelector() as selector:
        for peer in peers:
            peer.setblocking(False)
        while (receiving or any(pending.values())) and active():
            for peer, other in peers.items():
                events = 0
                if peer in receiving and len(pending[other]) < 65536:
                    events |= selectors.EVENT_READ
                if pending[peer]:
                    events |= selectors.EVENT_WRITE
                if events:
                    selector.register(peer, events)
            ready = selector.select(0.25)
            for peer in tuple(selector.get_map().values()):
                selector.unregister(peer.fileobj)
            if not active():
                return
            for key, events in ready:
                peer = key.fileobj
                other = peers[peer]
                if events & selectors.EVENT_READ:
                    data = peer.recv(65536 - len(pending[other]))
                    if data:
                        pending[other].extend(data)
                    else:
                        receiving.remove(peer)
                        if not pending[other]:
                            other.shutdown(socket.SHUT_WR)
                if events & selectors.EVENT_WRITE:
                    del pending[peer][:peer.send(pending[peer])]
                    if not pending[peer] and other not in receiving:
                        peer.shutdown(socket.SHUT_WR)


class PrivateAppTCPSocket:
    """One private Unix listener with an immutable upstream and bounded workers."""

    def __init__(self, path, upstream, slots):
        self.path = Path(path)
        self.upstream = upstream
        self.slots = slots
        self.stopped = threading.Event()
        parent = self.path.parent.lstat()
        if (not stat.S_ISDIR(parent.st_mode) or parent.st_uid != os.geteuid()
                or stat.S_IMODE(parent.st_mode) != 0o700 or self.path.parent.resolve() != self.path.parent):
            raise ValueError("The app socket directory is outside private custody")
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.identity = None
        try:
            self.listener.bind(os.fspath(self.path))
            self.identity = descriptor_identity(self.path.lstat())
            self.path.chmod(0o600)
            self.listener.listen(16)
            self.listener.settimeout(0.25)
            self.worker = threading.Thread(target=self._serve, name="orbis-app-tcp-listener", daemon=True)
            self.worker.start()
        except BaseException:
            self.listener.close()
            self._unlink()
            raise

    def _alive(self):
        return not self.stopped.is_set() and self.upstream.alive()

    def _serve(self):
        try:
            while self._alive():
                try:
                    client, _ = self.listener.accept()
                except TimeoutError:
                    continue
                if not self.slots.acquire(blocking=False):
                    client.close()
                    continue
                try:
                    worker = threading.Thread(target=self._relay, args=(client,), name="orbis-app-tcp", daemon=True)
                    worker.start()
                except RuntimeError:
                    client.close()
                    self.slots.release()
        finally:
            self.listener.close()
            try:
                self._unlink()
            finally:
                self.upstream.close()

    def _relay(self, client):
        try:
            with client:
                if self._alive():
                    with self.upstream.connect() as target:
                        relay_app_tcp(client, target, self._alive)
        except OSError:
            pass
        finally:
            self.slots.release()

    def _unlink(self):
        try:
            if self.identity == descriptor_identity(self.path.lstat()):
                self.path.unlink()
        except FileNotFoundError:
            pass

    def close(self):
        self.stopped.set()
        self.worker.join()


class NativeAppTCPRelay:
    """Attach private app listeners only to existing, approved Tailscale Service routes."""

    def __init__(self, udp=None):
        self.lock = threading.Lock()
        self.slots = threading.BoundedSemaphore(64)
        self.listeners = {}
        self.directory = None
        self.udp = udp

    def _listen(self, publisher):
        if self.directory is None:
            with ExitStack() as opened:
                run = ingress_directory_descriptor("/run", opened)
                custody = ingress_directory_descriptor("orbis", opened, parent=run)
                directory = ingress_directory_descriptor(PRIVATE_APP_TCP_DIR.name, opened, parent=custody,
                                                         exact_mode=0o700, create=True)
                fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
                self.directory = opened.pop_all()
        path = publisher.path
        try:
            old = path.lstat()
        except FileNotFoundError:
            pass
        else:
            # A crashed Host may leave a socket behind. Never disturb another listener.
            if not stat.S_ISSOCK(old.st_mode) or old.st_uid != 0 or old.st_gid != 0 or stat.S_IMODE(old.st_mode) != 0o600:
                raise ValueError("Private app socket path has conflicting ownership")
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
                probe.settimeout(0.25)
                try:
                    probe.connect(os.fspath(path))
                except ConnectionRefusedError:
                    if descriptor_identity(path.lstat()) != descriptor_identity(old):
                        raise ValueError("Private app socket changed during recovery")
                    path.unlink()
                else:
                    raise ValueError("Private app socket is already serving connections")
        upstream = PinnedAppEndpoint(publisher.pid, publisher.sandbox, publisher.address, publisher.target)
        try:
            return PrivateAppTCPSocket(path, upstream, self.slots)
        except BaseException:
            upstream.close()
            raise

    def reconcile(self, desired):
        with self.lock:
            retired = []
            for path, (before, listener) in list(self.listeners.items()):
                if desired.get(path) != before or not listener._alive():
                    self.listeners.pop(path)
                    listener.stopped.set()
                    retired.append(listener)
            for listener in retired:
                listener.close()
            for path, publisher in desired.items():
                if path not in self.listeners:
                    try:
                        self.listeners[path] = publisher, self._listen(publisher)
                    except (OSError, ValueError, RuntimeError):
                        continue

    def supervise(self, root, context, stop):
        try:
            while not stop.is_set():
                native = {}
                udp = {} if self.udp and self.udp.enabled() else None
                native_service_routes(local_request, tcp=native, udp=udp)
                try:
                    observed = approved_namespace_tcp(root, context, native)
                except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
                    observed = {}
                if not stop.is_set():
                    self.reconcile({publisher.path: publisher for _, publisher in observed.values()})
                    if self.udp:
                        self.udp.reconcile(udp or {})
                stop.wait(5)
        finally:
            self.reconcile({})
            if self.directory is not None:
                self.directory.close()
            if self.udp:
                self.udp.close()

    def connect(self, address, port):
        if not isinstance(address, NamespaceAppPublisher):
            return tcp_handshake(address, port)
        with self.lock:
            active = self.listeners.get(address.path)
        if active is None or active[0] != address or not self.slots.acquire(blocking=False):
            return False
        listener = active[1]
        result = []

        def check():
            try:
                if listener._alive():
                    with listener.upstream.connect():
                        result.append(listener._alive())
            except OSError:
                pass
            finally:
                self.slots.release()

        try:
            probe = threading.Thread(target=check, name="orbis-app-tcp-probe", daemon=True)
            probe.start()
        except RuntimeError:
            self.slots.release()
            return False
        probe.join(timeout=1.25)
        return result == [True] and listener._alive()


UDP_DATAGRAM_LIMIT = 65535
UDP_IDLE_SECONDS = 45


class AppUDPFlow:
    """Keep an app socket and a bounded datagram queue for one tailnet peer."""

    def __init__(self, relay, peer):
        self.relay = relay
        self.peer = peer
        self.stopped = threading.Event()
        self.finished = threading.Event()
        self.outbox, self.inbox = socket.socketpair(socket.AF_UNIX, socket.SOCK_DGRAM)
        self.worker = threading.Thread(target=self._run, name="orbis-app-udp", daemon=True)
        try:
            self.outbox.setblocking(False)
            self.outbox.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 128 * 1024)
            self.worker.start()
        except BaseException:
            self.outbox.close()
            self.inbox.close()
            raise

    def send(self, payload):
        try:
            self.outbox.send(payload)
        except OSError:
            # Lost datagrams already belong to the application's UDP retry policy.
            pass

    def _run(self):
        relay = self.relay
        try:
            with self.inbox, relay.upstream.connect(datagram=True) as app, selectors.DefaultSelector() as selector:
                route = [relay.upstream.datagram_route()]
                app.setblocking(False)
                selector.register(self.inbox, selectors.EVENT_READ)
                selector.register(app, selectors.EVENT_READ)
                deadline = time.monotonic() + UDP_IDLE_SECONDS
                while not self.stopped.is_set() and relay.active() and time.monotonic() < deadline:
                    for key, _ in selector.select(0.25):
                        if self.stopped.is_set() or not relay.active():
                            return
                        try:
                            payload = key.fileobj.recv(UDP_DATAGRAM_LIMIT)
                            if key.fileobj is self.inbox:
                                app.sendmsg([payload], route)
                            else:
                                relay.listener.sendto(payload, self.peer)
                        except BlockingIOError:
                            continue
                        deadline = time.monotonic() + UDP_IDLE_SECONDS
        except (OSError, ValueError):
            pass
        finally:
            self.finished.set()
            relay.slots.release()

    def close(self):
        self.stopped.set()
        self.outbox.close()


class PrivateAppUDPSocket:
    """Receive one guarded service port and relay packets to a pinned app namespace."""

    def __init__(self, address, port, upstream, slots, *, interface="tailscale0"):
        ip = ipaddress.ip_address(address)
        if not any(ip in network for network in TAILNET_RANGES) or not metadata_port(port) or "%" in address:
            raise ValueError("Invalid private UDP service address")
        self.address, self.interface = ip, interface
        self.interface_id = socket.if_nametoindex(interface)
        self.upstream, self.slots = upstream, slots
        self.stopped = threading.Event()
        family = socket.AF_INET if ip.version == 4 else socket.AF_INET6
        self.listener = socket.socket(family, socket.SOCK_DGRAM)
        try:
            if family == socket.AF_INET:
                self.listener.setsockopt(socket.IPPROTO_IP, 19, 1)  # Linux IP_TRANSPARENT
            else:
                self.listener.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
                self.listener.setsockopt(socket.IPPROTO_IPV6, 75, 1)  # Linux IPV6_TRANSPARENT
            self.listener.setsockopt(socket.SOL_SOCKET, socket.SO_BINDTODEVICE, os.fsencode(interface) + b"\0")
            self.listener.bind((str(ip), port))
            self.listener.settimeout(0.25)
            self.worker = threading.Thread(target=self._serve, name="orbis-app-udp-listener", daemon=True)
            self.worker.start()
        except BaseException:
            self.listener.close()
            raise

    def active(self):
        return not self.stopped.is_set() and self.upstream.alive()

    def listening(self):
        try:
            return (self.active() and self.worker.is_alive() and socket.if_nametoindex(self.interface) == self.interface_id
                    and self.upstream.udp_bound())
        except OSError:
            return False

    def _serve(self):
        flows = {}
        next_sweep = 0
        try:
            while self.active() and socket.if_nametoindex(self.interface) == self.interface_id:
                now = time.monotonic()
                if now >= next_sweep:
                    for sender, flow in list(flows.items()):
                        if flow.finished.is_set():
                            flow.close()
                            del flows[sender]
                    next_sweep = now + 1
                try:
                    payload, peer = self.listener.recvfrom(UDP_DATAGRAM_LIMIT)
                except TimeoutError:
                    continue
                address = ipaddress.ip_address(peer[0])
                if (address == self.address or not metadata_port(peer[1])
                        or not any(address in network for network in TAILNET_RANGES)):
                    continue
                current = flows.get(peer)
                if current and current.finished.is_set():
                    current.close()
                    del flows[peer]
                if peer not in flows:
                    if not self.slots.acquire(blocking=False):
                        continue
                    try:
                        flows[peer] = AppUDPFlow(self, peer)
                    except (OSError, RuntimeError):
                        self.slots.release()
                        continue
                flows[peer].send(payload)
        except OSError:
            pass
        finally:
            self.stopped.set()
            self.listener.close()
            for flow in flows.values():
                flow.close()
            self.upstream.close()

    def close(self):
        self.stopped.set()
        self.worker.join()


UDP_GUARD_TABLE = "orbis_tailnet_udp"
UDP_GUARD_STATE = Path("/var/lib/orbis-tailnet-udp")
UDP_GUARD_RULES = "guard.nft"
UDP_GUARD_DROPIN = Path("/etc/systemd/system/tailscaled.service.d/95-orbis-udp-guard.conf")
UDP_NFT = "/usr/sbin/nft"
UDP_IP = "/usr/sbin/ip"


def udp_nft_match(left, right):
    return {"match": {"op": "==", "left": left, "right": right}}


def udp_guard_ports(policy, *, interface="tailscale0"):
    """Accept only the dedicated table with exact socket fences and final drops."""
    if not isinstance(policy, dict) or not isinstance(entries := policy.get("nftables"), list):
        return set()
    prefix = {"family": "inet", "table": UDP_GUARD_TABLE}
    table = {"family": "inet", "name": UDP_GUARD_TABLE}
    chains, accepted, dropped = set(), set(), {"input": set(), "forward": set()}
    found_table = False
    for entry in entries:
        if not isinstance(entry, dict) or len(entry) != 1:
            return set()
        kind, obj = next(iter(entry.items()))
        if kind == "metainfo":
            continue
        if not isinstance(obj, dict):
            return set()
        obj = {key: value for key, value in obj.items() if key != "handle"}
        if kind == "table" and obj == table and not found_table:
            found_table = True
            continue
        if kind == "chain":
            name = obj.get("name")
            if name not in dropped or name in chains or obj != {
                    **prefix, "name": name, "type": "filter", "hook": name, "prio": -150, "policy": "accept"}:
                return set()
            chains.add(name)
            continue
        chain, expr = obj.get("chain"), obj.get("expr")
        if (kind != "rule" or chain not in dropped or not isinstance(expr, list)
                or obj != {**prefix, "chain": chain, "expr": expr}):
            return set()
        if len(expr) not in {2, 6}:
            return set()
        raw = settings_map(expr[0 if len(expr) == 2 else 1], "match").get("right")
        addresses = tailnet_addresses([raw])
        if len(addresses) != 1:
            return set()
        address = next(iter(addresses))
        match = udp_nft_match({"payload": {"protocol": "ip" if address.version == 4 else "ip6", "field": "daddr"}}, str(address))
        if expr == [match, {"drop": None}] and str(address) not in dropped[chain]:
            dropped[chain].add(str(address))
            continue
        if len(expr) != 6 or chain != "input" or str(address) in dropped["input"]:
            return set()
        port = settings_map(expr[2], "match").get("right")
        if (type(port) is not int or metadata_port(port) is None or (str(address), port) in accepted
                or expr != [udp_nft_match({"meta": {"key": "iifname"}}, interface), match,
                            udp_nft_match({"payload": {"protocol": "udp", "field": "dport"}}, port),
                            udp_nft_match({"socket": {"key": "transparent"}}, 1),
                            udp_nft_match({"socket": {"key": "wildcard"}}, 0), {"accept": None}]):
            return set()
        accepted.add((str(address), port))
    if not found_table or chains != set(dropped) or dropped["input"] != dropped["forward"]:
        return set()
    return accepted if dropped["input"] == {address for address, _ in accepted} else set()


def udp_command(*args, timeout=0.6):
    result = subprocess.run(args, capture_output=True, check=True, timeout=timeout)
    if len(result.stdout) > MAX_JSON:
        raise ValueError("The native UDP guard response exceeded its limit")
    return result.stdout


def udp_kernel_guard():
    content = udp_command(UDP_NFT, "--json", "list", "table", "inet", UDP_GUARD_TABLE)
    return udp_guard_ports(unique_json(content))


def udp_exact_routes(addresses):
    routes = set()
    for family in (4, 6):
        if not any((":" in address) == (family == 6) for address in addresses):
            continue
        for row in unique_json(udp_command(UDP_IP, "-j", f"-{family}", "route", "show", "table", "local")):
            destination = row.get("dst")
            if not isinstance(destination, str) or destination == "default":
                continue
            network = ipaddress.ip_network(destination)
            address = str(network.network_address)
            if network.prefixlen != network.max_prefixlen or address not in addresses:
                continue
            if row.get("type") != "local" or row.get("dev") != "lo":
                raise ValueError("A native UDP address already has an incompatible host route")
            routes.add(address)
    return addresses & routes


def udp_guard_bytes(endpoints):
    if not 1 <= len(endpoints) <= 256:
        raise ValueError("The native UDP guard needs between 1 and 256 exact endpoints")
    targets = defaultdict(list)
    for address, port in sorted(endpoints):
        addresses = tailnet_addresses([address])
        if len(addresses) != 1 or str(next(iter(addresses))) != address or type(port) is not int or metadata_port(port) is None:
            raise ValueError("The native UDP guard contains an invalid endpoint")
        targets[address].append(port)
    header = json.dumps(sorted(endpoints), separators=(",", ":"))
    table = f"table inet {UDP_GUARD_TABLE}"
    input_rules, forward_rules = [], []
    for address, ports in targets.items():
        destination = f"{'ip6' if ':' in address else 'ip'} daddr {address}"
        for port in ports:
            input_rules.append(f'    iifname "tailscale0" {destination} udp dport {port} '
                               'socket transparent 1 socket wildcard 0 accept')
        input_rules.append(f"    {destination} drop")
        forward_rules.append(f"    {destination} drop")
    # One nft transaction replaces only this table. The initial add is idempotent
    # on supported nft releases, including versions that predate destroy.
    return ("\n".join([f"# orbis-udp-v1 {header}", f"add {table}", f"delete {table}", f"{table} {{",
                      "  chain input {", "    type filter hook input priority -150; policy accept;",
                      *input_rules, "  }", "  chain forward {",
                      "    type filter hook forward priority -150; policy accept;",
                      *forward_rules, "  }", "}"]) + "\n").encode("ascii")


def udp_root_directory(path, stack, *, create=False):
    parent = ingress_directory_descriptor("/", stack)
    for segment in path.parts[1:-1]:
        parent = ingress_directory_descriptor(segment, stack, parent=parent)
    return ingress_directory_descriptor(path.name, stack, parent=parent, create=create)


def udp_guard_record(directory):
    try:
        raw = ingress_verify_config_file(directory, UDP_GUARD_RULES, MAX_JSON)
    except FileNotFoundError:
        return set()
    marker = b"# orbis-udp-v1 "
    header = raw.split(b"\n", 1)[0]
    if not header.startswith(marker):
        raise ValueError("The saved native UDP guard needs review")
    endpoints = {tuple(item) for item in unique_json(header[len(marker):])}
    if raw != udp_guard_bytes(endpoints):
        raise ValueError("The saved native UDP guard needs review")
    return endpoints


def write_udp_guard_file(directory, name, content, *, replace=False):
    temporary = ".orbis-udp-" + secrets.token_hex(12)
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                         0o600, dir_fd=directory)
    try:
        with os.fdopen(descriptor, "wb") as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        if replace:
            os.replace(temporary, name, src_dir_fd=directory, dst_dir_fd=directory)
        else:
            os.link(temporary, name, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
    finally:
        try:
            os.unlink(temporary, dir_fd=directory)
        except FileNotFoundError:
            pass
        os.fsync(directory)


def managed_udp_guard():
    with ExitStack() as opened:
        try:
            directory = udp_root_directory(UDP_GUARD_STATE, opened)
        except FileNotFoundError:
            return set()
        fcntl.flock(directory, fcntl.LOCK_SH | fcntl.LOCK_NB)
        return udp_guard_record(directory)


def restore_udp_routes(endpoints):
    addresses = {address for address, _ in endpoints}
    for address in sorted(addresses - udp_exact_routes(addresses)):
        network = ipaddress.ip_network(address)
        # An operator's conflicting route is neither replaced nor removed.
        udp_command(UDP_IP, f"-{network.version}", "route", "add", "local", str(network), "dev", "lo", "table", "local")
    return addresses == udp_exact_routes(addresses)


def udp_guard_dropin(path):
    return ("[Unit]\nAfter=nftables.service\nRequiresMountsFor=" + str(path) +
            "\n[Service]\nExecStartPre=" + UDP_NFT + " -f " + str(path) + "\n").encode("ascii")


def udp_guard_boot_ready(path):
    raw = udp_command("/usr/bin/systemctl", "show", "tailscaled.service", "-p", "DropInPaths", "-p", "ExecStartPre",
                      "-p", "NeedDaemonReload", "-p", "ActiveState", timeout=2).decode("utf-8")
    props = dict(line.split("=", 1) for line in raw.splitlines())
    return (props.get("NeedDaemonReload") == "no" and props.get("ActiveState") == "active"
            and str(UDP_GUARD_DROPIN) in props.get("DropInPaths", "").split()
            and any(f"path={UDP_NFT} ; argv[]={UDP_NFT} -f {path} ;" in command
                    and "ignore_errors=no" in command for command in props.get("ExecStartPre", "").split("}")))


def boot_protected_udp_ports():
    try:
        path = UDP_GUARD_STATE / UDP_GUARD_RULES
        with ExitStack() as opened:
            directory = udp_root_directory(UDP_GUARD_DROPIN.parent, opened)
            if ingress_verify_config_file(directory, UDP_GUARD_DROPIN.name, 4096) != udp_guard_dropin(path):
                return set()
        return managed_udp_guard() if udp_guard_boot_ready(path) else set()
    except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
        return set()


def prepare_udp_guard(endpoints):
    """Persist and verify the narrow kernel fence before enabling native TUN."""
    if not endpoints or not os.access(UDP_NFT, os.X_OK):
        return False
    path = UDP_GUARD_STATE / UDP_GUARD_RULES
    dropin = udp_guard_dropin(path)
    try:
        with ExitStack() as opened:
            directory = udp_root_directory(UDP_GUARD_STATE, opened, create=True)
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
            saved = udp_guard_record(directory)
            rules = udp_guard_bytes(saved | endpoints)
            inventory = unique_json(udp_command(UDP_NFT, "--json", "list", "tables"))
            if any(settings_map(item, "table").get("family") == "inet"
                   and settings_map(item, "table").get("name") == UDP_GUARD_TABLE for item in inventory["nftables"]):
                installed = udp_kernel_guard()
                if not installed or not installed <= saved:
                    return False

            unit_dir = udp_root_directory(UDP_GUARD_DROPIN.parent, opened, create=True)
            try:
                if ingress_verify_config_file(unit_dir, UDP_GUARD_DROPIN.name, 4096) != dropin:
                    return False
                install_dropin = False
            except FileNotFoundError:
                install_dropin = True
            if saved != saved | endpoints:
                write_udp_guard_file(directory, UDP_GUARD_RULES, rules, replace=bool(saved))
            udp_command(UDP_NFT, "-f", str(path))
            if udp_kernel_guard() != saved | endpoints or not restore_udp_routes(endpoints):
                return False

            if install_dropin:
                write_udp_guard_file(unit_dir, UDP_GUARD_DROPIN.name, dropin)
            udp_command("/usr/bin/systemctl", "daemon-reload", timeout=5)
            return udp_guard_boot_ready(path)
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError):
        return False


def installed_udp_guard(*, restore=frozenset()):
    try:
        ports = udp_kernel_guard()
        if restore and (managed := managed_udp_guard()) and ports == managed:
            restore_udp_routes(ports & restore)
        routes = udp_exact_routes({address for address, _ in ports})
        return {(address, port) for address, port in ports if address in routes}
    except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
        return set()


class NativeAppUDPRelay:
    """Attach only to approved UDP Services with independently installed host protection."""

    def __init__(self, root, context, state_dir, *, guard=installed_udp_guard, read=None, inventory=None,
                 interface="tailscale0"):
        self.root, self.context, self.state_dir = root, context, state_dir
        self.installation = tailnet_installation(root, context)
        self.guard, self.read, self.inventory = guard, read or read_tailnet_app_policy, inventory or namespace_app_publishers
        self.interface = interface
        self.lock = threading.Lock()
        self.slots = threading.BoundedSemaphore(64)
        self.listeners = {}

    def policy(self):
        try:
            value = validate_tailnet_app_policy(self.read(self.state_dir))
            if value is not None and value["installation"] == self.installation:
                return value
        except (OSError, ValueError, TypeError):
            pass
        return {}

    def enabled(self):
        return bool(self.policy())

    def protected_aliases(self, native, policy, publishers, *, restore=False):
        identity = native["identity"]
        portless = native.get("portless", {})
        guarded_portless = {}
        if portless and (boot := boot_protected_udp_ports()):
            for urn, ports in udp_publisher_ports(publishers).items():
                host = native_udp_alias(identity, urn)
                if host not in portless or "svc:" + host.partition(".")[0] not in policy["seen"]:
                    continue
                endpoints = udp_endpoint_pairs(portless[host], ports)
                if exact_udp_guard_ports(boot, endpoints):
                    guarded_portless[host] = endpoints
        active = set().union(*native["aliases"].values(), *guarded_portless.values())
        if restore and self.guard is installed_udp_guard:
            protected = self.guard(restore=active)
        else:
            protected = self.guard()
        return ({host: endpoints for host, endpoints in native["aliases"].items() if endpoints and endpoints <= protected}
                | {host: endpoints for host, endpoints in guarded_portless.items()
                   if exact_udp_guard_ports(protected, endpoints)})

    def desired(self, native):
        if not native:
            return {}
        policy = self.policy()
        identity = native["identity"]
        if not identity[2] or policy.get("tailnet") != identity[0].partition(".")[2] or policy.get("node") != identity[1]:
            return {}
        publishers = self.inventory(self.root, self.context, transport="udp")
        aliases = self.protected_aliases(native, policy, publishers, restore=True)
        result = {}
        for (urn, port), upstream in publishers.items():
            if not (host := native_udp_alias(identity, urn)):
                continue
            for address, published in aliases.get(host, ()):
                if published == port:
                    result[(urn, host, address, port)] = upstream
        return result

    def reconcile(self, native):
        try:
            desired = self.desired(native)
        except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
            desired = {}
        with self.lock:
            retired = []
            for key, (upstream, listener) in list(self.listeners.items()):
                if desired.get(key) != upstream or not listener.listening():
                    self.listeners.pop(key)
                    listener.stopped.set()
                    retired.append(listener)
            for listener in retired:
                listener.close()
            for key, upstream in desired.items():
                if key in self.listeners:
                    continue
                pinned = None
                try:
                    pinned = PinnedAppEndpoint(upstream.pid, upstream.sandbox, upstream.address, upstream.target)
                    if not pinned.udp_bound():
                        pinned.close()
                        continue
                    listener = PrivateAppUDPSocket(key[2], key[3], pinned, self.slots, interface=self.interface)
                    self.listeners[key] = upstream, listener
                except (OSError, ValueError, RuntimeError):
                    if pinned is not None:
                        pinned.close()

    def close(self):
        self.reconcile({})

    def routes(self, native):
        if not native:
            return {}
        ready = defaultdict(list)
        policy = self.policy()
        identity = native["identity"]
        if policy.get("tailnet") != identity[0].partition(".")[2] or policy.get("node") != identity[1]:
            return {}
        publishers = self.inventory(self.root, self.context, transport="udp") if native.get("portless") else {}
        aliases = self.protected_aliases(native, policy, publishers)
        with self.lock:
            for urn, host, port in sorted({(urn, host, port) for urn, host, _, port in self.listeners}):
                allowed = aliases.get(host, set())
                addresses = {address for address, published in allowed if published == port}
                if (not addresses
                        or not all((active := self.listeners.get((urn, host, address, port))) and active[1].listening()
                                   and (host not in native.get("portless", {}) or active[0] == publishers.get((urn, port)))
                                   for address in addresses)):
                    continue
                ready[urn].append({"protocol": "udp", "host": host, "port": port})
        return dict(ready)


def native_tcp_service_conflict(config, host, service):
    def conflicting(scope):
        return (any(key.partition(":")[0] == host for key in settings_map(scope, "Web"))
                or any(key.partition(":")[0] == host and allowed
                       for key, allowed in settings_map(scope, "AllowFunnel").items()))

    foreground = config.get("Foreground")
    return (conflicting(config) or (foreground is not None and not isinstance(foreground, dict))
            or any(not isinstance(scope, dict) or service in settings_map(scope, "Services") or conflicting(scope)
                   for scope in (foreground or {}).values()))


class NativeTCPObservation(NamedTuple):
    identity: tuple[str, str, bool]
    config: dict
    etag: str
    advertised: frozenset[str]
    definitions: dict
    approved: dict
    node_ips: list
    namespace: bool


def native_tcp_setup_observation(request, dashboard_url):
    status, _ = request("/status?peers=false")
    identity = native_status_identity(status)
    if identity is None or not identity[2]:
        return None
    config, etag = request("/serve-config")
    if (not isinstance(config, dict) or not isinstance(config.get("Services", {}), dict)
            or not isinstance(etag, str) or not re.fullmatch(r"[a-f0-9]{64}", etag)):
        return None
    dashboard = urlsplit(dashboard_url)
    port = dashboard.port or 443
    listener = loopback_handler(config, identity[0], port)
    if (dashboard.scheme != "https" or dashboard.netloc != identity[0] + (f":{port}" if port != 443 else "")
            or dashboard.path or dashboard.query or dashboard.fragment or not listener
            or dashboard_route(config, identity[0], listener) != ("ready", port)):
        return None
    prefs, _ = request("/prefs")
    definitions, _ = request("/services")
    advertised = prefs.get("AdvertiseServices") if isinstance(prefs, dict) else None
    if (not isinstance(prefs, dict) or
            advertised is not None and (not isinstance(advertised, list) or any(not isinstance(item, str) for item in advertised))
            or definitions is not None and not isinstance(definitions, dict)):
        return None
    approved = native_service_host_approvals(status)
    node_ips = status.get("TailscaleIPs")
    if not isinstance(node_ips, list) or not tailnet_address(node_ips):
        return None
    return NativeTCPObservation(identity, config, etag, frozenset(advertised or ()), definitions or {}, approved, node_ips,
                                namespace_tcp_version(status))


def native_tcp_service_plan(observation, publishers):
    identity, config, _, advertised, definitions, approved, node_ips, namespace = observation
    by_app = defaultdict(list)
    for (urn, port), publisher in publishers.items():
        by_app[urn, isinstance(publisher, NamespaceAppPublisher) and publisher.mixed_web].append(port)
    plan = {}
    additions = {}
    for (urn, mixed_web), ports in sorted(by_app.items()):
        host = native_tcp_alias(identity, urn, mixed_web)
        if host is None:
            continue
        service = "svc:" + host.partition(".")[0]
        ports = sorted(ports)
        forwards = {}
        for port in ports:
            publisher = publishers[(urn, port)]
            if isinstance(publisher, NamespaceAppPublisher):
                forwards[str(port)] = {"TCPForward": f"unix:{publisher.path}"}
            else:
                forwards[str(port)] = {"TCPForward": f"127.0.0.1:{port}"}
        desired = {"TCP": forwards}
        local = settings_map(config, "Services")
        defined = definitions.get(service)
        definition_ports = defined.get("Ports") if isinstance(defined, dict) else None
        approval = (isinstance(definition_ports, list) and all(
            (bounds := tcp_service_port_bounds(item)) is not None and bounds[0] == bounds[1]
            for item in definition_ports)
                    and len(definition_ports) == len(ports)
                    and {listen for _, listen in private_tcp_forward(config, desired, service, host, defined,
                                                                    approved, node_ips, unix=namespace)}
                    == set(ports))
        if native_tcp_service_conflict(config, host, service) or (service in local and local[service] != desired):
            action = "review-existing"
        elif service in local:
            action = "current" if service in advertised and approval else (
                "approve-host" if service in advertised else "advertise-host")
        elif service in advertised or (service in definitions and not approval):
            action = "review-existing"
        else:
            action = "register-host" if approval else "define-and-register"
            additions[service] = desired
        plan[service] = {"app": urn, "service": service, "ports": ports, "action": action}
    return plan, additions


def pending_tcp_services(plan, excluded):
    return [{**item, "action": "review-existing"} if item["service"] in excluded
            and item["action"] in {"register-host", "define-and-register"} else item
            for item in plan.values() if item["action"] != "current"]


def prepare_native_tcp_services(root, context, dashboard_url, *, request=local_request, inventory=None,
                                advertise=advertise_native_service, publish=publish_native_service_additions,
                                excluded=frozenset(), released=None):
    """Stage fresh app TCP routes during explicit setup, keeping existing routes intact."""
    try:
        observation = native_tcp_setup_observation(request, dashboard_url)
        if observation is None:
            return []
        if inventory is None:
            def inventory(root, context):
                private = namespace_app_publishers(root, context) if observation.namespace else {}
                return private | protected_tcp_publishers(root, context)
        publishers = inventory(root, context)
        plan, additions = native_tcp_service_plan(observation, publishers)
        additions = {service: mapping for service, mapping in additions.items() if service not in excluded}
        identity, config, etag = observation.identity, observation.config, observation.etag
        suffix = identity[0].partition(".")[2]
        if (additions and inventory(root, context) == publishers
                and native_tcp_setup_observation(request, dashboard_url) == observation
                and publish(request, identity, config, etag, additions)):
            # Roll back only this invocation's exact, unadvertised records if
            # their publisher disappeared before the mappings could go live.
            current = native_tcp_setup_observation(request, dashboard_url)
            latest = inventory(root, context)
            if current is None or current.identity != identity:
                return []
            if latest != publishers:
                local = settings_map(current.config, "Services")
                discard = {service for service, mapping in additions.items()
                           if service not in current.advertised and local.get(service) == mapping
                           and any(publishers.get((plan[service]["app"], port)) != latest.get((plan[service]["app"], port))
                                   for port in plan[service]["ports"])
                                   and not native_tcp_service_conflict(current.config, service.removeprefix("svc:") + "." + suffix, service)}
                if (discard and inventory(root, context) == latest
                        and native_tcp_setup_observation(request, dashboard_url) == current):
                    removed = replace_native_services(request, identity, current.config, current.etag,
                                                      {service: value for service, value in local.items() if service not in discard})
                    if removed and released is not None:
                        released(discard)
                final = native_tcp_setup_observation(request, dashboard_url)
                if final is None or final.identity != identity:
                    return []
                plan, _ = native_tcp_service_plan(final, inventory(root, context))
                return pending_tcp_services(plan, excluded)
            deadline = time.monotonic() + 8
            attempted = set()
            for service, mapping in additions.items():
                if time.monotonic() >= deadline:
                    break
                current = native_tcp_setup_observation(request, dashboard_url)
                if current is None or current.identity != identity or inventory(root, context) != publishers:
                    break
                host = service.removeprefix("svc:") + "." + suffix
                if (settings_map(current.config, "Services").get(service) != mapping
                        or native_tcp_service_conflict(current.config, host, service)
                        or current.advertised != observation.advertised
                        or current.definitions != observation.definitions or current.approved != observation.approved
                        or current.node_ips != observation.node_ips):
                    continue
                try:
                    attempted.add(service)
                    advertise(service)
                    # Each successful append updates the expected preferences only for this service.
                    after, _ = request("/prefs")
                    expected = current.advertised | {service}
                    if isinstance(after, dict) and set(after.get("AdvertiseServices") or ()) == expected:
                        observation = observation._replace(advertised=expected)
                except NativeAdvertisementNotStarted:
                    attempted.remove(service)
                except (OSError, subprocess.SubprocessError):
                    continue
            discard_unstarted_services(request, identity, config, additions, attempted, released)
        if additions:
            final = native_tcp_setup_observation(request, dashboard_url)
            if final is None or final.identity != identity:
                return []
            plan, _ = native_tcp_service_plan(final, inventory(root, context))
        return pending_tcp_services(plan, excluded)
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException, subprocess.SubprocessError):
        return []


def native_udp_service_plan(observation, publishers, excluded):
    apps = defaultdict(set)
    for urn, port in publishers:
        apps[urn].add(port)
    verified_ports = udp_publisher_ports(publishers)
    plan, additions = {}, {}
    local = settings_map(observation.config, "Services")
    for urn, ports in sorted(apps.items()):
        host = native_udp_alias(observation.identity, urn)
        if host is None:
            continue
        service = "svc:" + host.partition(".")[0]
        definition = observation.definitions.get(service)
        endpoints = private_udp_binding(observation.config, service, host, definition,
                                        observation.approved, observation.node_ips)
        if not endpoints and verified_ports.get(urn) == ports:
            addresses = portless_udp_service_addresses(observation.config, service, host, definition,
                                                       observation.approved, observation.node_ips)
            endpoints = udp_endpoint_pairs(addresses, ports)
        exact = {port for _, port in endpoints} == ports
        if (native_tcp_service_conflict(observation.config, host, service)
                or service in local and (local[service] != {"Tun": True} or local[service]["Tun"] is not True)):
            action = "review-existing"
        elif service in local:
            action = "current" if exact and service in observation.advertised else "review-existing"
        elif service in excluded or service in observation.advertised:
            action = "review-existing"
        elif service not in observation.definitions:
            action = "define"
        elif not exact:
            action = "review-approval"
        else:
            action = "prepare-guard"
            additions[service] = endpoints
        if action != "current":
            plan[service] = {"app": urn, "service": service, "ports": sorted(ports), "action": action}
    return plan, additions


def prepare_native_udp_services(root, context, dashboard_url, *, request=local_request, inventory=namespace_app_publishers,
                                guard=prepare_udp_guard, runtime_guard=installed_udp_guard,
                                advertise=advertise_native_service, publish=publish_native_service_additions,
                                excluded=frozenset(), released=None):
    """Publish only newly approved UDP-only Services behind a verified boot fence."""
    try:
        snapshot = native_tcp_setup_observation(request, dashboard_url)
        if snapshot is None or not snapshot.namespace:
            return []
        publishers = inventory(root, context, transport="udp")
        plan, routes = native_udp_service_plan(snapshot, publishers, excluded)
        if not routes:
            return list(plan.values())
        endpoints = set().union(*routes.values())
        portless = {service for service in routes if "Ports" not in snapshot.definitions[service]}
        portless_endpoints = set().union(*(routes[service] for service in portless))
        if (not guard(endpoints)
                or portless and not exact_udp_guard_ports(runtime_guard(), portless_endpoints)
                or inventory(root, context, transport="udp") != publishers
                or native_tcp_setup_observation(request, dashboard_url) != snapshot):
            return list(plan.values())
        additions = {service: {"Tun": True} for service in routes}
        if not publish(request, snapshot.identity, snapshot.config, snapshot.etag, additions):
            return list(plan.values())

        expected_config = {**snapshot.config, "Services": {**settings_map(snapshot.config, "Services"), **additions}}
        expected_advertised = snapshot.advertised
        attempted = set()
        for service, endpoints in routes.items():
            current = native_tcp_setup_observation(request, dashboard_url)
            if (current is None or current != snapshot._replace(config=expected_config, etag=current.etag,
                                                               advertised=expected_advertised)
                    or inventory(root, context, transport="udp") != publishers):
                break
            guarded = runtime_guard()
            if not endpoints <= guarded or service in portless and not exact_udp_guard_ports(guarded, endpoints):
                break
            try:
                attempted.add(service)
                advertise(service)
            except NativeAdvertisementNotStarted:
                attempted.remove(service)
                break
            except (OSError, subprocess.SubprocessError):
                break
            expected_advertised = expected_advertised | {service}

        current = native_tcp_setup_observation(request, dashboard_url)
        if current is None or current.identity != snapshot.identity:
            return []
        unadvertised = additions.keys() - current.advertised - attempted
        if (unadvertised and current.config == expected_config
                and snapshot.advertised <= current.advertised <= snapshot.advertised | additions.keys()
                and native_tcp_setup_observation(request, dashboard_url) == current):
            local = {service: mapping for service, mapping in expected_config["Services"].items()
                     if service not in unadvertised}
            if replace_native_services(request, current.identity, current.config, current.etag, local):
                if released is not None:
                    released(unadvertised)
                current = native_tcp_setup_observation(request, dashboard_url)
                if current is None or current.identity != snapshot.identity:
                    return []
        pending, _ = native_udp_service_plan(current, inventory(root, context, transport="udp"), excluded)
        return list(pending.values())
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException, subprocess.SubprocessError):
        return []


TAILNET_APP_POLICY = "tailnet-app-enrollment.json"
ORBIS_APP_SERVICE = re.compile(r"svc:orbis-(?:app|tcp|udp)-[a-f0-9]{24}")


def tailnet_installation(root, context):
    return hashlib.sha256(os.fsencode(root.resolve(strict=True)) + b"\0" + context.encode("ascii")).hexdigest()


def read_tailnet_app_policy(state_dir):
    with ExitStack() as opened:
        directory = ingress_directory_descriptor(state_dir, opened, exact_mode=0o700)
        try:
            policy = unique_json(ingress_verify_config_file(directory, TAILNET_APP_POLICY, MAX_JSON))
        except FileNotFoundError:
            return None
        if not isinstance(policy, dict):
            raise ValueError("Tailscale app enrollment state is invalid")
        return policy


def validate_tailnet_app_policy(policy):
    if policy is None:
        return None
    if (not isinstance(policy, dict) or set(policy) != {"version", "installation", "tailnet", "node", "seen"}
            or type(policy["version"]) is not int or policy["version"] != 1
            or not isinstance(policy["installation"], str) or not re.fullmatch(r"[a-f0-9]{64}", policy["installation"])
            or not isinstance(policy["tailnet"], str) or not valid_dns("orbis." + policy["tailnet"])
            or not isinstance(policy["node"], str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", policy["node"])
            or not isinstance(policy["seen"], list)
            or any(not isinstance(name, str) or not ORBIS_APP_SERVICE.fullmatch(name) for name in policy["seen"])
            or policy["seen"] != sorted(set(policy["seen"]))):
        raise ValueError("Tailscale app enrollment state requires review")
    return policy


class TailnetAppEnrollment:
    """Persist an operator's opt-in and reconcile new apps on the same tailnet."""

    def __init__(self, root, context, state_dir, *, write, request=local_request, read=read_tailnet_app_policy,
                 blocked=lambda: False):
        self.root, self.context, self.state_dir = root, context, state_dir
        self.request, self.read, self.write = request, read, write
        self.blocked = blocked
        self.installation = tailnet_installation(root, context)
        self.lock = threading.Lock()

    def _policy(self):
        return validate_tailnet_app_policy(self.read(self.state_dir))

    def reconcile(self, *, requested=False):
        with self.lock:
            try:
                return self._reconcile(requested)
            except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException, subprocess.SubprocessError):
                return {"appEnrollment": "unavailable"}

    def _reconcile(self, requested):
        before = self._policy()
        if before is None and not requested:
            return {"appEnrollment": "disabled"}
        if self.blocked():
            return {"appEnrollment": "unavailable"}
        identity = native_node_identity(self.request)
        if identity is None:
            return {"appEnrollment": "unavailable"}
        scope = {"version": 1, "installation": self.installation, "tailnet": identity[0].partition(".")[2], "node": identity[1]}
        same_scope = before is not None and all(before[key] == value for key, value in scope.items())
        if not (same_scope or requested):
            return {"appEnrollment": "review-tailnet"}
        dashboard, _ = native_service_routes(self.request)
        waiting = {"appEnrollment": "waiting-for-dashboard"}
        if dashboard is None and not requested:
            return waiting
        config, _ = self.request("/serve-config")
        if config is None and dashboard is None:
            config = {}
        prefs, _ = self.request("/prefs")
        advertised = prefs.get("AdvertiseServices") if isinstance(prefs, dict) else None
        if (not isinstance(config, dict) or not isinstance(config.get("Services", {}), dict)
                or not isinstance(prefs, dict) or advertised is not None and not isinstance(advertised, list)
                or native_node_identity(self.request) != identity):
            return {"appEnrollment": "unavailable"}
        known = set(before["seen"]) if same_scope else set()
        known.update(name for name in (*settings_map(config, "Services"), *(advertised or ()))
                     if isinstance(name, str) and ORBIS_APP_SERVICE.fullmatch(name))
        saved = before

        def save(names):
            nonlocal saved
            record = {**scope, "seen": sorted(names)}
            if record != saved:
                if len(json.dumps(record, separators=(",", ":")).encode()) >= MAX_JSON:
                    raise ValueError("Tailscale app enrollment state exceeds its limit")
                self.write(self.state_dir / TAILNET_APP_POLICY, record)
                saved = record

        # Persist consent for this native identity before HTTPS or the service tag is ready.
        save(known)
        if dashboard is None:
            return waiting
        started = set()

        def bound_request(path, **changes):
            if self.blocked():
                raise OSError("Tailscale app reconciliation is deferred during maintenance")
            if changes and native_node_identity(self.request) != identity:
                raise OSError("The active tailnet changed")
            value = self.request(path, **changes)
            if path == "/status?peers=false" and native_status_identity(value[0]) != identity:
                raise OSError("The active tailnet changed")
            return value

        def release(names):
            pending = names & started
            save(known - pending)
            known.difference_update(pending)
            started.difference_update(pending)

        def publish(request, observed, old, etag, additions):
            # A name previously seen or reserved is never auto-created after an operator removes it.
            names = additions.keys()
            if (observed != identity or names & known or any(not ORBIS_APP_SERVICE.fullmatch(name) for name in names)
                    or native_node_identity(request) != identity
                    or request("/serve-config") != (old, etag)):
                return False
            save(known | names)
            known.update(names)
            started.update(names)
            rejected = False

            def observed_request(path, **changes):
                nonlocal rejected
                try:
                    return request(path, **changes)
                except StaleServeConfig:
                    rejected = True
                    raise

            committed = publish_native_service_additions(observed_request, identity, old, etag, additions)
            if rejected:
                # A 412 is a definite CAS rejection. Retry only names that no other writer installed.
                current, _ = request("/serve-config")
                if (isinstance(current, dict) and isinstance(current.get("Services", {}), dict)
                        and native_node_identity(request) == identity):
                    release(names - settings_map(current, "Services").keys())
                return False
            return committed

        protected = reconcile_protected_tailnet(self.root, self.context, request=bound_request, enroll=True,
                                               publish=publish, excluded=known, released=release)
        tcp = prepare_native_tcp_services(self.root, self.context, dashboard, request=bound_request,
                                          publish=publish, excluded=known, released=release)
        result = {"appEnrollment": "enabled", "protectedApps": protected}
        if tcp:
            result["pendingTcpServices"] = tcp
        udp = prepare_native_udp_services(self.root, self.context, dashboard, request=bound_request,
                                          publish=publish, excluded=known, released=release)
        if udp:
            result["pendingUdpServices"] = udp
        return result

    def supervise(self, stop):
        while not stop.is_set():
            self.reconcile()
            stop.wait(20)


def tailscale_routes(root, context, *, probes, request=local_request, inventory=app_ports, https=app_https,
                     protected=None, paths=app_probe_paths, tcp_inventory=installed_tcp_candidates, connect=tcp_handshake,
                     udp_ready=None):
    """Return approved private routes and typed connection details owned by installed apps."""
    native_tcp = {}
    native_udp = {} if udp_ready is not None else None
    dashboard, aliases = native_service_routes(request, tcp=native_tcp, udp=native_udp)
    candidates = defaultdict(set)
    if aliases:
        try:
            owners = inventory(root, context)
            for host, (address, port) in aliases.items():
                if len(owners.get(port, ())) == 1:
                    urn = next(iter(owners[port]))
                    candidates[urn].add((host, address, port))
            if dashboard:
                without_direct = {host: binding for host, binding in aliases.items() if not owners.get(binding[1])}
                bindings = (protected(root, context, without_direct) if protected is not None else
                            protected_app_bindings(root, context, without_direct, request=request))
                suffixes = paths(root, context, bindings)
                for urn, host in bindings.items():
                    address, port = aliases[host]
                    candidates[urn] = {(host, address, port, dashboard, suffixes.get(urn, "/"))}
        except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException, subprocess.SubprocessError):
            pass
    response = {"version": 1, "apps": probes.verify(candidates, https)}
    try:
        tcp = probes.verify_tcp(tcp_inventory(root, context, native_tcp) if native_tcp else set(), connect)
    except (OSError, ValueError, TypeError, AttributeError, http.client.HTTPException, subprocess.SubprocessError):
        tcp = {}
    if tcp:
        response["tcpEndpoints"] = tcp
    if native_udp:
        try:
            udp = udp_ready(native_udp)
            if udp:
                response["udpEndpoints"] = udp
        except (OSError, ValueError, TypeError, AttributeError, subprocess.SubprocessError):
            pass
    return response


def tailscale_guided_setup(root, context, *, requested=False, ask=None, enroll_apps=None, install_native=None):
    """Set up private access after the selected Orbis installation is healthy."""
    current = tailscale_status(root, context)
    if current["dashboardUrl"] and not requested:
        return current
    if not requested:
        answer = ask("Set up private Tailscale access? This can install the native Tailscale package. [y/N]: ") if ask else ""
        if answer.strip().lower() not in {"y", "yes"}:
            detected = current["state"] not in {"not-installed", "unavailable"} or current.get("nativeInstalled") is True
            return current if detected else None
    consent = {"setupRequested": True}
    installed_now = False
    if current["state"] == "not-installed" and install_native is not None:
        try:
            installed_now = install_native() is True
        except (OSError, ValueError, RuntimeError, subprocess.SubprocessError):
            return {**tailscale_status(root, context), **consent, "nativeSetup": "needs-attention"}
        current = tailscale_status(root, context)
    if ask is not None and current["state"] in {"needs-login", "disconnected"}:
        fresh_sign_in = installed_now and current["state"] == "needs-login"
        if fresh_sign_in or ask("Run Tailscale on this host now so you can join or reconnect to your tailnet? [y/N]: ").strip().lower() in {"y", "yes"}:
            join_tailnet()
            current = tailscale_status(root, context)
    if current["state"] != "connected" or current.get("dashboardSetup") == "enable-https":
        return {**current, **consent}
    dashboard = current
    if not current["dashboardUrl"]:
        if current["dashboard"] == "conflict" or prepare_dashboard_ingress(root, context) == "conflict":
            return {**current, **consent, "dashboard": "conflict"}
        dashboard = configure_dashboard(root, context)
    if enroll_apps is not None:
        return {**dashboard, **consent, **enroll_apps(root, context)}
    if dashboard["dashboardUrl"]:
        result = {**dashboard, **consent, "protectedApps": reconcile_protected_tailnet(root, context, enroll=True)}
        tcp = prepare_native_tcp_services(root, context, dashboard["dashboardUrl"])
        if tcp:
            result["pendingTcpServices"] = tcp
        udp = prepare_native_udp_services(root, context, dashboard["dashboardUrl"])
        if udp:
            result["pendingUdpServices"] = udp
        return result
    return {**dashboard, **consent}


def dashboard_join_tailnet(progress):
    """Only the operator setup response can carry the short-lived sign-in URL."""
    client = shutil.which("tailscale", path=NATIVE_PATH)
    if not client:
        raise ValueError("Tailscale is not available")
    with subprocess.Popen([client, "up", "--timeout=2m"], stdin=subprocess.DEVNULL,
                          stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                          env={"PATH": NATIVE_PATH}) as process:
        deadline = time.monotonic() + 125
        try:
            while process.poll() is None and time.monotonic() < deadline:
                try:
                    data, _ = local_request("/status?peers=false")
                    url = data.get("AuthURL") if isinstance(data, dict) else None
                    if isinstance(url, str) and re.fullmatch(r"https://login\.tailscale\.com/a/[a-zA-Z0-9_-]{1,256}", url):
                        progress("sign-in", url=url)
                except (ValueError, OSError, http.client.HTTPException):
                    pass
                try:
                    process.wait(timeout=1)
                except subprocess.TimeoutExpired:
                    continue
        finally:
            if process.poll() is None:
                process.kill()


def join_tailnet():
    client = shutil.which("tailscale", path=NATIVE_PATH)
    if client is None:
        return
    try:
        with open("/dev/tty", "r+b", buffering=0) as operator:
            # The official command owns its sign-in prompt and URL. A bounded
            # operator terminal session keeps link data out of product output.
            subprocess.run([client, "up", "--timeout=2m"], stdin=operator, stdout=operator, stderr=operator,
                           env={"PATH": NATIVE_PATH}, check=False, timeout=125)
    except (OSError, subprocess.SubprocessError):
        pass


def tailscale_setup_guidance(status):
    if status.get("nativeSetup") == "needs-attention" and not status["dashboardUrl"]:
        return (f"Native Tailscale setup requires attention. Check the host’s existing Tailscale and package configuration, "
                f"then retry private access setup. See {INSTALL_HELP}")
    waiting_for_apps = status.get("appEnrollment") == "waiting-for-dashboard"
    waiting_message = "Private app enrollment will resume when the Dashboard route and Tailscale service host are ready."
    if status["dashboardUrl"]:
        output = ["Private Tailscale Dashboard: " + status["dashboardUrl"]]
        if status.get("appEnrollment") == "unavailable":
            output.append("Automatic app enrollment is paused. Verify the Host service and rerun Orbis setup with Tailscale enabled.")
        elif waiting_for_apps:
            output.append(waiting_message)
        apps = status.get("protectedApps")
        pending_web = apps.get("pendingServices", []) if isinstance(apps, dict) else []
        if isinstance(apps, dict):
            state, count = apps.get("state"), apps.get("count")
            if state in {"updated", "current", "awaiting-approved-services"}:
                if count:
                    output.append(f"Private local gateway configured for {count} managed web apps.")
                pending = pending_web
                if pending:
                    if any(item["action"] != "review-existing" for item in pending):
                        output.append("For services below that need setup, use Tailscale Admin → Services to check or define HTTPS on TCP 443. "
                                      "Grant access only to the intended tailnet members and approve this host when it appears as pending.")
                        if apps.get("nativeNodeTagged") is not True:
                            output.append("Assign this Tailscale device a service-hosting tag allowed by your tailnet policy first.")
                    for item in pending:
                        app, service, action = item["app"], item["service"], item["action"]
                        output.append(f"  {app} ({service})")
                        if action == "define-and-register":
                            output.append(f"    After defining the service, run sudo tailscale serve --service={service} "
                                          f"--https=443 http://127.0.0.1:{apps['loopbackPort']}")
                        elif action == "approve-host":
                            output.append("    Check for this host in Tailscale Admin and approve it if pending.")
                            output.append("    If the service was defined after advertising began and this host is absent from both the "
                                          "pending and approved lists, verify the existing mapping and re-advertise it. "
                                          f"Run sudo tailscale serve drain {service}, then sudo tailscale serve advertise {service}.")
                        elif action == "advertise-host":
                            output.append("    After defining this service in Tailscale Admin, run "
                                          f"sudo tailscale serve advertise {service}, then approve this host.")
                        else:
                            output.append("    Review the existing service definition or custom Serve configuration before changing it.")
                    output.append("See https://tailscale.com/docs/features/tailscale-services")
            if state == "conflict":
                output.append("The existing private app routing requires operator review.")
            if state == "unavailable":
                output.append("The isolated app gateway is unavailable. Check the selected Orbis proxy and native Tailscale identity.")
        pending_tcp = status.get("pendingTcpServices", [])
        if pending_tcp:
            output.append("Review these private TCP services in Tailscale Admin → Services. Grant access to the intended members.")
            for item in pending_tcp:
                service, action = item["service"], item["action"]
                ports = ", ".join(f"tcp:{port}" for port in item["ports"])
                output.append(f"  {item['app']} ({service}) on {ports}")
                if action == "approve-host":
                    output.append("    Define the service if needed, then approve this host.")
                elif action == "advertise-host":
                    output.append(f"    To complete registration, run sudo tailscale serve advertise {service}.")
                elif action in {"define-and-register", "register-host"}:
                    output.append("    Run Orbis setup with Tailscale enabled to complete the local mapping.")
                else:
                    output.append("    Review the existing service definition and any custom Serve mapping.")
            output.append("See https://tailscale.com/docs/features/tailscale-services")
        pending_udp = status.get("pendingUdpServices", [])
        if pending_udp:
            output.append("Review these private UDP services in Tailscale Admin → Services.")
            guidance = {
                "define": "After defining a Linux TUN Service in Do not validate mode, pre-approve this tagged host and limit access to the intended peers on the listed UDP ports.",
                "review-approval": "Verify the exact UDP ports, the service IPs and the host's service auto-approval in your tailnet policy.",
                "prepare-guard": "Check that nftables is installed and tailscaled is active. Review the host firewall and rerun Orbis setup.",
                "review-existing": "Review the existing service and its host advertisement before changing it.",
            }
            for item in pending_udp:
                ports = ", ".join(f"udp:{port}" for port in item["ports"])
                output.append(f"  {item['app']} ({item['service']}) on {ports}")
                output.append("    " + guidance[item["action"]])
            output.append("UDP routes stay unavailable until Orbis verifies the listed ports and the host firewall.")
            output.append("See https://tailscale.com/docs/features/tailscale-services#layer-3-endpoints-network-layer")
        if pending_web or pending_tcp or pending_udp:
            output.append("Grant the tagged host client access to each listed Service on its exact ports so Orbis can verify the private routes.")
        return "\n".join(output)
    message = {
        "not-installed": f"Install the native Linux Tailscale package, then join your tailnet on this host: {INSTALL_HELP}",
        "unavailable": "Start the native tailscaled service and check its status on this host.",
        "disconnected": "Connect this server to your tailnet with sudo tailscale up.",
        "needs-login": "Run sudo tailscale up on this server and sign in to your own tailnet.",
        "needs-approval": "Approve this server in your Tailscale admin console.",
        "key-expired": "Reauthenticate this server in Tailscale on the host.",
        "connecting": "Wait for this server to finish connecting to your tailnet.",
    }.get(status["state"])
    if message is not None:
        return message + " Run the Orbis installer with --tailscale to retry after setup."
    if status["dashboard"] == "conflict":
        return "An existing Tailscale Serve or Funnel route requires review. Its configuration was preserved."
    if status.get("dashboardSetup") == "enable-https":
        return f"Enable HTTPS certificates in Tailscale Admin → DNS, then rerun the Orbis installer with --tailscale. {HTTPS_HELP}"
    if waiting_for_apps:
        return f"Check the private Dashboard address in Orbis Settings once Tailscale HTTPS is ready. {waiting_message}"
    return (f"Private Dashboard access needs an isolated Orbis listener and Tailscale HTTPS certificates. {HTTPS_HELP}\n"
            "Review any existing Serve route on this host before retrying setup.")

# Dedicated ingress for installs whose public proxy predates private listeners.
INGRESS_IMAGE = "traefik@sha256:8301d6f60957a422f98918aacf2b01482abde3e74ead3719aabdb7c64045fe28"  # renovate: tag=v3.7.20
# Retain custody of the existing gateway through a signed host upgrade.
INGRESS_PREDECESSORS = {"traefik@sha256:31267173a15b4944e797a76ffd9c419707c8d8b32fe5b610f80cd0cfa05f372d"}
INGRESS_CONTAINER_DIRECTORY = "/etc/orbis-tailnet"
INGRESS_STATIC = "traefik.yml"
INGRESS_DYNAMIC = "dynamic"
INGRESS_ROUTE_FILES = {"orbis-tailnet.yml", "orbis-tailnet-dashboard.yml"}
INGRESS_ENTRYPOINTS = ("orbis-tailnet-dashboard", "orbis-tailnet", "traefik")
INGRESS_BINARY = "/usr/local/bin/traefik"
INGRESS_ARGUMENTS = (f"--configFile={INGRESS_CONTAINER_DIRECTORY}/{INGRESS_STATIC}",)
INGRESS_LOOPBACK = "127.0.0.1"
INGRESS_PORT_START = 700
INGRESS_PORT_END = 1024
INGRESS_CAP_BIND_SERVICE = 1 << 10
INGRESS_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
INGRESS_DOCKER_SOCKET = Path("/run/docker.sock")
INGRESS_DOCKER_ENDPOINT = "unix:///run/docker.sock"
INGRESS_SAFE_ENDPOINTS = {INGRESS_DOCKER_ENDPOINT, "unix:///var/run/docker.sock"}
INGRESS_LABEL_PREFIX = "com.twentylines.orbis.tailnet."
INGRESS_ID = re.compile(r"[a-f0-9]{64}")
INGRESS_CONTEXT = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,127}")
INGRESS_DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
INGRESS_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
INGRESS_OPERATION_FAILURES = (OSError, ValueError, TypeError, AttributeError, KeyError, IndexError,
                      subprocess.SubprocessError, http.client.HTTPException, struct.error)


class DedicatedGateway(NamedTuple):
    id: str
    dashboardPort: int
    appsPort: int
    apiPort: int


def ingress_docker_cli(*arguments, timeout=3):
    binary = shutil.which("docker", path=INGRESS_PATH)
    if binary is None:
        raise OSError("Docker is unavailable.")
    completed = subprocess.run([binary, *arguments], env={"PATH": INGRESS_PATH}, stdout=subprocess.PIPE,
                               stderr=subprocess.DEVNULL, timeout=timeout, check=True)
    if len(completed.stdout) > 256 * 1024:
        raise ValueError("Gateway inspection exceeded its limit.")
    return completed.stdout.decode("utf-8")


def ingress_docker(*args, timeout=3):
    return ingress_docker_cli("--host", INGRESS_DOCKER_ENDPOINT, *args, timeout=timeout)


def ingress_local_authority(root, context):
    if (os.geteuid() != 0 or not root.is_absolute() or any(char in str(root) for char in ',\r\n"')
            or root.resolve(strict=True) != root or not isinstance(context, str) or not INGRESS_CONTEXT.fullmatch(context)):
        return False
    reported = json.loads(ingress_docker_cli("--context", context, "context", "inspect", context,
                                    "--format", "{{json .Endpoints.docker.Host}}"))
    if reported not in INGRESS_SAFE_ENDPOINTS:
        return False
    details = INGRESS_DOCKER_SOCKET.lstat()
    if details.st_uid != 0 or not stat.S_ISSOCK(details.st_mode):
        return False
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(1)
        connection.connect(str(INGRESS_DOCKER_SOCKET))
        credentials = connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
    _pid, user, _group = struct.unpack("3i", credentials)
    if user != 0:
        return False
    info = json.loads(ingress_docker("info", "--format", '{"os":{{json .OSType}},"security":{{json .SecurityOptions}}}'))
    return (info.get("os") == "linux" and isinstance(info.get("security"), list)
            and not any("name=rootless" in item or "name=userns" in item for item in info["security"]))


def ingress_protected_port_end():
    with open("/proc/sys/net/ipv4/ip_unprivileged_port_start", encoding="ascii") as setting:
        value = setting.read(20).strip()
    if not re.fullmatch(r"[0-9]{1,5}", value) or not INGRESS_PORT_START + 3 <= int(value) <= 65535:
        raise ValueError("Protected host loopback ports are unavailable.")
    return min(INGRESS_PORT_END, int(value))


def ingress_root_key(root):
    return hashlib.sha256(os.fsencode(root)).hexdigest()


def ingress_container_name(root):
    return "orbis-tailnet-ingress-" + ingress_root_key(root)[:20]


def ingress_owner_labels(root, transaction):
    return {INGRESS_LABEL_PREFIX + "root": ingress_root_key(root), INGRESS_LABEL_PREFIX + "version": "1",
            INGRESS_LABEL_PREFIX + "transaction": transaction}


def ingress_static_bytes(ports):
    config = {
        "entryPoints": {name: {"address": f"{INGRESS_LOOPBACK}:{port}", "asDefault": name == "traefik"}
                        for name, port in zip(INGRESS_ENTRYPOINTS, ports)},
        "api": {"insecure": True, "dashboard": False, "debug": False},
        "providers": {"file": {"directory": f"{INGRESS_CONTAINER_DIRECTORY}/{INGRESS_DYNAMIC}", "watch": True}},
        "global": {"checkNewVersion": False, "sendAnonymousUsage": False},
    }
    return (json.dumps(config, sort_keys=True, indent=2) + "\n").encode("ascii")


def ingress_static_ports(content, upper):
    value = json.loads(content)
    entries = value.get("entryPoints")
    if not isinstance(entries, dict) or set(entries) != set(INGRESS_ENTRYPOINTS):
        raise ValueError("The saved gateway listeners require operator review.")
    ports = []
    for name in INGRESS_ENTRYPOINTS:
        address = entries[name].get("address")
        match = re.fullmatch(r"127\.0\.0\.1:([0-9]{3,4})", address or "")
        if match is None or not INGRESS_PORT_START <= int(match[1]) < upper:
            raise ValueError("The saved gateway loopback ports are no longer protected.")
        ports.append(int(match[1]))
    if len(set(ports)) != len(ports) or content != ingress_static_bytes(ports):
        raise ValueError("The saved gateway configuration requires operator review.")
    return tuple(ports)


def ingress_directory_descriptor(path, stack, *, parent=None, exact_mode=None, create=False):
    try:
        descriptor = os.open(path, INGRESS_DIRECTORY_FLAGS, dir_fd=parent)
    except FileNotFoundError:
        if not create:
            raise
        try:
            os.mkdir(path, mode=0o700, dir_fd=parent)
            os.fsync(parent)
        except FileExistsError:
            pass
        descriptor = os.open(path, INGRESS_DIRECTORY_FLAGS, dir_fd=parent)
    stack.callback(os.close, descriptor)
    details = os.fstat(descriptor)
    mode = stat.S_IMODE(details.st_mode)
    if details.st_uid != 0 or (exact_mode is None and mode & 0o022) or (exact_mode is not None and (mode != exact_mode or details.st_gid != 0)):
        raise ValueError("The gateway directory is outside private root custody.")
    return descriptor


def ingress_verify_config_file(directory, filename, maximum):
    descriptor = os.open(filename, INGRESS_FILE_FLAGS, dir_fd=directory)
    with os.fdopen(descriptor, "rb") as source:
        details = os.fstat(source.fileno())
        if (not stat.S_ISREG(details.st_mode) or details.st_uid != 0 or details.st_gid != 0
                or stat.S_IMODE(details.st_mode) != 0o600 or details.st_nlink != 1 or details.st_size > maximum):
            raise ValueError("An existing gateway file requires operator review.")
        content = source.read(maximum + 1)
    if len(content) > maximum:
        raise ValueError("A gateway file exceeded its limit.")
    return content


@contextmanager
def ingress_gateway_directory(root, *, create=False, locked=False):
    with ExitStack() as stack:
        parent = ingress_directory_descriptor("/", stack)
        for ancestor in INGRESS_STATE_DIRECTORY.parts[1:-1]:
            parent = ingress_directory_descriptor(ancestor, stack, parent=parent)
        state = ingress_directory_descriptor(INGRESS_STATE_DIRECTORY.name, stack, parent=parent, exact_mode=0o700, create=create)
        leaf = ingress_directory_descriptor(ingress_root_key(root), stack, parent=state, exact_mode=0o700, create=create)
        if locked:
            fcntl.flock(leaf, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if any(name not in {INGRESS_STATIC, INGRESS_DYNAMIC} and not re.fullmatch(r"\.orbis-static-[a-f0-9]{24}\.tmp", name)
               for name in os.listdir(leaf)):
            raise ValueError("The existing gateway directory contains unrelated files.")
        dynamic = ingress_directory_descriptor(INGRESS_DYNAMIC, stack, parent=leaf, exact_mode=0o700, create=create)
        for name in os.listdir(dynamic):
            if re.fullmatch(r"\.orbis-tailnet-[a-f0-9]{24}\.tmp", name):
                continue
            if name not in INGRESS_ROUTE_FILES:
                raise ValueError("The gateway routes contain unrelated files.")
            shape = (lambda data: generated_dashboard_shape(data, handoff="dedicated")) if name == DASHBOARD_ROUTE_FILE else generated_tailnet_shape
            if read_tailnet_file(dynamic, name=name, shape=shape)[0] is None:
                raise ValueError("The dedicated gateway route changed during inspection.")
        yield leaf, dynamic


def ingress_save_static(directory, content):
    temporary = ".orbis-static-" + secrets.token_hex(12) + ".tmp"
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                         0o600, dir_fd=directory)
    try:
        with os.fdopen(descriptor, "wb") as output:
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.link(temporary, INGRESS_STATIC, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
    finally:
        os.unlink(temporary, dir_fd=directory)
        os.fsync(directory)


def ingress_saved_ports(directory, upper):
    try:
        return ingress_static_ports(ingress_verify_config_file(directory, INGRESS_STATIC, 4096), upper)
    except FileNotFoundError:
        return None


def ingress_mount_source(root):
    return str(INGRESS_STATE_DIRECTORY / ingress_root_key(root))


def ingress_create_arguments(root, transaction):
    source = ingress_mount_source(root)
    arguments = ["container", "create", "--name", ingress_container_name(root), "--network", "host", "--ipc", "private",
                 "--read-only", "--user", "0:0", "--cap-drop", "ALL", "--cap-add", "NET_BIND_SERVICE",
                 "--security-opt", "no-new-privileges=true", "--restart", "unless-stopped", "--pull", "missing",
                 "--mount", f"type=bind,source={source},target={INGRESS_CONTAINER_DIRECTORY},readonly,bind-recursive=disabled",
                 "--entrypoint", INGRESS_BINARY, "--log-opt", "max-size=1m", "--log-opt", "max-file=2", "--log-driver", "json-file"]
    for key, value in ingress_owner_labels(root, transaction).items():
        arguments += ["--label", f"{key}={value}"]
    return [*arguments, INGRESS_IMAGE, *INGRESS_ARGUMENTS]


def ingress_named_container(root):
    name = ingress_container_name(root)
    names = ingress_docker("container", "ls", "--all", "--quiet", "--no-trunc", "--filter", f"name=^/{name}$").splitlines()
    if not names:
        return None
    if len(names) != 1 or not INGRESS_ID.fullmatch(names[0]):
        raise ValueError("The dedicated gateway container name is ambiguous.")
    data = json.loads(ingress_docker("container", "inspect", names[0], "--format", "{{json .}}"))
    if data.get("Id") != names[0] or data.get("Name") != "/" + name:
        raise ValueError("The dedicated gateway container changed.")
    return data


def ingress_owned_container(root, data, *, transaction=None):
    if not isinstance(data, dict) or not INGRESS_ID.fullmatch(data.get("Id", "")) or data.get("Name") != "/" + ingress_container_name(root):
        return False
    config, host = data["Config"], data["HostConfig"]
    labels = config.get("Labels") or {}
    lease = labels.get(INGRESS_LABEL_PREFIX + "transaction")
    if (not isinstance(lease, str) or not re.fullmatch(r"[a-f0-9]{32}", lease) or (transaction is not None and lease != transaction)
            or {key: value for key, value in labels.items() if key.startswith(INGRESS_LABEL_PREFIX)} != ingress_owner_labels(root, lease)):
        return False
    image = config.get("Image")
    if (type(image) is not str or image not in (INGRESS_IMAGE, *INGRESS_PREDECESSORS)
            or (transaction is not None and image != INGRESS_IMAGE)
            or config.get("User") != "0:0" or config.get("Entrypoint") != [INGRESS_BINARY]
            or config.get("Cmd") != list(INGRESS_ARGUMENTS) or data.get("Path") != INGRESS_BINARY or data.get("Args") != list(INGRESS_ARGUMENTS)
            or config.get("Tty") is not False or config.get("OpenStdin") is not False
            or any(not isinstance(value, str) or not value.startswith("PATH=") for value in (config.get("Env") or []))):
        return False
    if (host.get("NetworkMode") != "host" or host.get("ReadonlyRootfs") is not True or host.get("Privileged") is not False
            or host.get("IpcMode") != "private" or host.get("PidMode") not in ("", "private") or host.get("UTSMode") != ""
            or host.get("CapDrop") != ["ALL"] or host.get("CapAdd") != ["CAP_NET_BIND_SERVICE"] and host.get("CapAdd") != ["NET_BIND_SERVICE"]
            or host.get("SecurityOpt") not in (["no-new-privileges=true"], ["no-new-privileges:true"])
            or host.get("RestartPolicy") != {"Name": "unless-stopped", "MaximumRetryCount": 0}
            or any(host.get(key) for key in ("Binds", "PortBindings", "Devices", "DeviceRequests", "GroupAdd", "Sysctls", "Tmpfs", "VolumesFrom"))
            or host.get("PublishAllPorts") is not False or host.get("LogConfig") != {
                "Type": "json-file", "Config": {"max-size": "1m", "max-file": "2"}}):
        return False
    paths = data.get("Mounts")
    if not isinstance(paths, list) or len(paths) != 1:
        return False
    mount = paths[0]
    explicit = host.get("Mounts")
    if not isinstance(explicit, list) or len(explicit) != 1:
        return False
    binding = explicit[0]
    if (mount.get("Type") != "bind" or mount.get("Source") != ingress_mount_source(root) or mount.get("Destination") != INGRESS_CONTAINER_DIRECTORY
            or mount.get("RW") is not False or mount.get("Propagation") != "rprivate"
            or binding.get("Type") != "bind" or binding.get("Source") != ingress_mount_source(root) or binding.get("Target") != INGRESS_CONTAINER_DIRECTORY
            or binding.get("ReadOnly") is not True or (binding.get("BindOptions") or {}).get("NonRecursive") is not True):
        return False
    actual = data.get("Image")
    known = ingress_docker("image", "inspect", image, "--format", "{{.Id}}").strip()
    return isinstance(actual, str) and re.fullmatch(r"sha256:[a-f0-9]{64}", actual) is not None and actual == known


def ingress_proc_text(path, maximum):
    with path.open(encoding="ascii") as source:
        value = source.read(maximum + 1)
    if len(value) > maximum:
        raise ValueError("The host gateway process inspection exceeded its limit.")
    return value


def ingress_process_sockets(pid):
    if type(pid) is not int or pid <= 1:
        return None
    proc = Path("/proc")
    process = proc / str(pid)
    if (os.readlink(process / "ns/net") != os.readlink(proc / "self/ns/net")
            or os.readlink(process / "ns/user") != os.readlink(proc / "self/ns/user")
            or os.readlink(process / "ns/pid") == os.readlink(proc / "self/ns/pid")
            or os.readlink(process / "exe") != INGRESS_BINARY):
        return None
    fields = dict(line.split(":", 1) for line in ingress_proc_text(process / "status", 32 * 1024).splitlines() if ":" in line)
    if (any(fields.get(key, "").split() != ["0"] * 4 for key in ("Uid", "Gid"))
            or any(int(fields.get(key, "-1").strip(), 16) != INGRESS_CAP_BIND_SERVICE for key in ("CapPrm", "CapEff", "CapBnd"))
            or fields.get("NoNewPrivs", "").strip() != "1" or fields.get("Seccomp", "").strip() != "2"):
        return None
    sockets = set()
    with os.scandir(process / "fd") as descriptors:
        for descriptor in descriptors:
            try:
                name = os.readlink(descriptor.path)
            except FileNotFoundError:
                continue  # A transient accepted connection can close at any time.
            match = re.fullmatch(r"socket:\[([0-9]+)\]", name)
            if match:
                sockets.add(match[1])
    return process, sockets


def ingress_running_listeners(pid, ports):
    process = ingress_process_sockets(pid)
    return bool(process and ingress_exact_listeners(process[0] / "net", process[1], ports))


def ingress_exact_listeners(net, sockets, ports):
    expected = set(ports)
    seen = set()
    for table in ("tcp", "tcp6", "udp", "udp6"):
        try:
            rows = ingress_proc_text(net / table, 8 * 1024 * 1024).splitlines()[1:]
        except FileNotFoundError:
            if table not in {"tcp6", "udp6"}:
                raise
            continue  # An IPv4-only kernel has no IPv6 table.
        for row in rows:
            columns = row.split()
            if len(columns) < 10:
                return False
            if table.startswith("tcp") and columns[3] != "0A":
                continue
            owned = columns[9] in sockets
            address, port_hex = columns[1].split(":")
            port = int(port_hex, 16)
            if owned:
                if table != "tcp" or address != "0100007F" or port not in expected or port in seen:
                    return False
                seen.add(port)
            elif table.startswith("tcp") and port in expected and address in {"0100007F", "00000000", "0" * 32,
                                                                                "0000000000000000FFFF00000100007F"}:
                return False
    return seen == expected


def ingress_api_agrees(ports):
    connection = http.client.HTTPConnection(INGRESS_LOOPBACK, ports[2], timeout=0.7)
    try:
        connection.request("GET", "/api/entrypoints", headers={"Connection": "close"})
        with connection.getresponse() as reply:
            body = reply.read(64 * 1024 + 1)
            if reply.status != 200 or len(body) > 64 * 1024:
                return False
        entries = json.loads(body)
        return (isinstance(entries, list) and len(entries) == len(INGRESS_ENTRYPOINTS)
                and {item.get("name"): item.get("address") for item in entries} ==
                {name: f"{INGRESS_LOOPBACK}:{port}" for name, port in zip(INGRESS_ENTRYPOINTS, ports)})
    finally:
        connection.close()


def ingress_live_record(data, ports):
    state = data.get("State") or {}
    if state.get("Running") is not True or state.get("Restarting") is not False or state.get("Paused") is not False:
        return None
    pid = state.get("Pid")
    if ingress_running_listeners(pid, ports) and ingress_api_agrees(ports):
        return DedicatedGateway(data["Id"], *ports)
    return None


def ingress_inspect(root, context):
    """Read and prove the dedicated live gateway without modifying Docker or files."""
    try:
        root = Path(root)
        if not ingress_local_authority(root, context):
            return None
        upper = ingress_protected_port_end()
        with ingress_gateway_directory(root) as (directory, _dynamic):
            ports = ingress_saved_ports(directory, upper)
            data = ingress_named_container(root) if ports else None
            if data and ingress_owned_container(root, data):
                return ingress_live_record(data, ports)
    except INGRESS_OPERATION_FAILURES:
        pass
    return None


def ingress_connection_inode(net, sockets, source, destination):
    """Match the client side of an established Core connection to a held gateway fd."""
    expected_source = f"{source[0].packed[::-1].hex().upper()}:{source[1]:04X}"
    expected_destination = f"{destination[0].packed[::-1].hex().upper()}:{destination[1]:04X}"
    matches = []
    for row in ingress_proc_text(net / "tcp", 8 * 1024 * 1024).splitlines()[1:]:
        columns = row.split()
        if len(columns) < 10:
            return None
        if columns[1:4] == [expected_source, expected_destination, "01"]:
            matches.append(columns[9])
    return matches[0] if len(matches) == 1 and matches[0] in sockets else None


def ingress_attest_connection(root, context, request):
    try:
        if (type(request) is not dict or set(request) != {"source", "sourcePort", "destination", "destinationPort"}
                or not all(type(request[key]) is str and len(request[key]) <= 15 for key in ("source", "destination"))
                or type(request["sourcePort"]) is not int or not 1 <= request["sourcePort"] <= 65535
                or type(request["destinationPort"]) is not int or request["destinationPort"] != 3000):
            return False
        source = ipaddress.IPv4Address(request["source"]), request["sourcePort"]
        destination = ipaddress.IPv4Address(request["destination"]), request["destinationPort"]
        if not (private_ip(str(source[0])) and private_ip(str(destination[0]))) or source[0] == destination[0]:
            return False
        core, _ = owned_core_container(root, context)
        if core is None or private_controller_address(root, context, core) != str(destination[0]):
            return False
        gateway = ingress_inspect(root, context)
        data = ingress_named_container(root) if gateway else None
        if not data or data.get("Id") != gateway.id or not ingress_owned_container(root, data):
            return False
        pid = data.get("State", {}).get("Pid")
        process = ingress_process_sockets(pid)
        if not process:
            return False
        inode = ingress_connection_inode(process[0] / "net", process[1], source, destination)
        if not inode:
            return False
        current = ingress_named_container(root)
        if not current or current.get("Id") != gateway.id or current.get("State") != data.get("State"):
            return False
        latest = ingress_process_sockets(pid)
        return bool(latest and ingress_connection_inode(latest[0] / "net", latest[1], source, destination) == inode)
    except INGRESS_OPERATION_FAILURES:
        return False


@contextmanager
def ingress_reserved_ports(upper, ports=None):
    """Hold prospective addresses until the verified container is ready to start."""
    if ports is None:
        candidates = list(range(INGRESS_PORT_START, upper))
        secrets.SystemRandom().shuffle(candidates)
    else:
        candidates = ports
    held = []
    selected = []
    try:
        for port in candidates:
            connection = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                # Retain the same protected port across the prior listener's TIME_WAIT.
                connection.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                connection.bind((INGRESS_LOOPBACK, port))
            except OSError as exc:
                connection.close()
                if ports is not None or exc.errno != errno.EADDRINUSE:
                    raise
                continue
            held.append(connection)
            selected.append(port)
            if len(selected) == len(INGRESS_ENTRYPOINTS):
                break
        if len(selected) != len(INGRESS_ENTRYPOINTS):
            raise ValueError("No safe dedicated loopback ports are free.")
        yield tuple(selected)
    finally:
        for connection in held:
            connection.close()


def ingress_await_live(root, identifier, ports):
    deadline = time.monotonic() + 6
    while True:
        data = ingress_named_container(root)
        if not data or data.get("Id") != identifier or not ingress_owned_container(root, data):
            return None
        try:
            record = ingress_live_record(data, ports)
            if record and ingress_protected_port_end() > max(ports):
                return record
        except (OSError, http.client.HTTPException):
            pass
        if time.monotonic() >= deadline:
            return None
        time.sleep(0.2)


def ingress_remove_failed_creation(root, transaction):
    """Remove only the exact container belonging to this uncompleted invocation."""
    try:
        current = ingress_named_container(root)
        if current and ingress_owned_container(root, current, transaction=transaction):
            ingress_docker("container", "rm", "--force", current["Id"], timeout=10)
    except INGRESS_OPERATION_FAILURES:
        pass


def ingress_ensure_locked(root, directory, upper):
    ports = ingress_saved_ports(directory, upper)
    current = ingress_named_container(root)
    if current:
        if not ports or not ingress_owned_container(root, current):
            return None
        state = current.get("State") or {}
        identifier = current["Id"]
        if state.get("Running") is True:
            return ingress_await_live(root, identifier, ports)
        if state.get("Status") not in {"created", "exited"}:
            return None
        with ingress_reserved_ports(upper, ports):
            pass
        ingress_docker("container", "start", identifier, timeout=15)
        return ingress_await_live(root, identifier, ports)

    transaction = secrets.token_hex(16)
    committed = False
    try:
        with ingress_reserved_ports(upper, ports) as selected:
            if ports is None:
                ingress_save_static(directory, ingress_static_bytes(selected))
            identifier = ingress_docker(*ingress_create_arguments(root, transaction), timeout=120).strip()
            created = ingress_named_container(root)
            if (not INGRESS_ID.fullmatch(identifier) or not created or created.get("Id") != identifier
                    or not ingress_owned_container(root, created, transaction=transaction)):
                return None
        if ingress_protected_port_end() <= max(selected):
            return None
        ingress_docker("container", "start", identifier, timeout=15)
        result = ingress_await_live(root, identifier, selected)
        committed = result is not None
        return result
    finally:
        if not committed:
            ingress_remove_failed_creation(root, transaction)


def ingress_ensure(root, context):
    """Ensure a dedicated gateway after explicit host operator consent."""
    try:
        root = Path(root)
        if not ingress_local_authority(root, context):
            return None
        upper = ingress_protected_port_end()
        existing = ingress_named_container(root)
        if existing and not ingress_owned_container(root, existing):
            return None
        with ingress_gateway_directory(root, create=existing is None, locked=True) as (directory, _dynamic):
            return ingress_ensure_locked(root, directory, upper)
    except INGRESS_OPERATION_FAILURES:
        return None


class DedicatedIngress:
    inspect = staticmethod(ingress_inspect)
    ensure = staticmethod(ingress_ensure)
