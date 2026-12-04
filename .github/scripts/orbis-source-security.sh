#!/usr/bin/env bash
set -euo pipefail
umask 077

scope="${1:?Specify tree or history}"
commit="${2:?Specify the exact Git commit}"
report="${3:?Specify a receipt file}"
[[ "$scope" == tree || "$scope" == history ]]
[[ "$commit" =~ ^[a-f0-9]{40}$ ]]
repository=$(git rev-parse --show-toplevel)
[[ "$(git rev-parse HEAD)" == "$commit" ]]
image="ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f"

work=$(mktemp -d "$repository/.orbis-source-security.XXXXXX")
trap 'rm -rf -- "$work"' EXIT
output="$work/scan"
mkdir -p -- "$(dirname "$report")" "$output/tmp"
export TMPDIR="$output/tmp"

source="$repository"
mode=(git "--log-opts=--full-history $commit")
if [[ "$scope" == tree ]]; then
  source="$work/tree"
  mkdir "$source"
  git archive "$commit" | tar -xf - -C "$source"
  tracked=$(git ls-tree -rz --name-only "$commit" | LC_ALL=C tr -cd '\000' | wc -c)
  exported=$(find "$source" \( -type f -o -type l \) -print0 | LC_ALL=C tr -cd '\000' | wc -c)
  if (( tracked != exported )); then
    echo 'The source export omitted tracked entries.'
    exit 1
  fi
  mode=(dir)
elif [[ "$(git rev-parse --is-shallow-repository)" != false ]]; then
  echo 'The history scan requires a full checkout.'
  exit 1
fi

cat > "$output/config.toml" <<'RULES'
title = "Orbis source scan"
[extend]
useDefault = true
RULES
printf '{"findings":{{ len . }}}\n' > "$output/report.tmpl"

# Neither matched text nor locations are published from a shared CI run.
result=0
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true \
  --user "$(id -u):$(id -g)" --env TMPDIR=/output/tmp \
  --mount "type=bind,src=$source,dst=/source,readonly" \
  --mount "type=bind,src=$output,dst=/output" \
  "$image" "${mode[@]}" /source --config /output/config.toml \
  --gitleaks-ignore-path /dev/null --ignore-gitleaks-allow --redact=100 --no-banner \
  --exit-code 23 --timeout 180 --report-format template \
  --report-template /output/report.tmpl --report-path /output/count.json \
  > "$work/scanner.log" 2>&1 || result=$?

findings=null
if [[ -f "$output/count.json" ]]; then
  findings=$(jq -cer 'select(keys == ["findings"]) | .findings | select(type == "number" and floor == . and . >= 0)' "$output/count.json" 2>/dev/null) || findings=null
fi
state=unavailable
if [[ "$result" == 0 && "$findings" == 0 ]]; then
  state=clear
elif [[ "$result" == 23 && "$findings" != null && "$findings" != 0 ]]; then
  state=review-required
fi
jq -n --arg commit "$commit" --arg scope "$scope" --arg state "$state" \
  --argjson findings "$findings" '{commit:$commit, scope:$scope, state:$state, findings:$findings}' > "$report"
printf 'Source security (%s): %s\n' "$scope" "$state"
[[ "$state" == clear ]]
