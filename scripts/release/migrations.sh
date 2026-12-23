#!/usr/bin/env bash
# Names the exact list of database changes in this release, the way the dashboard counts them in an installed database.
set -euo pipefail
cd "$(dirname "$0")/../../packages/backend/src/core/database/drizzle"
ledger=$(jq -r '.entries[] | "\(.when) \(.tag)"' meta/_journal.json | while read -r when tag; do
  printf ',{"createdAt":%s,"hash":"%s"}' "$when" "$(sha256sum < "$tag.sql" | cut -d ' ' -f 1)"
done)
printf 'sha256:%s\n' "$(printf '[%s]' "${ledger#,}" | sha256sum | cut -d ' ' -f 1)"
