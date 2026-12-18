#!/bin/sh
# Alpine's ARM64 mirror can lag the security database. Prefer its signed APKs.
# When behind, build the patched Alpine 3.25 recipe in this disposable stage.
set -eu
mkdir /out
[ "$(apk --print-arch)" = aarch64 ] || exit 0
apk upgrade --no-cache busybox busybox-binsh ssl_client
apk info -e 'busybox>=1.38.0-r12' && exit 0

apk add --no-cache alpine-sdk linux-headers openssl-dev utmps-dev utmps-static perl zip
adduser -D -h /build -G abuild builder
cd /build
commit=4d62dac8d4f41291a4424ce7bc29773a53d72336
wget -qO aports.tar.gz "https://codeload.github.com/alpinelinux/aports/tar.gz/$commit"
echo 'b8ca50e5710ec01a9fa0086fc61bce0c2893ee9b02f3466d515a29b63a5c55d9  aports.tar.gz' | sha256sum -c -
tar -xzf aports.tar.gz --strip-components=1 "aports-$commit/main/busybox"
mkdir distfiles
wget -qO distfiles/busybox-1.38.0.tar.bz2 https://distfiles.alpinelinux.org/distfiles/v3.25/busybox-1.38.0.tar.bz2
chown -R builder:abuild main distfiles
# abuild verifies the source and patch hashes in the pinned APKBUILD.
su builder -c 'cd ~/main/busybox && abuild -s ~/distfiles validate fetch unpack prepare build'
