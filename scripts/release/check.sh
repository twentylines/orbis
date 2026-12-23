#!/usr/bin/env bash
# check.sh TAG COMMIT
# Stops a release early: the version must be new, its notes written, and the tests of this exact commit passed.
set -euo pipefail
tag=${1:?} commit=${2:?}
cd "$(dirname "$0")/../.."
repository=${GITHUB_REPOSITORY:-twentylines/orbis}
fail() { echo "::error::$1"; exit 1; }

# A preview is numbered by its build: v0.9.15-beta.26122402 is 261224b.
[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]{6}(0[1-9]|1[0-9]|2[0-6]))?$ ]] || fail "$tag is not a release tag."
[[ -s "releases/$tag.md" ]] || fail "Write releases/$tag.md first."
[[ -n "$(bash scripts/release/name.sh "$tag")" ]] || fail "releases/$tag.md does not name the release."
grep -qE '^[a-f0-9]{64}$' native/publishers || fail 'native/publishers has no key yet.'

draft=$(gh api --paginate "repos/$repository/releases?per_page=100" --jq ".[] | select(.tag_name == \"$tag\") | .draft")
[[ "$draft" != *false* ]] || fail "$tag is already published. Choose a new version."

for workflow in ci.yml source-security.yml; do
  state=$(gh api "repos/$repository/actions/workflows/$workflow/runs?branch=main&event=push&head_sha=$commit&per_page=1" \
    --jq '.workflow_runs[0] | .conclusion // .status // "missing"')
  [[ "$state" == success ]] || fail "$workflow must pass for this commit first. It is: $state."
done
