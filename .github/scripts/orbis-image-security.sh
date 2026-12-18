#!/usr/bin/env bash
set -euo pipefail
umask 077

arches=(amd64 arm64)
if [[ ${1:-} == --arch ]]; then
  [[ $2 == amd64 || $2 == arm64 ]]
  arches=("$2")
  shift 2
fi
archive=${1:?OCI archive required}
manifest=${2:?Core release manifest required}
output=${3:?Security report directory required}
work=$(mktemp -d "${TMPDIR:?}/orbis-image-security.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
mkdir -m 700 -- "$output"

trivy_version=0.77.0
trivy_archive_sha=c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6
trivy_archive="trivy_${trivy_version}_Linux-64bit.tar.gz"
if [[ $(uname -m) == aarch64 ]]; then
  trivy_archive_sha=fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595
  trivy_archive="trivy_${trivy_version}_Linux-ARM64.tar.gz"
fi
curl --fail --location --silent --show-error --proto '=https' --retry 3 --max-time 120 \
  --output "$work/$trivy_archive" \
  "https://github.com/aquasecurity/trivy/releases/download/v$trivy_version/$trivy_archive"
printf '%s  %s\n' "$trivy_archive_sha" "$work/$trivy_archive" | sha256sum --check --status
tar -xOf "$work/$trivy_archive" trivy > "$work/trivy"
chmod 500 "$work/trivy"

digest() {
  local hash
  hash=$(sha256sum -- "$1")
  printf 'sha256:%s\n' "${hash%% *}"
}

image_digest=$(jq -er '.digest | select(test("^sha256:[a-f0-9]{64}$"))' "$manifest")
release_tag=$(jq -er '.tag | select(test("^v[0-9]+\\.[0-9]+\\.[0-9]+(?:-[a-z0-9.]+)?$"))' "$manifest")
skopeo inspect --raw "oci-archive:$archive" > "$work/index.json"
test "$(digest "$work/index.json")" = "$image_digest"

reports=()
for arch in "${arches[@]}"; do
  reports+=("$output/$arch.json")
  platform_digest=$(jq -er --arg arch "$arch" '
    [.manifests[] | select(.platform.os == "linux" and .platform.architecture == $arch)] |
    select(length == 1) | .[0].digest | select(test("^sha256:[a-f0-9]{64}$"))
  ' "$work/index.json")
  image="$work/$arch"
  skopeo --override-os linux --override-arch "$arch" copy --preserve-digests --quiet "oci-archive:$archive" "oci:$image"
  skopeo inspect --raw "oci:$image" > "$work/platform.json"
  test "$(digest "$work/platform.json")" = "$platform_digest"

  report="$work/$arch.json"
  "$work/trivy" --cache-dir "$work/cache" image --quiet --timeout 8m --scanners vuln --list-all-pkgs \
    --format json --output "$report" --input "$image"
  jq -e --arg arch "$arch" '
    .Metadata.ImageConfig.architecture == $arch and .Metadata.ImageConfig.os == "linux" and
    ([.Results[] | select(.Class == "os-pkgs") | .Packages[]?] | length > 0)
  ' "$report" > /dev/null

  sbom="$work/$arch.cdx.json"
  "$work/trivy" convert --quiet --format cyclonedx --output "$sbom" "$report"
  jq -e '.bomFormat == "CycloneDX" and (.components | length > 0)' "$sbom" > /dev/null
  # Export package coordinates and digests without file paths, image config or tool environment.
  public_sbom="$output/$arch.cdx.json"
  jq -e --arg tag "$release_tag" --arg arch "$arch" --arg platform "$platform_digest" '
    def identifier: strings | select(test("^[@a-zA-Z0-9][@a-zA-Z0-9._:/+~-]{0,159}$"));
    {bomFormat, specVersion, version, metadata: {component: {
      type: "container", name: ("Orbis linux/" + $arch), version: $tag,
      hashes: [{alg: "SHA-256", content: ($platform | sub("^sha256:"; ""))}]
    }}, components: [.components[] | select(.type | IN("operating-system", "library", "application", "framework", "container")) | {
      type, name: (.name | identifier), version: (.version | identifier)
    }]} | select(.components | length > 0)
  ' "$sbom" > "$public_sbom"
  compose_layer=$(python3 -B .github/scripts/orbis-compose-advisory.py "$image" "$work/platform.json" "$report" "$arch")
  jq --arg arch "$arch" --arg platform "$platform_digest" --arg sbom "$(digest "$public_sbom")" --arg compose "$compose_layer" '
    [.Results[] | . as $result | .Vulnerabilities[]? | select(.Severity == "HIGH" or .Severity == "CRITICAL") |
      {id: .VulnerabilityID, package: .PkgName, installed: .InstalledVersion, fixed: .FixedVersion, severity: .Severity,
        notApplicable: ($compose != "" and .Layer.Digest == $compose and
          $result.Target == "usr/local/bin/docker-compose" and $result.Type == "gobinary" and
          .VulnerabilityID == "CVE-2026-78661" and .PkgName == "golang.org/x/net" and .InstalledVersion == "v0.60.0")}] |
    unique | {architecture: $arch, manifestDigest: $platform, sbomDigest: $sbom,
      knownHighOrCritical: length, actionableHighOrCritical: ([.[] | select(.fixed != null and .fixed != "" and (.notApplicable | not))] | length),
      notApplicableAdvisoryIds: ([.[] | select(.notApplicable) | .id] | unique),
      advisoryIds: ([.[].id | strings | select(test("^(CVE-[0-9]{4}-[0-9]{4,9}|GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4})$"))] | unique)}
  ' "$report" > "$output/$arch.json"
  rm -rf -- "$image"
done

jq -s --arg digest "$image_digest" --arg scanner "$trivy_version" \
  '{schema: "orbis.image-security.v1", imageDigest: $digest, scannerVersion: $scanner, platforms: .}' \
  "${reports[@]}" > "$output/receipt.json"
jq -e '[.platforms[].actionableHighOrCritical] | add == 0' "$output/receipt.json" > /dev/null || {
  jq -r '.platforms[] | "\(.architecture) has \(.actionableHighOrCritical) applicable high or critical package findings with a fix"' "$output/receipt.json"
  exit 1
}
