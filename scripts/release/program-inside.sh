#!/bin/sh
# Runs inside the Rust image for programs.sh and hands back the program and the licences as a tar.
set -eu
cargo build --release --locked >&2
mkdir -p /out
cp /target/release/orbis /out/
cargo tree --locked --edges normal --prefix none --format '{p}|{l}|{r}' | sort -u | while IFS='|' read -r package license home; do
  name=${package%% *} version=$(echo "$package" | cut -d ' ' -f 2)
  case $name in orbis | orbis-screen) continue ;; esac
  printf '=== %s %s (%s)\n%s\n\n' "$name" "${version#v}" "$license" "$home"
  for text in "$CARGO_HOME"/registry/src/*/"$name-${version#v}"/[Ll][Ii][Cc][Ee][Nn][SsCc][Ee]* \
    "$CARGO_HOME"/registry/src/*/"$name-${version#v}"/COPY*; do
    [ ! -f "$text" ] || { cat "$text"; echo; }
  done
done > /out/licenses.txt
{ echo "=== Source Sans 3 (OFL-1.1)"; cat screen/assets/SourceSans3-OFL.md; echo; } >> /out/licenses.txt
tar -C /out -cf - orbis licenses.txt
