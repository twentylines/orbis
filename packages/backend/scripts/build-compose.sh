#!/bin/sh
# The upstream 5.8.1 executables embed unpatched Go libraries. Build the same
# Compose sources natively for both targets and verify the final executable.
set -eu
case "$TARGETARCH" in
  amd64) expected=383ee29a4eb1ed1ca38b34933fb0fd3fe14a36643fe5b2feb0034d7c9704f4f4 ;;
  arm64) expected=18ae0873ed87b2049589cc56cd234158da71266f4b2fea36396b0bd183cee8b8 ;;
  *) echo "Unsupported Docker Compose architecture: $TARGETARCH" >&2; exit 1 ;;
esac

export GOTOOLCHAIN=local CGO_ENABLED=0 GOOS=linux
tar -xzf /compose.tar.gz --strip-components=1
go get golang.org/x/net@v0.65.0 go.opentelemetry.io/otel@v1.47.0 go.opentelemetry.io/otel/sdk@v1.47.0 ./cmd
GOARCH="$TARGETARCH" go build -mod=readonly -trimpath -buildvcs=false -tags e2e \
  -ldflags "-w -X github.com/docker/compose/v5/internal.Version=$DOCKER_COMPOSE_VERSION" \
  -o /out/docker-compose ./cmd
printf '%s  %s\n' "$expected" /out/docker-compose | sha256sum -c -
