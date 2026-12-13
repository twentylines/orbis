#!/bin/sh
# Keep the bootstrap in one complete command so a partial download cannot start setup.
(
  if [ "$(id -u)" -eq 0 ]; then
    set -- sh
  elif command -v sudo >/dev/null 2>&1; then
    set -- sudo sh
  else
    printf '%s\n' 'Run the Orbis installer from a root shell.' >&2
    exit 1
  fi
  "$@" <<'ORBIS_INSTALL'
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077

case "$(uname -s):$(uname -m):$(getconf LONG_BIT)" in
  Linux:x86_64:64|Linux:amd64:64|Linux:aarch64:64|Linux:arm64:64) ;;
  *) printf '%s\n' 'Orbis requires 64-bit AMD64 or ARM64 Linux. On a Raspberry Pi, use a 64-bit OS.' >&2; exit 1 ;;
esac
if [ ! -d /run/systemd/system ]; then
  printf '%s\n' 'Start this installation on a Linux host running systemd.' >&2
  exit 1
fi

set --
[ -x /usr/bin/install ] || set -- "$@" coreutils
if [ ! -x /usr/bin/systemctl ] || [ ! -x /usr/bin/systemd-run ] || [ ! -x /usr/bin/systemd-analyze ]; then
  set -- "$@" systemd
fi
if command -v apt-get >/dev/null; then
  [ -x /usr/bin/unshare ] || set -- "$@" util-linux
  [ -x /usr/bin/mount ] || set -- "$@" mount
  if [ ! -x /usr/bin/deb-systemd-helper ] || [ ! -x /usr/bin/deb-systemd-invoke ] || [ ! -x /usr/sbin/invoke-rc.d ] || [ ! -x /usr/sbin/update-rc.d ]; then
    set -- "$@" init-system-helpers
  fi
  [ -x /usr/sbin/service ] || set -- "$@" sysvinit-utils
fi
command -v curl >/dev/null 2>&1 || set -- "$@" curl
if [ ! -s /etc/ssl/certs/ca-certificates.crt ] && [ ! -s /etc/pki/tls/certs/ca-bundle.crt ] && [ ! -s /etc/ssl/cert.pem ]; then
  set -- "$@" ca-certificates
fi
python3 -c 'import sys; raise SystemExit(sys.version_info < (3, 10))' 2>/dev/null || {
  if command -v pacman >/dev/null; then set -- "$@" python; else set -- "$@" python3; fi
}
if [ "$#" -gt 0 ]; then
  if command -v apt-get >/dev/null; then
    apt-get update
    apt-get install -y --no-remove --no-install-recommends "$@"
  elif command -v pacman >/dev/null; then
    pacman -Syu --needed "$@" </dev/tty
  elif command -v dnf >/dev/null; then
    dnf install "$@" </dev/tty
  elif command -v zypper >/dev/null; then
    zypper install "$@" </dev/tty
  else
    printf 'Install these prerequisites first: %s\n' "$*" >&2
    exit 1
  fi
fi
python3 -c 'import sys; raise SystemExit(sys.version_info < (3, 10) or sys.maxsize < 2**63-1)' || {
  printf '%s\n' 'Install 64-bit Python 3.10 or newer.' >&2
  exit 1
}

installer=$(mktemp)
trap 'rm -f "$installer"' 0
trap 'exit 1' HUP INT TERM
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --output "$installer" \
  https://twentylines.github.io/orbis/install
unset DOCKER_DEFAULT_PLATFORM
python3 "$installer" </dev/tty
ORBIS_INSTALL
)
