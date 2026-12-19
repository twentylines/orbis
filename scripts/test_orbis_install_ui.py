import importlib.util
import io
import os
from pathlib import Path
import pty
import re
import select
import subprocess
import sys
import tempfile
import time
import unittest
from unittest import mock


SCRIPT = Path(__file__).with_name("orbis-install-ui.py")
SPEC = importlib.util.spec_from_file_location("installer_ui", SCRIPT)
UI = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(UI)


class TerminalStream(io.StringIO):
    def isatty(self):
        return True


class InstallerPresentationTests(unittest.TestCase):
    def test_human_release_names_do_not_change_channel_or_invent_beta_labels(self):
        for tag, expected in (("v1.2.3", "1.2.3"), ("v0.5.0-beta.1", "0.5.0 beta 1"), ("v1.1.0-beta.2", "1.1.0 beta 2"), ("v1.1.3-beta.2", "1.1.3 beta 2"), ("v1.2.0", "1.2.0"), ("v0.1.0-beta.126", "0.1.0 beta 126"), ("v0.9.14-rc.1", "0.9.14 GC"), ("v1.0.0-rc.2", "1.0.0 GC.2")):
            self.assertEqual(UI.display_release(tag), expected)
            output = io.StringIO()
            UI.Presentation(stream=output).banner(tag)
            self.assertIn(expected, output.getvalue())
            self.assertNotIn("-beta.", output.getvalue())
        self.assertEqual(UI.display_release("bad\x1b[2Jversion"), "version unavailable")

    def test_piped_unattended_and_accessibility_output_stays_plain_and_readable(self):
        cases = [
            (io.StringIO(), {"TERM": "xterm-256color"}, True),
            (TerminalStream(), {"TERM": "dumb"}, True),
            (TerminalStream(), {"TERM": "xterm-256color", "NO_COLOR": ""}, True),
            (TerminalStream(), {"TERM": "xterm-256color", "CI": "true"}, True),
            (TerminalStream(), {"TERM": "xterm-256color"}, False),
        ]
        for output, env, interactive in cases:
            with self.subTest(env=env, interactive=interactive):
                ui = UI.Presentation(stream=output, environ=env, interactive=interactive)
                with ui.step("Checking existing applications"):
                    pass
                self.assertRegex(output.getvalue(), r"^Checking existing applications\.\.\.\n\[ok\] [0-9.]+s\n$")
                self.assertNotIn("\033", output.getvalue())
                self.assertNotIn("\r", output.getvalue())

    def test_narrow_terminal_uses_compact_branding_and_frames_fit_available_columns(self):
        output = TerminalStream()
        ui = UI.Presentation(stream=output, environ={"TERM": "xterm"}, color=False, animation=False)
        for width in (20, 39, 40, 63, 64, 80):
            with self.subTest(width=width), mock.patch.object(ui, "width", return_value=width):
                for tick in range(24):
                    self.assertLessEqual(len(ui.frame("Reviewing app ownership and backup storage", tick)), width - 1)
                output.seek(0); output.truncate()
                ui.banner("v0.1.0-beta.68")
                self.assertIn("0.1.0 beta 68", output.getvalue())
                if width < 32:
                    self.assertTrue(output.getvalue().startswith("Orbis\n"))
                elif width < 40:
                    self.assertTrue(output.getvalue().startswith("Orbis  "))
                else:
                    self.assertNotIn("Server installation", output.getvalue())
                    self.assertRegex(output.getvalue(), r"[+*].*[+*]")
                self.assertTrue(all(len(line) <= width for line in output.getvalue().splitlines()))

    def test_active_completed_and_failed_frames_fit_very_narrow_and_resized_terminals(self):
        ui = UI.Presentation(stream=TerminalStream(), environ={"TERM": "xterm"}, color=False)
        ui.set_remaining_steps(12)
        for width in (80, 18, 14, 12, 8, 39, 64, 120):
            with self.subTest(width=width), mock.patch.object(ui, "width", return_value=width):
                for status in (None, "[ok]", "[stopped]"):
                    value = ui.frame("Downloading", 5, 1234, status, detail="layers 12/4096")
                    self.assertLessEqual(len(value), width - 1)
        with mock.patch.object(ui, "width", return_value=80):
            self.assertIn("layers 3/8", ui.frame("Downloading", 4, detail="layers 3/8"))
            self.assertNotIn("%", ui.frame("Downloading", 4, detail="layers 3/8"))

    def test_banner_and_static_phase_wrap_inside_the_terminal_gutter(self):
        for unicode in (False, True):
            output = TerminalStream()
            ui = UI.Presentation(stream=output, environ={"TERM": "xterm"}, color=False, animation=False)
            ui.unicode = unicode
            with mock.patch.object(ui, "width", return_value=56), mock.patch.object(ui, "height", return_value=24):
                ui.banner("v0.9.14-beta.1")
            title = output.getvalue()
            self.assertIn("Guided installer", title)
            self.assertIn("0.9.14 beta 1", title)
            self.assertEqual(len(title.splitlines()), 5)
            self.assertTrue(all(len(line) <= 55 for line in title.splitlines()))
            self.assertEqual(any(0x2800 < ord(cell) <= 0x28ff for cell in title), unicode)
            output.seek(0)
            output.truncate()
            with mock.patch.object(ui, "width", return_value=20):
                with ui.step("Reviewing app ownership and backup storage"):
                    pass
                ui.skip("Updating Orbis", "The selected release is already installed")
                self.assertEqual(ui.frame("Downloading", 4, 1234, detail="layers 12/60", fraction=0.2), "layers 12/60")
            self.assertNotIn("\033", output.getvalue())
            self.assertTrue(all(len(line) < 20 for line in output.getvalue().splitlines()))

    def test_structured_progress_keeps_original_labels_and_measured_layer_status(self):
        events = []
        output = TerminalStream()
        ui = UI.Presentation(stream=output, environ={"TERM": "xterm"}, interactive=False, emit=events.append)
        ui.set_remaining_steps(1)

        def detail():
            return "layers 1/2"
        detail.fraction = 0.5

        with ui.step("Downloading Orbis", detail=detail):
            time.sleep(0.56)

        self.assertEqual([event["state"] for event in events], ["started", "progress", "complete"])
        self.assertTrue(all(event["label"] == "Downloading Orbis" for event in events))
        self.assertEqual(events[1]["detail"], "layers 1/2")
        self.assertEqual(events[1]["fraction"], 0.5)
        self.assertEqual([event["completed"] for event in events], [0, 0, 1])
        self.assertNotIn("layers", output.getvalue())
        self.assertNotIn("\033", output.getvalue())

    def test_layer_details_follow_incremental_private_log_updates_without_echoing_diagnostics(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "pull.log"
            progress = UI.PullProgress(path)
            self.assertIsNone(progress())
            path.write_bytes(b"abcdef123456: Pulling fs layer\n123456abcdef: Already exists\nabcdef123456: Download comp")
            self.assertEqual(progress(), "layers 1/2")
            self.assertEqual(progress.fraction, 0.5)
            with path.open("ab") as stream:
                stream.write(b"lete\nabcdef123456: Extracting [==>] 5MB/10MB\n")
                stream.write(b"abcdef123456: Pull complete\r\n\x1b[2Jsecret diagnostic\nStatus: Downloaded newer image\n")
            self.assertEqual(progress(), "layers 2/2")
            self.assertEqual(progress.fraction, 1)
            self.assertEqual(progress(), "layers 2/2")
            self.assertNotIn("secret", progress())
            self.assertNotIn("\033", progress())

    def test_newly_discovered_layers_do_not_claim_a_byte_percentage(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "pull.log"
            progress = UI.PullProgress(path)
            self.assertIsNone(progress.fraction)
            path.write_bytes(b"abcdef123456: Already exists\n")
            self.assertEqual(progress(), "layers 1/1")
            with path.open("ab") as stream:
                stream.write(b"123456abcdef: Pulling fs layer\n")
            self.assertEqual(progress(), "layers 1/2")
            self.assertEqual(progress.fraction, 0.5)

    def test_only_measured_work_fills_a_bar_and_unknown_work_has_a_stationary_pulse(self):
        ui = UI.Presentation(stream=TerminalStream(), environ={"TERM": "xterm"}, color=False)
        with mock.patch.object(ui, "width", return_value=120):
            for tick in range(24):
                frame = ui.frame("Downloading", tick)
                self.assertIn("Working", frame)
                self.assertNotIn("[", frame)
                self.assertNotIn("%", frame)
            for fraction, cells in ((0, 0), (0.5, 12), (1, 24)):
                bar = ui.frame("Downloading", 5, detail="layers 1/2", fraction=fraction).split("]")[0][1:]
                self.assertEqual(bar.count("="), cells)
            self.assertEqual(ui.frame("Done", 0, status="[ok]"), "[ok]  0.0s")
            self.assertEqual(ui.frame("Failed", 0, status="[stopped]"), "[stopped]  0.0s")

    def test_noisy_or_unrecognized_pull_output_is_bounded_and_does_not_claim_download_progress(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "pull.log"
            progress = UI.PullProgress(path)
            path.write_bytes(b"x" * 100000)
            self.assertIsNone(progress())
            self.assertLessEqual(len(progress.pending), 4096)
            self.assertEqual(progress.offset, 65536)
            self.assertIsNone(progress())
            with path.open("ab") as stream:
                stream.write(b"\n" + b"".join(f"{index:012x}: Already exists\n".encode() for index in range(4200)))
            for _ in range(5):
                progress()
            self.assertEqual(progress(), "layers 4096/4096")

    def test_redraw_writes_changed_rows_once_and_returns_to_shrunken_last_row(self):
        output = TerminalStream()
        ui = UI.Presentation(stream=output, environ={"TERM": "xterm"}, color=False)
        with mock.patch.object(ui, "width", return_value=80), mock.patch.object(ui, "write", wraps=ui.write) as write:
            self.assertEqual(ui.redraw(0, ["same", "old", "last"]), 3)
            write.reset_mock()
            self.assertEqual(ui.redraw(3, ["same", "new", "last"]), 3)
            write.assert_called_once()
            update = write.call_args.args[0]
            self.assertEqual(update.count("\033[2K"), 1)
            self.assertNotIn("same", update)
            self.assertNotIn("last", update)
            self.assertIn("new", update)
            write.reset_mock()
            self.assertEqual(ui.redraw(3, ["done"]), 1)
            write.assert_called_once()
            self.assertEqual(write.call_args.args[0].count("\033[2K"), 3)
            self.assertTrue(write.call_args.args[0].endswith("\033[2A\r"))

    def test_redraw_repaints_on_width_change_and_extends_below_existing_frame(self):
        ui = UI.Presentation(stream=TerminalStream(), environ={"TERM": "xterm"}, color=False)
        width = [80]
        with mock.patch.object(ui, "width", side_effect=lambda: width[0]), mock.patch.object(ui, "write", wraps=ui.write) as write:
            ui.redraw(0, ["same"])
            width[0] = 40
            write.reset_mock()
            ui.redraw(1, ["same", "added"])
            write.assert_called_once()
            self.assertEqual(write.call_args.args[0].count("\033[2K"), 2)
            self.assertIn("\n\033[2Kadded", write.call_args.args[0])

    def test_failure_and_interrupt_restore_cursor_and_never_report_success(self):
        for error in (ValueError("ownership needs review"), KeyboardInterrupt()):
            output = TerminalStream()
            ui = UI.Presentation(stream=output, environ={"TERM": "xterm"})
            with self.subTest(error=type(error)), self.assertRaises(type(error)):
                with ui.step("Reviewing ownership"):
                    raise error
            value = output.getvalue()
            self.assertIn("\033[?25h", value)
            self.assertIn("[stopped]", value)
            self.assertNotIn("[ok]", value)
            snapshot = output.getvalue()
            time.sleep(0.15)
            self.assertEqual(output.getvalue(), snapshot, "Display thread survived the operation")

    def test_nonzero_executor_result_is_not_shown_as_success(self):
        output = TerminalStream()
        ui = UI.Presentation(stream=output, environ={"TERM": "xterm"})
        with ui.step("Running replacement", completed=lambda: False):
            pass
        self.assertIn("[stopped]", output.getvalue())
        self.assertNotIn("[ok]", output.getvalue())

    def test_real_pty_shows_activity_and_restores_cursor_before_prompt(self):
        import fcntl
        import termios
        master, slave = pty.openpty()
        code = (
            "import importlib.util,time; "
            f"s=importlib.util.spec_from_file_location('ui',{str(SCRIPT.resolve())!r}); "
            "m=importlib.util.module_from_spec(s); s.loader.exec_module(m); "
            "u=m.Presentation(); u.banner('v0.1.0-beta.68'); "
            "exec(\"with u.step('Checking app ownership'):\\n time.sleep(.35)\"); "
            "print('Ready for confirmation',flush=True)"
        )
        process = None
        output = b""
        try:
            env = {key: value for key, value in os.environ.items() if key not in {"NO_COLOR", "CI", "ORBIS_NO_ANIMATION"}}
            env["TERM"] = "xterm-256color"
            def attach():
                os.setsid()
                fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
            process = subprocess.Popen([sys.executable, "-u", "-c", code], stdin=subprocess.DEVNULL, stdout=slave, stderr=slave, env=env, pass_fds=(slave,), preexec_fn=attach)
            os.close(slave); slave = None
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and select.select([master], [], [], 1)[0]:
                try:
                    chunk = os.read(master, 65536)
                except OSError:
                    break
                if not chunk:
                    break
                output += chunk
            process.wait(timeout=5)
            self.assertEqual(process.returncode, 0, output.decode(errors="replace"))
        finally:
            if process is not None and process.poll() is None:
                process.kill(); process.wait(timeout=5)
            os.close(master)
            if slave is not None:
                os.close(slave)
        self.assertGreaterEqual(output.count(b"\x1b[2K"), 3, repr(output))
        self.assertIn(b"[ok]", output)
        self.assertNotIn(b".==>", output)
        self.assertLess(output.rfind(b"\x1b[?25h"), output.find(b"Ready for confirmation"))

    def test_progress_counts_completed_stages_and_does_not_fake_download_percentages(self):
        output = TerminalStream()
        ui = UI.Presentation(stream=output, environ={"TERM": "xterm"}, color=False)
        with ui.step("Detecting installations"):
            pass
        self.assertIn("[ok]", ui.frame("Detected", 0, status="[ok]"))
        ui.set_remaining_steps(3)
        self.assertNotIn("stages", ui.frame("Downloading image", 2))
        self.assertNotIn("%", ui.frame("Downloading image", 20))
        with ui.step("Downloading image", completed=lambda: False):
            pass
        self.assertEqual(ui.completed, 1)
        for label in ("Downloading image", "Starting Orbis", "Enabling system administration"):
            with ui.step(label):
                pass
        self.assertEqual(ui.completed, ui.total)
        self.assertIn("[ok]", output.getvalue())
        self.assertEqual(output.getvalue().count("[2/4] Downloading image"), 2)
        self.assertIn("[4/4] Enabling system administration", output.getvalue())
        self.assertNotIn("Step ", output.getvalue())
        self.assertIn("[ok]", ui.frame("Done", 0, status="[ok]"))

    def test_final_completed_stage_retains_the_fully_formed_scene_only_on_success(self):
        for total, succeeds, expected_scene in ((1, True, True), (2, True, False), (1, False, False), (None, True, False)):
            with self.subTest(total=total, succeeds=succeeds):
                output = TerminalStream()
                ui = UI.Presentation(stream=output, environ={"TERM": "xterm"}, color=False)
                ui.total = total
                frames = []
                with mock.patch.object(ui, "scene", side_effect=lambda tick: [f"formation={ui.installation_progress()}"]), mock.patch.object(
                    ui, "redraw", side_effect=lambda rows, lines: frames.append(lines) or len(lines)
                ):
                    with ui.step("Starting Orbis", completed=lambda: succeeds):
                        pass
                self.assertEqual(frames[-1][1:] == ["formation=1"], expected_scene)
                self.assertIn("[ok]" if succeeds else "[stopped]", frames[-1][0])
                self.assertTrue(output.getvalue().endswith("\033[?25h\n"))

    def test_plain_output_uses_the_same_bracketed_stage_label(self):
        output = io.StringIO()
        ui = UI.Presentation(stream=output)
        ui.set_remaining_steps(2)
        with ui.step("Verifying the release"):
            pass
        with ui.step("Starting Orbis"):
            pass
        self.assertRegex(output.getvalue(), r"^\[1/2\] Verifying the release\.\.\.\n\[ok\] [0-9.]+s\n\[2/2\] Starting Orbis\.\.\.\n\[ok\] [0-9.]+s\n$")



class SpaceflightTests(unittest.TestCase):
    def test_perspective_is_bounded_deterministic_decorative_and_resizes(self):
        for width in (1, 20, 71, 80, 100, 400):
            for tick in (0, 1, 50, 10**6):
                rows = UI.spaceflight(width, tick)
                self.assertEqual(len(rows), 12)
                self.assertTrue(all(len(row) <= min(width, 96) for row in rows))
                self.assertEqual(rows, UI.spaceflight(width, tick))
                self.assertNotIn("%", "".join(rows))
        self.assertNotEqual(UI.spaceflight(80, 1), UI.spaceflight(80, 12))

    def test_field_height_is_adaptive_but_memory_and_rows_are_bounded(self):
        for height in (1, 6, 10, 12, 13, 1000):
            rows = UI.spaceflight(1000, 80, height, unicode=True)
            self.assertEqual(len(rows), max(6, min(13, height)))
            self.assertLessEqual(sum(len(row) for row in rows), 96 * 13)
        ui = UI.Presentation(stream=TerminalStream(), environ={"TERM": "xterm"}, color=False)
        for width, height, expected in ((40, 24, 0), (54, 22, 6), (80, 24, 7), (100, 30, 7), (80, 18, 0), (30, 24, 0)):
            with mock.patch.object(ui, "width", return_value=width), mock.patch.object(ui, "height", return_value=height):
                self.assertEqual(len(ui.scene(0)), expected)

    def test_stars_move_radially_outward_without_a_ship_or_sideways_drift(self):
        center_x, center_y = 39, 5.5
        for index in range(72):
            for tick in range(1, 90):
                before = UI.star_position(index, tick - 1, 79)
                after = UI.star_position(index, tick, 79)
                if after[2] > before[2]:
                    continue  # A star re-enters at the far end of its fixed ray.
                self.assertGreaterEqual(abs(after[0] - center_x), abs(before[0] - center_x))
                self.assertGreaterEqual(abs(after[1] - center_y), abs(before[1] - center_y))
                self.assertAlmostEqual((before[0] - center_x) * (after[1] - center_y),
                                       (after[0] - center_x) * (before[1] - center_y))
        frames = "\n".join("\n".join(UI.spaceflight(79, tick)) for tick in range(96))
        self.assertTrue(set(frames) <= set(" .*\n"))
        self.assertIn("*", frames)
        self.assertIn(".", frames)
        self.assertNotIn("-", frames)
        unicode_frames = "\n".join(UI.spaceflight(79, 50, unicode=True))
        self.assertTrue(set(unicode_frames) <= set(" .·•\n"))
        self.assertIn("•", unicode_frames)

    def test_colored_scene_has_bounded_visible_columns_and_only_restrained_sgr(self):
        ui = UI.Presentation(stream=TerminalStream(), environ={"TERM": "xterm"})
        ui.unicode = True
        for width in (72, 80, 100):
            with mock.patch.object(ui, "width", return_value=width), mock.patch.object(ui, "height", return_value=24):
                for tick in (0, 20, 95):
                    for line in ui.scene(tick):
                        self.assertLessEqual(len(re.sub(r"\x1b\[\d+(?:;\d+)*m", "", line)), width - 1)
                        self.assertLessEqual(set(re.findall(r"\x1b\[([0-9;]+)m", line)), {"0", "1;96", "2;36", "90", "36", "37", "96"})

    def test_large_field_starts_at_the_terminal_gutter_and_colored_output_preserves_cells(self):
        plain = UI.Presentation(stream=TerminalStream(), environ={"TERM": "xterm"}, color=False)
        colored = UI.Presentation(stream=TerminalStream(), environ={"TERM": "xterm"})
        plain.total = colored.total = 4
        plain.completed = colored.completed = 4
        for width in (54, 80, 120, 160):
            with mock.patch.object(plain, "width", return_value=width), mock.patch.object(colored, "width", return_value=width), mock.patch.object(plain, "height", return_value=24), mock.patch.object(colored, "height", return_value=24):
                rows = plain.scene(20)
                clean = [re.sub(r"\x1b\[[0-9;]+m", "", row) for row in colored.scene(20)]
                self.assertEqual(rows, clean)
                field = [line.ljust(min(72, width - 1)) for line in UI.branching_stars(min(72, width - 1), 1, 7)]
                mark_width = 14 + min(72, width - 1) % 2
                inset = (min(72, width - 1) - mark_width) // 2
                self.assertEqual(inset * 2 + mark_width, min(72, width - 1))
                for row, stars in zip(rows, field):
                    self.assertEqual(row[:inset], stars[:inset])
                    self.assertEqual(row[inset + mark_width:], stars[inset + mark_width:].rstrip())
                self.assertGreater(sum(row[inset:inset + mark_width].count("*") for row in rows), 12)
                self.assertTrue(all(len(row) <= width - 1 for row in rows))

    def test_reduced_effects_and_short_terminals_never_draw_the_scene(self):
        for env in ({"TERM": "xterm", "ORBIS_NO_ANIMATION": "1"}, {"TERM": "xterm", "NO_COLOR": ""}):
            output = TerminalStream(); ui = UI.Presentation(stream=output, environ=env)
            with ui.step("Verifying release"):
                pass
            self.assertRegex(output.getvalue(), r"^Verifying release\.\.\.\n\[ok\] [0-9.]+s\n$")
        ui = UI.Presentation(stream=TerminalStream(), environ={"TERM": "xterm"})
        with mock.patch.object(ui, "width", return_value=100), mock.patch.object(ui, "height", return_value=12):
            self.assertEqual(ui.scene(1), [])

    def test_large_terminal_scene_stays_bounded_and_compacts_on_resize(self):
        output = TerminalStream(); ui = UI.Presentation(stream=output, environ={"TERM": "xterm"}, color=False)
        width = [80]
        original = ui.redraw; counts = []
        def draw(previous, lines):
            counts.append(len(lines)); return original(previous, lines)
        with mock.patch.object(ui, "width", side_effect=lambda: width[0]), mock.patch.object(ui, "height", return_value=24), mock.patch.object(ui, "redraw", side_effect=draw):
            with ui.step("Checking the real operation"):
                time.sleep(0.13); width[0] = 30; time.sleep(0.13)
        self.assertIn(8, counts); self.assertEqual(counts[-1], 1)
        self.assertLessEqual(max(counts), 8)
        self.assertIn("[ok]", output.getvalue())
        self.assertTrue(output.getvalue().endswith("\033[?25h\n"))

    def test_sigterm_restores_cursor_and_handler_before_process_exit(self):
        import signal
        output = TerminalStream(); ui = UI.Presentation(stream=output, environ={"TERM": "xterm"}, color=False)
        previous = signal.getsignal(signal.SIGTERM)
        with self.assertRaises(SystemExit) as raised:
            with ui.step("Waiting for real work"):
                signal.raise_signal(signal.SIGTERM)
        self.assertEqual(raised.exception.code, 143)
        self.assertIs(signal.getsignal(signal.SIGTERM), previous)
        self.assertIn("[stopped]", output.getvalue()); self.assertNotIn("[ok]", output.getvalue())
        self.assertTrue(output.getvalue().endswith("\033[?25h\n"))





class OrbisLogoTests(unittest.TestCase):
    def test_three_arm_logo_forms_once_and_rests_instead_of_spinning_the_finished_mark(self):
        for unicode in (False, True):
            frames = [UI.logo_frame(26, 13, tick, unicode) for tick in (0, 4, 8, 12, 40)]
            self.assertNotEqual(frames[0], frames[1])
            self.assertNotEqual(frames[1], frames[2])
            self.assertNotEqual(frames[2], frames[3])
            self.assertEqual(frames[3], frames[4])
            self.assertGreater(sum(len(line.strip()) for line in frames[3]), sum(len(line.strip()) for line in frames[0]))
            self.assertTrue(all(len(line) == 26 for frame in frames for line in frame))

    def test_logo_cells_are_bounded_for_resize_and_ascii_fallback(self):
        for width, height in ((1, 1), (12, 6), (26, 13), (48, 16), (500, 500)):
            for unicode in (False, True):
                for tick in (0, 1, 6, 12, 1000000):
                    rows = UI.logo_frame(width, height, tick, unicode)
                    self.assertEqual(len(rows), min(height, 16))
                    self.assertTrue(all(len(line) == min(width, 48) for line in rows))
                    self.assertNotIn("\x1b", "".join(rows))
                    if not unicode:
                        self.assertTrue(set("".join(rows)) <= {" ", ".", "+", "*"})

    def test_logo_completes_while_stars_wait_for_work_then_branch_without_replay(self):
        ui = UI.Presentation(stream=TerminalStream(), environ={"TERM": "xterm"}, color=False)
        ui.unicode = True
        clock = [10.0]
        def mark(rows):
            return [line.ljust(72)[29:43] for line in rows]
        def field(rows):
            return [line.ljust(72)[:29] + line.ljust(72)[43:] for line in rows]
        with mock.patch.object(UI.time, "monotonic", side_effect=lambda: clock[0]), mock.patch.object(ui, "width", return_value=80), mock.patch.object(ui, "height", return_value=25):
            initial = ui.scene(0)
            ui.set_remaining_steps(4)
            clock[0] += 2
            formed = ui.scene(0)
            self.assertNotEqual(mark(initial), mark(formed))
            self.assertEqual(mark(formed), UI.logo_frame(14, 7, unicode=True))
            self.assertEqual(field(initial), field(formed))
            ui.completed = 1
            ui.scene(0)
            clock[0] += 0.35
            moving = ui.scene(0)
            clock[0] += 0.35
            first = ui.scene(0)
            self.assertNotEqual(field(formed), field(first))
            self.assertEqual(mark(moving), mark(formed))
            clock[0] += 60
            self.assertEqual(first, ui.scene(0))
            ui.completed = 2
            ui.scene(0)
            clock[0] += 1
            second = ui.scene(0)
            self.assertNotEqual(field(first), field(second))
            self.assertEqual(mark(first), mark(second))
            ui.completed = ui.total
            final = ui.scene(0)
            self.assertNotEqual(field(second), field(final))
            clock[0] += 60
            self.assertEqual(final, ui.scene(0))

    def test_branch_field_is_bounded_and_progress_reveals_fixed_paths(self):
        for unicode in (False, True):
            for width in (1, 40, 80, 200):
                previous = set()
                for progress in (0, 0.25, 0.5, 0.75, 1):
                    rows = UI.branching_stars(width, progress, unicode=unicode)
                    points = {(x, y) for y, row in enumerate(rows) for x, value in enumerate(row) if value != " "}
                    self.assertTrue(previous <= points)
                    self.assertTrue(all(len(row) <= min(96, width) for row in rows))
                    self.assertEqual(len(rows), 12)
                    self.assertNotIn("\x1b", "".join(rows))
                    previous = points

    def test_unknown_or_invalid_stage_progress_cannot_advance_star_branches(self):
        ui = UI.Presentation(stream=TerminalStream(), environ={"TERM": "xterm"}, color=False)
        self.assertEqual(ui.installation_progress(1), 0)
        ui.set_remaining_steps(4)
        ui.completed = 1
        for fraction in (None, float('nan'), float('inf'), -1, 'complete', True):
            self.assertEqual(ui.installation_progress(fraction), 0.25)
        self.assertEqual(ui.installation_progress(0.5), 0.375)
        self.assertEqual(ui.installation_progress(2), 0.5)
        ui.completed = 2
        self.assertEqual(ui.installation_progress(0), 0.5)


if __name__ == "__main__":
    unittest.main()
