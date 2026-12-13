"""Assign each candidate or release dispatch a Singapore calendar date and daily ordinal."""

from datetime import datetime, timedelta, timezone
import json
import os
import subprocess

SGT = timezone(timedelta(hours=8))


def build_number(created: str, run_id: int, runs: list[dict]) -> str:
    day = datetime.fromisoformat(created.replace("Z", "+00:00")).astimezone(SGT).date()
    ids = sorted({run["id"] for run in runs if run["path"] in {
        ".github/workflows/candidate.yml", ".github/workflows/release.yml"
    } and datetime.fromisoformat(run["created_at"].replace("Z", "+00:00")).astimezone(SGT).date() == day})
    # Retries of one run share their number. Never silently reuse the first slot on an incomplete response.
    ordinal = ids.index(run_id) + 1
    suffix = ""
    if ordinal > 1:
        while ordinal:
            ordinal, letter = divmod(ordinal - 1, 26)
            suffix = chr(97 + letter) + suffix
    return day.strftime("%y%m%d") + suffix


def main():
    runs = f"repos/{os.environ['GITHUB_REPOSITORY']}/actions/runs"
    current = int(os.environ["GITHUB_RUN_ID"])
    created = json.loads(subprocess.check_output(["gh", "api", f"{runs}/{current}"]))["created_at"]
    date = datetime.fromisoformat(created.replace("Z", "+00:00")).astimezone(SGT).date()
    # The local day straddles two UTC dates.
    query = f"{runs}?event=workflow_dispatch&branch=main&created={date - timedelta(days=1)}..{date}&per_page=100"
    pages = json.loads(subprocess.check_output(["gh", "api", "--paginate", "--slurp", query]))
    history = [row for page in pages for row in page["workflow_runs"]]
    if len(history) < pages[0]["total_count"]:
        raise ValueError("Incomplete build history")
    print(build_number(created, current, history))


if __name__ == "__main__":
    main()
