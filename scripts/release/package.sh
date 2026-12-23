#!/usr/bin/env bash
# package.sh TAG COMMIT CORE_DIGEST PROGRAMS KEY OUTPUT
# Puts a release together: the signed package, both programs, their checksums and the manifest the dashboard reads.
set -euo pipefail
tag=${1:?} commit=${2:?} digest=${3:?} programs=$(realpath "${4:?}") key=$(realpath "${5:?}") output=$(realpath -m "${6:?}")
cd "$(dirname "$0")/../.."
release=scripts/release
image=ghcr.io/twentylines/orbis
runtipi=$(< $release/runtipi-version)
fail() { echo "$1" >&2; exit 1; }

[[ "$tag" =~ ^v[0-9]+\.[0-9]+\.[0-9]+(-(beta|rc)\.[0-9]+)?$ ]] || fail "$tag is not a release tag."
[[ "$commit" =~ ^[a-f0-9]{40}$ ]] || fail 'The commit is not complete.'
[[ "$digest" =~ ^sha256:[a-f0-9]{64}$ ]] || fail 'The Core image digest is not complete.'
[[ -s "releases/$tag.md" ]] || fail "Write releases/$tag.md first."

public=$(openssl pkey -inform DER -in "$key" -pubout -outform DER | tail -c 32 | od -An -vtx1 | tr -d ' \n')
grep -qx "$public" native/publishers || [[ "${ORBIS_PUBLISHERS:-}" == *"$public"* ]] ||
  fail 'The signing key is not in native/publishers, so no server would accept this package.'

work=$(mktemp -d "$PWD/.orbis-package.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir -p "$output"
for machine in x86_64 aarch64; do
  install -D -m 755 "$programs/orbis-$machine" "$work/bin/$machine/orbis"
  install -m 755 "$programs/orbis-$machine" "$output/orbis-$machine"
  grep -qa "$public" "$output/orbis-$machine" ||
    fail "orbis-$machine was built without the key that signs this release, so it could never install an update."
done
install -m 644 "$programs/licenses.txt" "$work/licenses.txt"
jq -n --arg version "${tag#v}" --arg commit "$commit" --arg runtipi "v$runtipi" --arg core "$image@$digest" \
  --arg name "$(bash $release/name.sh "$tag")" --slurpfile images $release/images.json '{
    version: $version,
    entry: {x86_64: "bin/x86_64/orbis", aarch64: "bin/aarch64/orbis"},
    product: {name: $name, commit: $commit, runtipi: $runtipi,
      images: ({core: $core} + $images[0] | map_values({reference: .}))}
  }' > "$work/manifest.json"
"$output/orbis-$(uname -m)" pack "$work" --key "$key" --output "$output/orbis.orbis"
# The same check every server makes, with the keys inside the program itself.
"$output/orbis-$(uname -m)" unpack "$output/orbis.orbis" --output "$work/checked" > /dev/null ||
  fail 'The new program does not accept its own package.'

critical=false
grep -q '^<!-- orbis-update-priority: critical -->' "releases/$tag.md" && critical=true
# The dashboard reads the lines about the release at the start. GitHub does not show them.
cp "releases/$tag.md" "$output/notes.md"
jq -n --arg tag "$tag" --arg commit "$commit" --arg digest "$digest" --arg image "$image" --arg runtipi "$runtipi" \
  --argjson critical $critical --arg migrations "$(bash $release/migrations.sh)" -f $release/manifest.jq > "$output/release-manifest.json"
(cd "$output" && sha256sum orbis-x86_64 orbis-aarch64 orbis.orbis > SHA256SUMS)
ls -l "$output"
