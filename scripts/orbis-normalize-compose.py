#!/usr/bin/python3 -B
"""Standalone CLI wrapper for Orbis Compose normalization (implemented in orbis-host-cli.py)."""

from __future__ import annotations

import argparse
import importlib.util
import json
from pathlib import Path
import subprocess
import sys


def _load_cli():
    path = Path(__file__).resolve().with_name("orbis-host-cli.py")
    spec = importlib.util.spec_from_file_location("orbis_host_cli_for_normalize", path)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


_CLI = _load_cli()
SCHEMA = _CLI.NORMALIZE_SCHEMA
normalize_compose_document = _CLI.normalize_compose_document
normalize_yaml_text = _CLI.normalize_yaml_text
scan_app_compose_drift = _CLI.scan_app_compose_drift
inspect_installation = _CLI.inspect_installation
normalize_installation = _CLI.normalize_installation
format_report = _CLI.format_normalization_report


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Inspect or normalize Orbis Compose layout and retire legacy RabbitMQ.")
    parser.add_argument("--root", type=Path, required=True, help="Orbis installation root directory")
    parser.add_argument("--context", default="default", help="Docker context name")
    parser.add_argument("--apply", action="store_true", help="Apply normalization transactionally")
    parser.add_argument("--json", action="store_true", dest="as_json", help="Emit JSON report")
    args = parser.parse_args(argv)
    result = normalize_installation(args.root, context=args.context, dry_run=not args.apply)
    print(json.dumps(result, indent=2, sort_keys=True) if args.as_json else format_report(result))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit(f"Normalization failed: {error}")
