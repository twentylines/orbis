import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location("build_number", Path(__file__).with_name("orbis-build-number.py"))
build = importlib.util.module_from_spec(spec)
spec.loader.exec_module(build)


class BuildNumberTests(unittest.TestCase):
    def test_singapore_midnight_mixed_builds_and_retries(self):
        rows = [
            {"id": i, "created_at": when, "path": f".github/workflows/{workflow}.yml"}
            for i, (when, workflow) in enumerate([
                ("2026-12-11T16:00:00Z", "candidate"), ("2026-12-12T04:00:00Z", "ci"),
                ("2026-12-12T08:00:00Z", "release"), ("2026-12-12T15:59:59Z", "candidate"),
                ("2026-12-31T16:00:00Z", "release"),
            ])
        ]
        for i, expected in [(0, "261212"), (2, "261212b"), (3, "261212c"), (4, "270101")]:
            self.assertEqual(build.build_number(rows[i]["created_at"], i, rows[::-1] + rows), expected)
        with self.assertRaises(ValueError):
            build.build_number(rows[2]["created_at"], 2, rows[:2])

    def test_extended_suffix(self):
        when = "2026-12-12T01:00:00Z"
        rows = [{"id": i, "created_at": when, "path": ".github/workflows/release.yml"} for i in range(28)]
        self.assertEqual(build.build_number(when, 25, rows), "261212z")
        self.assertEqual(build.build_number(when, 26, rows), "261212aa")
