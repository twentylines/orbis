#!/usr/bin/env bash
# scan.sh IMAGE...
# Fails when an image holds something with a known serious hole that a newer version closes.
set -euo pipefail
version=0.77.0
case "$(uname -m)" in
  x86_64) name=Linux-64bit sum=c9504e6ff8184b91e8e7266c84ad8538f76347f1e5488e07cb083855883cd9a6 ;;
  aarch64) name=Linux-ARM64 sum=fd74c0251b136a68532f1cdbe38c3a52c2da1b4f11b0b81f643babfbc36ca595 ;;
esac
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
file=trivy_${version}_$name.tar.gz
curl -fsSL --retry 5 -o "$work/$file" "https://github.com/aquasecurity/trivy/releases/download/v$version/$file"
printf '%s  %s\n' "$sum" "$work/$file" | sha256sum -c --status
tar -xzf "$work/$file" -C "$work" trivy
for image; do
  "$work/trivy" --cache-dir "$work/cache" image --quiet --timeout 10m --scanners vuln,secret --severity HIGH,CRITICAL \
    --ignore-unfixed --exit-code 1 "$image"
done
