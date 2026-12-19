#!/usr/bin/env python3
"""Terminal presentation for the guided installer; never writes protocol output."""

import contextlib
import json
import os
import math
import re
import signal
import shutil
import sys
import subprocess
import threading
import time
import textwrap
import uuid


def retry_download(action, ask=None):
    while True:
        try:
            return action()
        except (OSError, RuntimeError, subprocess.TimeoutExpired) as error:
            if ask is None:
                raise
            print(f"Download did not finish: {error}", file=sys.stderr)
            while True:
                answer = ask("Retry this download? [y/N]: ").strip().lower()
                if answer in {"y", "yes"}:
                    break
                if answer in {"", "n", "no"}:
                    raise ValueError("Installation cancelled; private download logs were preserved") from error
                print("Enter y to retry or n to cancel.", file=sys.stderr)


def pull_image(image, context, *, directory, log_prefix, label, failure, display, ask):
    def download():
        pull_log = directory / f"{log_prefix}-{uuid.uuid4()}.log"
        if display is None:
            print(f"{label}…", flush=True)
        step = display.step(label, detail=PullProgress(pull_log)) if display else contextlib.nullcontext()
        with step:
            with pull_log.open("xb") as log:
                result = subprocess.run(
                    ["docker", "--context", context, "pull", image],
                    stdout=log, stderr=subprocess.STDOUT, check=False, timeout=900,
                )
            if result.returncode:
                raise RuntimeError(failure)
        try:
            pull_log.unlink(missing_ok=True)
        except OSError:
            print(f"Could not remove the completed download log at {pull_log}", file=sys.stderr)

    retry_download(download, ask)


def display_release(tag):
    match = re.fullmatch(r"v?(\d+\.\d+\.\d+)(?:-(beta|rc)\.(\d+))?", tag) if isinstance(tag, str) else None
    if match is None:
        return "version unavailable"
    base, stage, iteration = match.groups()
    if stage is None:
        return base
    if stage == "rc":
        return f"{base} GC" if iteration == "1" else f"{base} GC.{iteration}"
    return f"{base} {stage} {iteration}"


def star_position(index, tick, width, height=12):
    # A terminal cell is roughly twice as tall as it is wide.
    angle = index * math.pi * (3 - math.sqrt(5))
    phase = (tick + index * 29) % 96
    depth = 1 - phase / 104
    radius = 0.14 + (index % 7) * 0.023
    scale = height * 1.4
    return ((width - 1) / 2 + math.cos(angle) * radius / depth * scale,
            (height - 1) / 2 + math.sin(angle) * radius / depth * scale / 2,
            depth)


def spaceflight(width, tick, height=12, unicode=False):
    """A bounded forward starfield, unrelated to operation completion."""
    width = max(1, min(96, width))
    height = max(6, min(13, height))
    cells = [[" " for _ in range(width)] for _ in range(height)]
    for index in range(72):
        x, y, depth = star_position(index, tick, width, height)
        if depth < 0.4:
            for age in (3, 6, 9):
                old_x, old_y, old_depth = star_position(index, tick - age, width, height)
                column, row = round(old_x), round(old_y)
                if old_depth >= depth and 0 <= column < width and 0 <= row < height and cells[row][column] == " ":
                    cells[row][column] = "·" if unicode else "."
        column, row = round(x), round(y)
        if 0 <= column < width and 0 <= row < height:
            cells[row][column] = ("." if depth > 0.65 else "·" if depth > 0.3 else "•") if unicode else ("." if depth > 0.3 else "*")
    return ["".join(row).rstrip() for row in cells]


def branching_stars(width, progress, height=12, unicode=False):
    """Grow fixed, forked star trails outwards; no elapsed-time replay."""
    width, height = max(1, min(96, width)), max(6, min(13, height))
    progress = min(1, max(0, progress))
    cells = [[" " for _ in range(width)] for _ in range(height)]
    centre_x, centre_y = (width - 1) / 2, (height - 1) / 2
    for arm in range(10):
        angle = arm * math.tau / 10 + 0.16
        for fork in (-1, 1):
            for step in range(1, 33):
                distance = step / 32
                if progress == 0 or distance > 0.34 + 0.66 * progress:
                    break
                bend = fork * max(0, distance - 0.3) * 0.55
                direction = angle + bend
                x = round(centre_x + math.cos(direction) * distance * centre_x)
                y = round(centre_y + math.sin(direction) * distance * centre_y)
                if 0 <= x < width and 0 <= y < height:
                    # Nodes and fine trails stay in place as the front advances.
                    cells[y][x] = ("•" if unicode else "*") if step % 8 == 0 else ("·" if unicode else ".")
    return ["".join(row).rstrip() for row in cells]


