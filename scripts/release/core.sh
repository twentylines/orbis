#!/usr/bin/env bash
# core.sh TAG COMMIT OUTPUT
# Builds the dashboard image for this machine's processor, looks for known holes, and uploads it without a name.
set -euo pipefail
tag=${1:?} commit=${2:?} output=$(realpath -m "${3:?}")
cd "$(dirname "$0")/../.."
image=ghcr.io/twentylines/orbis
arguments=(
  --provenance=false
  --build-arg "TIPI_VERSION=$(< scripts/release/runtipi-version)"
  --build-arg "ORBIS_VERSION=$tag" --build-arg "ORBIS_COMMIT=$commit" --build-arg "ORBIS_NAME=$(bash scripts/release/name.sh "$tag")"
  --label org.opencontainers.image.source=https://github.com/twentylines/orbis
  --label "org.opencontainers.image.revision=$commit" --label "org.opencontainers.image.version=$tag"
)
docker buildx build "${arguments[@]}" --load --tag orbis-core:check .
bash scripts/release/scan.sh orbis-core:check
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
docker buildx build "${arguments[@]}" --output "type=image,name=$image,push-by-digest=true,name-canonical=true,push=true" \
  --metadata-file "$work/result.json" .
mkdir -p "$output"
jq -er '."containerimage.digest"' "$work/result.json" > "$output/$(uname -m)"
