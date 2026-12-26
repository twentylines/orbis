#!/usr/bin/env bash
# rehearse.sh fresh|update RELEASE_FOLDER
# Installs a finished release on a server that can be thrown away, the way people will. Never run it on a real server.
set -euo pipefail
case=${1:?fresh or update} release=$(realpath "${2:?The folder with the release}")
[[ "${ORBIS_DISPOSABLE:-}" == 1 ]] || { echo 'This replaces Orbis on this machine. Set ORBIS_DISPOSABLE=1 on a test server.' >&2; exit 1; }
[[ "$(id -u)" == 0 ]] || { echo 'Run this as root.' >&2; exit 1; }
here=$(cd "$(dirname "$0")/../.." && pwd)
version=$(jq -r '.tag | ltrimstr("v")' "$release/release-manifest.json")
export ORBIS_FROM="file://$release"
work=$(mktemp -d)
code=0
trap 'code=$?; [[ $code == 0 ]] || { orbis doctor || true; orbis logs core | tail -40 || true; journalctl -u "orbis-*" -n 80 --no-pager || true; }; exit $code' EXIT

step() { printf '\n== %s\n' "$1"; }
health() { curl -s -m 5 -o /dev/null -w '%{http_code}' http://127.0.0.1/api/health || true; }
is() { [[ "$2" == "$3" ]] || { echo "$1: expected $2, got $3" >&2; exit 1; }; echo "ok $1"; }
up() { for _ in $(seq 240); do [[ "$(health)" == 200 ]] && return; sleep .5; done; is 'the dashboard answers' 200 "$(health)"; }
install_it() { sh "$here/install.sh" "$release/orbis.orbis" < /dev/null; up; is 'the installed version' "$version" "$(jq -r .version /opt/orbis/current/manifest.json)"; }
sql() { docker exec runtipi-db psql -U tipi -d tipi -tAc "$1"; }

docker run -d --name bystander --label com.docker.compose.project=bystander "$(jq -r .proxy "$here/scripts/release/images.json")" > /dev/null
started=$(docker inspect -f '{{.State.StartedAt}} {{.RestartCount}}' bystander)

if [[ "$case" == update ]]; then
  step 'Orbis 0.9.15-beta.1, the last release from before packages'
  download="$here/scripts/release/download.sh"
  bash "$download" curl -fsSL --max-time 30 -o "$work/install-orbis.py" \
    https://github.com/twentylines/orbis/releases/download/v0.9.15-beta.1/install-orbis.py
  # Test servers of GitHub let everyone write here, which this version refuses.
  chmod go-w /opt
  # Some of them use port 443 themselves, where this version stops.
  https=443
  [[ -z "$(ss -Hltn 'sport = :443')" ]] || https=8443
  bash "$download" python3 "$work/install-orbis.py" --root /opt/orbis/server --channel nightly --accept-nightly --yes --no-animation --no-color --https-port "$https"
  up
fi
if [[ "$case" == update ]]; then sql 'create table rehearsal (word text); insert into rehearsal values ($$kept$$)' > /dev/null; fi

step 'Install'
install_it
[[ "$case" == update ]] || sql 'create table rehearsal (word text); insert into rehearsal values ($$kept$$)' > /dev/null
is 'data after installing' kept "$(sql 'select word from rehearsal')"

step 'Install the same release again'
docker rm -f runtipi > /dev/null
install_it
is 'data after repairing' kept "$(sql 'select word from rehearsal')"

step 'Back up and restore'
orbis backup --local --output "$work/one.orbis"
sql 'delete from rehearsal' > /dev/null
orbis restore "$work/one.orbis" --yes
up
is 'data after restoring' kept "$(sql 'select word from rehearsal')"

step 'Power'
orbis suspend
for _ in $(seq 20); do [[ "$(health)" == 503 ]] && break; sleep .2; done
is 'suspended' 503 "$(health)"
orbis
up
orbis shutdown
is 'stopped' exited "$(docker inspect -f '{{.State.Status}}' runtipi)"
orbis restart
up
orbis doctor
is 'other containers were left alone' "$started" "$(docker inspect -f '{{.State.StartedAt}} {{.RestartCount}}' bystander)"
is 'parts of older versions' '' "$(ls -d /etc/systemd/system/orbis-{sentinel,host}-* /opt/orbis-* /var/lib/orbis-* /var/lib/orbis/installer* /opt/orbis/host-service /etc/orbis-* 2> /dev/null)"
is 'failed services' '' "$(systemctl list-units --failed --no-legend --plain 'orbis*')"
echo; echo "Orbis $version passed: $case on $(uname -m)."