class PullProgress:
    """Read bounded Docker layer updates from the existing private pull log."""

    def __init__(self, path):
        self.path = path
        self.offset = 0
        self.pending = b""
        self.layers = {}
        self.fraction = None

    def __call__(self):
        try:
            with self.path.open("rb") as stream:
                stream.seek(self.offset)
                data = stream.read(65536)
                self.offset = stream.tell()
        except OSError:
            return None
        lines = (self.pending + data).split(b"\n")
        self.pending = lines.pop()[-4096:]
        for line in lines:
            match = re.fullmatch(rb"([0-9a-f]{6,64}): (Pulling fs layer|Waiting|Downloading|Verifying Checksum|Download complete|Extracting|Pull complete|Already exists)(?:\s+.*)?", line.rstrip(b"\r"))
            if match and (match[1] in self.layers or len(self.layers) < 4096):
                self.layers[match[1]] = match[2]
        if not self.layers:
            return None
        ready = sum(status in {b"Pull complete", b"Already exists"} for status in self.layers.values())
        self.fraction = ready / len(self.layers)
        return f"layers {ready}/{len(self.layers)}"


# The same three-arm geometry used by the application logo.
_LOGO_ARM = 'M32.19 27C31.93 26.82 31.25 26.2 30.65 25.92C30.06 25.65 29.34 25.44 28.61 25.37C27.87 25.31 27.03 25.34 26.23 25.54C25.42 25.73 24.55 26.05 23.76 26.53C22.97 27.01 22.17 27.64 21.49 28.39C20.81 29.15 20.17 30.07 19.7 31.07C19.23 32.08 18.85 33.24 18.66 34.43C18.48 35.63 18.44 36.95 18.6 38.24C18.77 39.54 19.12 40.91 19.68 42.2C20.23 43.49 20.99 44.81 21.94 45.98C22.89 47.15 24.05 48.28 25.36 49.21C26.67 50.14 28.19 50.96 29.79 51.54C31.39 52.12 33.18 52.54 34.98 52.68C36.78 52.81 38.71 52.74 40.58 52.38C42.45 52.02 44.4 51.4 46.2 50.52C48 49.63 49.8 48.47 51.38 47.08C52.96 45.69 54.47 44.01 55.69 42.17C56.91 40.33 58.2 37.06 58.7 36.03'


def _logo_points():
    coordinates = list(map(float, re.findall(r"-?\d+(?:\.\d+)?", _LOGO_ARM)))
    start_x, start_y = coordinates[:2]
    samples = [(start_x, start_y, 0.0)]
    distance = 0.0
    for offset in range(2, len(coordinates), 6):
        x1, y1, x2, y2, end_x, end_y = coordinates[offset:offset + 6]
        for step in range(1, 17):
            t, u = step / 16, 1 - step / 16
            x = u ** 3 * start_x + 3 * u ** 2 * t * x1 + 3 * u * t ** 2 * x2 + t ** 3 * end_x
            y = u ** 3 * start_y + 3 * u ** 2 * t * y1 + 3 * u * t ** 2 * y2 + t ** 3 * end_y
            distance += math.hypot(x - samples[-1][0], y - samples[-1][1])
            samples.append((x, y, distance))
        start_x, start_y = end_x, end_y
    points = []
    for arm in range(3):
        angle = arm * math.tau / 3
        for step in range(42):
            target = (step / 41) * distance
            index = next(index for index in range(1, len(samples)) if samples[index][2] >= target)
            before, after = samples[index - 1], samples[index]
            amount = (target - before[2]) / (after[2] - before[2])
            x, y = before[0] + (after[0] - before[0]) * amount, before[1] + (after[1] - before[1]) * amount
            tangent = math.atan2(after[1] - before[1], after[0] - before[0])
            for side in (-1, 1):
                local_x, local_y = x - math.sin(tangent) * side * 0.65 - 32, y + math.cos(tangent) * side * 0.65 - 32
                points.append((32 + local_x * math.cos(angle) - local_y * math.sin(angle),
                               32 + local_x * math.sin(angle) + local_y * math.cos(angle), 0.42))
    return (*points, (32, 32, 3.2), (20, 11, 0.7), (52, 24, 0.9), (39, 55, 0.6))


