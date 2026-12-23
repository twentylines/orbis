#!/usr/bin/env bash
# draft.sh TAG COMMIT BUILT
# Joins the uploaded images under one name, makes the signed package, and saves everything as a draft release.
set -euo pipefail
tag=${1:?} commit=${2:?} built=$(realpath "${3:?}")
cd "$(dirname "$0")/../.."
image=ghcr.io/twentylines/orbis
repository=${GITHUB_REPOSITORY:-twentylines/orbis}
[[ -n "${PUBLISHER_KEY:-}" ]] || { echo '::error::Add ORBIS_PUBLISHER_KEY to the release environment first.'; exit 1; }
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT

docker buildx imagetools create --tag "$image:$tag" "$image@$(< "$built/x86_64")" "$image@$(< "$built/aarch64")"
digest=$(docker buildx imagetools inspect "$image:$tag" --format '{{.Manifest.Digest}}')

(umask 077 && base64 -d <<< "$PUBLISHER_KEY" > "$work/key")
bash scripts/release/package.sh "$tag" "$commit" "$digest" "$built" "$work/key" "$work/release"

mv "$work/release/notes.md" "$work/notes.md"
title=$(bash scripts/release/name.sh "$tag")
letters=('' {b..z})
[[ "$tag" != *-beta.* ]] || { build=${tag##*.}; title+=" (${build:0:6}${letters[10#${build:6} - 1]})"; }
kind=(--latest)
[[ "$tag" != *-* ]] || kind=(--prerelease)
state=$(gh release view "$tag" --repo "$repository" --json isDraft --jq .isDraft 2>/dev/null || true)
[[ "$state" != false ]] || { echo "::error::$tag is already published."; exit 1; }
[[ -n "$state" ]] ||
  gh release create "$tag" --repo "$repository" --target "$commit" --draft --title "$title" --notes-file "$work/notes.md" "${kind[@]}"
gh release edit "$tag" --repo "$repository" --target "$commit" --draft --notes-file "$work/notes.md" "${kind[@]}"
gh release upload "$tag" --repo "$repository" --clobber "$work/release"/*
