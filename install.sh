#!/bin/sh
# One command in parentheses, so a download that stops half way starts nothing.
(
  set -eu
  releases=https://github.com/twentylines/orbis/releases
  fail() { printf '%s\n' "$1" >&2; exit 1; }
  case "$(uname -s) $(uname -m)" in
    'Linux x86_64' | 'Linux amd64') program=orbis-x86_64 ;;
    'Linux aarch64' | 'Linux arm64') program=orbis-aarch64 ;;
    *) fail 'Orbis needs 64-bit Linux on an x86 or ARM processor.' ;;
  esac
  [ -d /run/systemd/system ] || fail 'Orbis needs a Linux server that runs systemd.'
  if [ "$(id -u)" -eq 0 ]; then as=; elif command -v sudo >/dev/null; then as=sudo; else fail 'Run this as root.'; fi
  # Some servers do not allow programs to run from /tmp.
  folder=
  for place in /tmp /var/tmp "${HOME:-/root}"; do
    folder=$(mktemp -d "$place/orbis.XXXXXX" 2>/dev/null) || continue
    printf '#!/bin/sh\n' > "$folder/$program" && chmod 755 "$folder" "$folder/$program" && "$folder/$program" 2>/dev/null && break
    rm -rf "$folder"
    folder=
  done
  [ -n "$folder" ] || fail 'There is no folder that programs can run from.'
  trap 'rm -rf "$folder"' EXIT
  trap 'exit 1' HUP INT TERM

  if command -v curl >/dev/null; then
    get() { curl -fsSL --retry 5 -o "$folder/$2" "$1" 2>/dev/null; }
  elif command -v wget >/dev/null; then
    get() { wget -qO "$folder/$2" "$1"; }
  else
    fail 'Install curl first.'
  fi
  from() { get "$1/$program" "$program" && get "$1/SHA256SUMS" sums; }
  if [ -n "${ORBIS_FROM:-}" ]; then
    from "$ORBIS_FROM" || fail "$ORBIS_FROM has no Orbis release."
  elif ! from "$releases/latest/download"; then
    # The program installs any release, so the newest preview will do when no stable release has one yet.
    get "$releases.atom" feed || fail 'Orbis could not be downloaded. Check the internet connection and try again.'
    found=
    for tag in $(sed -n 's|.*<id>tag:github.com,2008:Repository/[0-9]*/\(v[0-9][0-9a-z.-]*\)</id>.*|\1|p' "$folder/feed"); do
      if from "$releases/download/$tag"; then found=1; break; fi
    done
    [ -n "$found" ] || fail 'No Orbis release could be downloaded. Try again in a few minutes.'
  fi
  (cd "$folder" && grep " $program\$" sums | sha256sum -c >/dev/null 2>&1) || fail 'The download is damaged. Try again.'
  $as "$folder/$program" install "$@"
)