_LOGO_POINTS = _logo_points()


def _orbital_points():
    for step in range(128):
        angle = math.tau * step / 128
        if 16 <= step <= 26 or 78 <= step <= 87:
            continue
        x, y = 30 * math.cos(angle), 26 * math.sin(angle)
        yield (32 + x, 32 + y, 1.0, 2 if step < 64 else 1)
    for x, y, radius in _LOGO_POINTS:
        yield (32 + (x - 32) * 0.71, 32 + (y - 32) * 0.71, radius + 0.5, 3)
    for step in (21, 83):
        angle = math.tau * step / 128
        yield (32 + 30 * math.cos(angle), 32 + 26 * math.sin(angle), 2.4, 3)


_ORBITAL_POINTS = tuple(_orbital_points())
_BRAILLE = ((1, 8), (2, 16), (4, 32), (64, 128))


def logo_frame(width, height, tick=12, unicode=False):
    """Form the complete mark once, independently of installation progress."""
    width, height = max(1, min(48, width)), max(1, min(16, height))
    columns, rows = (width * 2, height * 4) if unicode else (width, height)
    scale_x, scale_y = (columns - 1) / 64, (rows - 1) / 64
    if not unicode:
        scale_x = min(scale_x, scale_y * 2)
        scale_y = scale_x / 2
    else:
        scale_x = scale_y = min(scale_x, scale_y)
    amount = 1 - (1 - min(1, max(0, tick) / 12)) ** 3
    twist = (1 - amount) * 1.4
    dots = [[0] * columns for _ in range(rows)]
    points = ((x, y, radius, 3) for x, y, radius in _LOGO_POINTS) if unicode else _ORBITAL_POINTS
    for x, y, radius, strength in points:
        local_x, local_y = (x - 32) * amount, (y - 32) * amount
        centre_x = (columns - 1) / 2 + (local_x * math.cos(twist) - local_y * math.sin(twist)) * scale_x
        centre_y = (rows - 1) / 2 + (local_x * math.sin(twist) + local_y * math.cos(twist)) * scale_y
        thickness = 1.5 if not unicode else 1
        reach_x, reach_y = max(0.5, radius * scale_x * thickness), max(0.5, radius * scale_y * thickness)
        rounded_y = min(rows - 1, max(0, round(centre_y)))
        rounded_x = min(columns - 1, max(0, round(centre_x)))
        dots[rounded_y][rounded_x] = max(dots[rounded_y][rounded_x], strength)
        for row in range(max(0, math.ceil(centre_y - reach_y)), min(rows, math.floor(centre_y + reach_y) + 1)):
            for column in range(max(0, math.ceil(centre_x - reach_x)), min(columns, math.floor(centre_x + reach_x) + 1)):
                distance = ((column - centre_x) / reach_x) ** 2 + ((row - centre_y) / reach_y) ** 2
                if distance <= 1:
                    dots[row][column] = max(dots[row][column], 1 if distance > 0.5 else 2)
    if not unicode:
        return ["".join(" .+*"[dot] for dot in row) for row in dots]
    result = []
    for row in range(height):
        line = []
        for column in range(width):
            mask = sum(_BRAILLE[y][x] for y in range(4) for x in range(2) if dots[row * 4 + y][column * 2 + x])
            line.append(chr(0x2800 + mask) if mask else " ")
        result.append("".join(line))
    return result


ORBIS_MARK = tuple(logo_frame(12, 6))


