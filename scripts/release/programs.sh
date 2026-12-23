#!/usr/bin/env bash
# programs.sh OUTPUT
# Builds the Orbis program for this machine's processor, with the recovery page inside, and collects the licences of
# the libraries in it. Needs Bun packages and Docker.
set -euo pipefail
output=$(realpath -m "${1:?Where should the program go?}")
cd "$(dirname "$0")/../.."
rust=rust:1.100.1-alpine3.25@sha256:1906bb6dd3d6de828a5b0707f06fb35c1f1de4e79c3bceb0193df54e7caa6d32
work=$(mktemp -d "$PWD/.orbis-program.XXXXXX")
trap 'rm -rf -- "$work"' EXIT

(cd packages/frontend && bun build recovery/index.html --production --minify --compile --target=browser --outfile "$work/page.html")
test -s "$work/page.html"

mkdir -p "$output"
machine=$(uname -m)
# The pinned image already has the right compiler, so rust-toolchain.toml must not fetch another.
"${DOCKER:-docker}" run --rm --volume "$PWD:/source:ro,z" --volume "$work:/page:ro,z" --workdir /source/native \
  --env RUSTUP_TOOLCHAIN=1.100.1 --env CARGO_TARGET_DIR=/target --env ORBIS_PAGE=/page/page.html \
  --env ORBIS_PUBLISHERS="${ORBIS_PUBLISHERS:-}" \
  "$rust" sh /source/scripts/release/program-inside.sh | tar -xf - --no-same-owner -C "$work"
install -m 755 "$work/orbis" "$output/orbis-$machine"
install -m 644 "$work/licenses.txt" "$output/licenses.txt"
"$output/orbis-$machine" help > /dev/null
ls -l "$output/orbis-$machine"
