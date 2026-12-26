#!/usr/bin/env bash
set -euo pipefail
log=$(mktemp)
trap 'rm -f -- "$log"' EXIT

retryable() {
  case "$1" in
    python3)
      # Only startup errors are safe to repeat. Later failures can leave an installation in progress.
      grep -Eq '^Orbis installer could not start: (The signed release proof could not be downloaded or read\.|<urlopen error |HTTP Error (408|429|5[0-9]{2})|.*timed out)' "$log" ;;
    curl)
      case "$2" in
        5|6|7|18|28|35|52|55|56|92|124) return 0 ;;
        22) grep -Eq 'error: (408|429|5[0-9]{2})' "$log" ;;
        *) return 1 ;;
      esac ;;
    gh)
      [[ "$2" == 124 ]] || grep -Eiq 'HTTP (408|429|5[0-9]{2})|timeout|timed out|connection (reset|refused)|no such host|unexpected EOF' "$log" ;;
    *) return 1 ;;
  esac
}

delay=5
deadline=$((SECONDS + 180))
while (( (left = deadline - SECONDS) > 0 )); do
  attempt=("$@")
  if [[ "$1" != python3 ]]; then attempt=(timeout "$left" "$@"); fi
  if "${attempt[@]}" 2>&1 | tee "$log"; then exit 0; else code=$?; fi
  if ! retryable "$1" "$code"; then
    if [[ "$1" == python3 ]]; then
      echo '::error::The old installer or package verification failed. See the installer error above.' >&2
    else
      echo '::error::Cannot fetch the release. Check the asset and permissions above.' >&2
    fi
    exit "$code"
  fi
  if (( SECONDS + delay >= deadline )); then break; fi
  echo "Release download failed. Retrying in ${delay}s." >&2
  sleep "$delay"
  delay=$((delay * 2))
done
echo '::error::Network or release proof download failed after retries. The package could not be verified.' >&2
exit "$code"
