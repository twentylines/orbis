#!/usr/bin/env bash
set -euo pipefail
log=$(mktemp)
trap 'rm -f -- "$log"' EXIT

retryable() {
  [[ "$1" == 124 ]] || grep -Eiq 'HTTP (408|429|5[0-9]{2})|timeout|timed out|connection (reset|refused)|no such host|unexpected EOF' "$log"
}

delay=5
deadline=$((SECONDS + 180))
while (( (left = deadline - SECONDS) > 0 )); do
  if timeout "$left" "$@" 2>&1 | tee "$log"; then exit 0; else code=$?; fi
  if ! retryable "$code"; then
    echo '::error::Cannot fetch the release. Check the asset and permissions above.' >&2
    exit "$code"
  fi
  if (( SECONDS + delay >= deadline )); then break; fi
  echo "Release download failed. Retrying in ${delay}s." >&2
  sleep "$delay"
  delay=$((delay * 2))
done
echo '::error::The release could not be downloaded after several attempts.' >&2
exit "$code"
