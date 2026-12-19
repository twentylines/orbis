#!/usr/bin/env bash
set -euo pipefail

# The original history ends at an untagged commit outside main.
read -r archive snapshot < <(python3 -B - <<'PYTHON'
import runpy
policy = runpy.run_path('scripts/orbis-release-watermark.py')
print(policy['ARCHIVE_TIP'], policy['SNAPSHOT_ROOT'])
PYTHON
)
if ! git cat-file -e "$archive^{commit}" 2>/dev/null; then
  git fetch --no-tags --no-recurse-submodules origin "$archive"
fi
git merge-base --is-ancestor "$snapshot" HEAD
test "$(git rev-parse "$archive^{tree}")" = "$(git rev-parse "$snapshot^{tree}")"
