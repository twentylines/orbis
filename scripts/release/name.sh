#!/usr/bin/env bash
# name.sh TAG
# What the release is called, from the start of its notes. The name can be anything, because only the tag is compared.
set -euo pipefail
sed -n 's/^<!-- orbis-release-name: \(.*\) -->$/\1/p' "$(dirname "$0")/../../releases/${1:?}.md" | head -n 1