class Presentation:
    def __init__(self, *, stream=None, environ=None, interactive=True, color=True, animation=True, emit=None):
        self.stream = stream if stream is not None else sys.stderr
        env = os.environ if environ is None else environ
        tty = interactive and self.stream.isatty() and env.get("TERM", "dumb") not in {"", "dumb", "unknown"} and not env.get("CI")
        self.color = bool(tty and color and "NO_COLOR" not in env)
        self.animation = bool(tty and animation and "NO_COLOR" not in env and not env.get("ORBIS_NO_ANIMATION"))
        self.tty = bool(tty)
        self.emit = emit
        self.completed = 0
        self.total = None
        self._frame_lines = []
        self._frame_width = None
        self._scene_started = None
        self._scene_logo = None
        self._branch = (0.0, 0.0, 0.0)
        self.unicode = "utf" in (getattr(self.stream, "encoding", None) or env.get("LC_ALL") or env.get("LANG", "")).lower()

    def paint(self, value, code):
        return f"\033[{code}m{value}\033[0m" if self.color else value

    def write(self, value):
        self.stream.write(value)
        self.stream.flush()

    def width(self):
        try:
            columns = os.get_terminal_size(self.stream.fileno()).columns
            if columns > 0:
                return columns
        except (AttributeError, OSError, ValueError):
            pass
        return shutil.get_terminal_size((80, 24)).columns or 80

    def height(self):
        try:
            return os.get_terminal_size(self.stream.fileno()).lines
        except (AttributeError, OSError, ValueError):
            return shutil.get_terminal_size((80, 24)).lines

    def redraw(self, previous, lines):
        width = self.width()
        if not previous:
            self._frame_lines = list(lines)
            self._frame_width = width
            self.write("\n".join(lines))
            return len(lines)

        old = self._frame_lines if len(self._frame_lines) == previous else []
        repaint = self._frame_width != width
        output = ["\r", f"\033[{previous - 1}A" if previous > 1 else ""]
        count = max(previous, len(lines))
        for index in range(count):
            if index:
                output.append("\n" if index >= previous else "\033[1B\r")
            value = lines[index] if index < len(lines) else ""
            if repaint or index >= len(old) or value != old[index] or index >= len(lines):
                output.extend(("\033[2K", value))
        if count > len(lines):
            output.extend((f"\033[{count - len(lines)}A", "\r"))
        self._frame_lines = list(lines)
        self._frame_width = width
        self.write("".join(output))
        return len(lines)

    def paint_mark(self, mark, row, tick):
        def shade(match):
            column = match.start()
            glint = (tick * 2 - column - row * 3) % max(32, len(mark) * 2)
            if glint < 5:
                color = "1;96"
            elif match[0] in {".", "+"}:
                color = "2;36"
            else:
                color = "36" if (column + row * 2) * 2 < len(mark) else "96"
            return self.paint(match[0], color)
        return re.sub(r"[^ ]", shade, mark)

    def banner(self, release):
        release = display_release(release)
        title = self.paint("Orbis", "1;36")
        if not self.tty:
            self.write(f"{title}  {release}\n")
            return
        width = max(1, self.width() - 1)
        if width < 39 or self.height() < 18:
            heading = f"Orbis  {release}" if width >= 31 else f"Orbis\n{release}"
            self.write("\n".join(textwrap.fill(line, width=width, break_on_hyphens=False) for line in heading.splitlines()) + "\n")
            return

        mark_width, mark_height = (12, 5) if width >= 57 else (10, 4)
        mark = logo_frame(mark_width, mark_height, unicode=self.unicode)
        label_width = width - mark_width - 3
        labels = [title, self.paint("Guided installer", "1"), *textwrap.wrap(release, width=label_width, break_on_hyphens=False)]
        top = max(0, (mark_height - len(labels)) // 2)
        for index, line in enumerate(mark):
            position = index - top
            suffix = f"   {labels[position]}" if 0 <= position < len(labels) else ""
            self.write((self.paint_mark(line, index, 16) + suffix).rstrip() + "\n")
        for item in labels[mark_height - top:]:
            self.write(" " * (mark_width + 3) + item + "\n")
        rule = "─" if self.unicode else "-"
        self.write(self.paint(rule * min(width, 72), "36") + "\n")

    def installation_progress(self, fraction=None):
        if self.total is None:
            return 0.0
        partial = min(1, max(0, fraction)) if type(fraction) in (int, float) and math.isfinite(fraction) else 0
        return min(1, max(0, (self.completed + partial) / self.total))

    def scene(self, tick, *, fraction=None):
        width, height = self.width(), self.height()
        if width < 54 or height < 22:
            return []
        field_width = min(72, width - 1)
        now = time.monotonic()
        if self._scene_started is None:
            self._scene_started = now
        tick = max(tick, int((now - self._scene_started) * 10))
        field_height = min(7, height - 16)
        start, target, changed = self._branch
        blend = min(1, max(0, (now - changed) / 0.7))
        position = start + (target - start) * (1 - (1 - blend) ** 3)
        requested = self.installation_progress(fraction)
        if requested != target:
            self._branch = (position, requested, now)
        if requested == 1:
            position = 1
        lines = [line.ljust(field_width) for line in branching_stars(field_width, position, field_height, self.unicode)]
        mark_width = min(field_width, field_height * 2 + field_width % 2)
        formation = min(12, tick)
        key = (mark_width, field_height, formation, self.unicode)
        if self._scene_logo is None or self._scene_logo[0] != key:
            self._scene_logo = (key, logo_frame(mark_width, field_height, formation, self.unicode))
        mark = self._scene_logo[1]
        inset = (field_width - mark_width) // 2
        def color_run(match):
            # A wave of starlight across the stationary spiral arms.
            value = match.group(0)
            if self.color and (match.start() - tick) % 23 < 3:
                return self.paint(value, "1;36")
            return self.paint(value, "37" if value[0] in {"*", "•"} else "36" if value[0] == "·" else "90")
        def stars(line):
            return re.sub(r"([.*·•])\1*", color_run, line)
        return [stars(line[:inset]) + self.paint_mark(mark[index], index, tick) + stars(line[inset + mark_width:]).rstrip()
                for index, line in enumerate(lines)]

    def set_remaining_steps(self, count):
        if type(count) is not int or not 1 <= count <= 128:
            raise ValueError("Installation stage count is invalid")
        self.total = self.completed + count

    def frame(self, label, tick, elapsed=0, status=None, detail=None, fraction=None):
        width = max(1, self.width() - 1)
        if status:
            return (self.paint(status, "36" if status == "[ok]" else "33") + f"  {elapsed:.1f}s") if width >= len(status) + len(f"  {elapsed:.1f}s") else status[:width]
        caption = f"{elapsed:.1f}s"
        if detail:
            with_detail = f"{detail}  /  {caption}"
            if len(with_detail) <= width:
                caption = with_detail
            elif len(detail) <= width:
                return detail
        if type(fraction) in (int, float) and math.isfinite(fraction) and width >= len(caption) + 12:
            cells = min(24, width - len(caption) - 4)
            done = int(cells * max(0, min(1, fraction)))
            fill, empty = ("━", "─") if self.unicode else ("=", "-")
            return "[" + self.paint(fill * done, "36") + self.paint(empty * (cells - done), "90") + "]  " + caption
        pulse = "⠁⠈⠐⠠⢀⡀⠄⠂" if self.unicode else ".oOo"
        value = f"{pulse[tick % len(pulse)]}  Working  /  {caption}"
        return self.paint(value[:1], "36") + value[1:] if len(value) <= width else caption[:width]

    def phase_line(self, heading):
        if not self.tty:
            return heading
        width = max(1, self.width() - 1)
        return textwrap.fill(heading, width=width, subsequent_indent="  " if width >= 8 else "",
                             break_long_words=True, break_on_hyphens=False)

    def event(self, state, label, **data):
        if self.emit is not None:
            self.emit({
                "event": "phase",
                "phase": re.sub("[^a-z0-9]+", "-", label.lower()).strip("-"),
                "label": label,
                "state": state,
                "timestamp": time.time(),
                "completed": self.completed,
                "total": self.total,
                **data,
            })

    def result(self, result, *, dashboard=None):
        if self.emit is not None:
            self.emit({"event": "result", "dashboard": dashboard, **result})
        elif self.tty and isinstance(result, dict):
            self.write("\n" + self.paint("  Orbis  /  Installation finished", "1;36") + "\n")
            for key, value in result.items():
                if isinstance(value, dict) and value.get("phase"):
                    label = {"recovery": "Browser recovery", "recoveryWorker": "Local recovery service",
                             "tailscaleRecoveryHttps": "Tailscale recovery", "tailscaleRecoveryWorker": "Tailscale service"}
                    title = label.get(key, re.sub(r"([a-z])([A-Z])", r"\1 \2", key).capitalize())
                    phase = str(value["phase"]).replace("-", " ").replace("https", "HTTPS")
                    self.write(self.phase_line(f"  {title}  ·  {phase}") + "\n")
        else:
            self.write(json.dumps(result, indent=2) + "\n")

    def skip(self, label, reason):
        self.event("skipped", label, reason=reason)
        self.write(self.phase_line(f"[skip] {label}. {reason}") + "\n")

    @contextlib.contextmanager
    def step(self, label, *, completed=None, detail=None, animate=True):
        heading = f"[{self.completed + 1}/{self.total}] {label}" if self.total else label
        animated = self.animation and animate
        stopped = threading.Event()
        started = time.monotonic()
        rows = 0
        previous_handlers = {}

        def terminate(signum, _frame):
            raise SystemExit(128 + signum)

        def draw():
            nonlocal rows
            tick = 1
            previous_detail = None
            while not stopped.wait(0.1 if animated else 0.5):
                summary = detail() if detail else None
                fraction = getattr(detail, "fraction", None)
                if summary is not None and (summary, fraction) != previous_detail:
                    self.event("progress", label, detail=summary, fraction=fraction)
                    if not animated and self.emit is None:
                        self.write(self.phase_line(f"  {summary}") + "\n")
                    previous_detail = (summary, fraction)
                if animated:
                    scene = self.scene(tick, fraction=fraction)
                    status_line = self.frame(label, tick, time.monotonic() - started, detail=summary, fraction=fraction)
                    rows = self.redraw(rows, [status_line, *scene])
                tick += 1

        worker = threading.Thread(target=draw, name="orbis-installer-display", daemon=True)
        success = False
        self.event("started", label)
        try:
            if animated:
                if threading.current_thread() is threading.main_thread():
                    for signum in (signal.SIGTERM, signal.SIGHUP):
                        previous_handlers[signum] = signal.signal(signum, terminate)
                self.write(self.phase_line(heading) + "\n")
                self.write("\033[?25l")
                scene = self.scene(0)
                rows = self.redraw(0, [self.frame(label, 0), *scene])
            else:
                self.write(self.phase_line(f"{heading}...") + "\n")
            if animated or detail:
                worker.start()
            yield
            success = completed is None or completed()
        finally:
            stopped.set()
            if worker.ident is not None:
                worker.join()
            for signum, previous in previous_handlers.items():
                signal.signal(signum, previous)
            if success:
                self.completed += 1
            elapsed = time.monotonic() - started
            status = "[ok]" if success else "[stopped]"
            self.event("complete" if success else "stopped", label, duration=elapsed)
            if animated:
                final_scene = self.scene(0) if success and self.total and self.completed >= self.total else []
                try:
                    self.redraw(rows, [self.frame(label, 0, elapsed, status), *final_scene])
                finally:
                    self.write("\033[?25h\n")
            else:
                self.write(self.phase_line(f"{status} {elapsed:.1f}s") + "\n")


def demo(scenario, *, color=True, animation=True):
    """Exercise the renderer with labelled fixtures. It has no host effects."""
    display = Presentation(color=color, animation=animation)
    phases = {
        "install": ("Inspecting the Docker host", "Downloading PostgreSQL and Orbis", "Verifying dashboard health"),
        "recovery": ("Finding the retained installation", "Verifying the original executor", "Recovering controller startup"),
        "failure": ("Inspecting the Docker host", "Checking dashboard ports"),
    }[scenario]
    display.write(display.phase_line("Orbis installer demo · simulated output") + "\n")
    display.banner("v0.9.0")
    display.set_remaining_steps(len(phases))
    for index, phase in enumerate(phases):
        last = index == len(phases) - 1
        started = time.monotonic()

        def sample_layers():
            ready = min(8, int((time.monotonic() - started) * 8))
            sample_layers.fraction = ready / 8
            return f"layers {ready}/8"

        detail = sample_layers if scenario == "install" and index == 1 else None
        with display.step(phase, completed=lambda: scenario != "failure" or not last, detail=detail):
            if display.animation:
                # The demonstration gives the animation time on screen; live steps only wait for real work.
                time.sleep(1.3)
    result = (
        "Installation stopped. The demonstration dashboard port is occupied."
        if scenario == "failure" else "Dashboard verified · http://orbis.example:8080"
    )
    display.write(display.phase_line(result) + "\n")
    return 0
