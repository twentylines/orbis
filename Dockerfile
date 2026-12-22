ARG NODE_IMAGE="node:22.24.0-alpine3.25@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400"
ARG ALPINE_IMAGE="alpine:3.25.1@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e"
ARG BUN_IMAGE="oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b"

FROM --platform=$BUILDPLATFORM golang:1.27.5-alpine@sha256:cf40e1b34de12ac6ed54971f02603801f1ae6071e4cf469d34af8b5f7ac5be3b AS compose_builder
ARG DOCKER_COMPOSE_VERSION="v5.8.1"
ADD --checksum=sha256:5ed75d95a0aface6495a2aefc0a46c1fb56d0889abdf0840dc02c372a2ae7430 https://codeload.github.com/docker/compose/tar.gz/refs/tags/${DOCKER_COMPOSE_VERSION} /compose.tar.gz
WORKDIR /src
COPY packages/backend/scripts/build-compose.sh /build-compose.sh
ARG TARGETARCH
RUN --mount=type=cache,target=/go/pkg/mod --mount=type=cache,target=/root/.cache/go-build sh /build-compose.sh

FROM ${BUN_IMAGE} AS bun_base
FROM ${NODE_IMAGE} AS node_base

COPY packages/backend/scripts/verify-node-security.cjs /usr/local/lib/orbis/verify-node-security.cjs
RUN node /usr/local/lib/orbis/verify-node-security.cjs

# ---- BUILDER BASE ----
FROM bun_base AS builder_base

COPY --from=node_base /usr/local/bin/node /usr/local/bin/node
COPY --from=node_base /usr/local/lib/orbis/verify-node-security.cjs /usr/local/lib/orbis/verify-node-security.cjs

WORKDIR /deps

ENV DO_NOT_TRACK=1 \
    TURBO_TELEMETRY_DISABLED=1

ARG TARGETARCH
ENV TARGETARCH=${TARGETARCH}

RUN apk upgrade --no-cache && apk add --no-cache curl python3 make g++ git && \
    node /usr/local/lib/orbis/verify-node-security.cjs

# ---- SUSPENDED POWER PAGE ----
FROM ${ALPINE_IMAGE} AS wake_builder
RUN apk add --no-cache gcc musl-dev libevent-dev libevent-static
COPY packages/backend/scripts/orbis-wake.c /src/orbis-wake.c
RUN cc -std=c11 -Os -Wall -Wextra -Werror -fstack-protector-strong -static -s \
    -Wl,-z,noexecstack -o /orbis-wake /src/orbis-wake.c -levent

# Use Alpine's patched recipe only while the ARM64 package mirror lags.
FROM ${ALPINE_IMAGE} AS busybox_builder
COPY packages/backend/scripts/build-busybox.sh /build-busybox.sh
RUN sh /build-busybox.sh
# Sign the local APKs offline. The private key never enters a layer.
RUN --network=none --mount=type=tmpfs,target=/build/.config/abuild \
    if [ -d /build/main/busybox ]; then \
        set -eu; cd /build; \
        chown builder:abuild .config/abuild; \
        su builder -c 'abuild-keygen -anq'; \
        mkdir /out/keys; cp .config/abuild/*.rsa.pub /out/keys/; \
        cp /out/keys/*.rsa.pub /etc/apk/keys/; \
        su builder -c 'cd ~/main/busybox && abuild -P ~/packages -s ~/distfiles rootpkg index'; \
        mv packages/main/aarch64 /out/; \
    fi

# ---- RUNNER BASE ----
FROM ${ALPINE_IMAGE} AS runner_base

COPY --from=node_base /usr/local/bin/node /usr/local/bin/node
COPY --from=node_base /usr/local/lib/orbis/verify-node-security.cjs /usr/local/lib/orbis/verify-node-security.cjs
# Apply signed fixes from the same Alpine branch after selecting the base image.
# apk.log records build-time package installation and includes the wall clock.
RUN --mount=type=bind,from=busybox_builder,source=/out,target=/patched \
    apk upgrade --no-cache && apk add --no-cache curl openssl git file tar pigz coreutils libstdc++ ffmpeg woff2 && \
    if [ -d /patched/keys ] && ! apk info -e 'busybox>=1.38.0-r12'; then \
        apk upgrade --no-network --repositories-file /dev/null --repository /patched \
            --keys-dir /patched/keys busybox busybox-binsh ssl_client; \
    fi && \
    node /usr/local/lib/orbis/verify-node-security.cjs --verify-alpine && \
    rm -f /var/log/apk.log
COPY --from=compose_builder /out/docker-compose /usr/local/bin/docker-compose

# ---- BUILDER ----
FROM builder_base AS builder

WORKDIR /app

COPY ./bun.lock ./bunfig.toml ./
COPY ./package.json ./
COPY ./packages/backend/package.json ./packages/backend/package.json
COPY ./packages/frontend/package.json ./packages/frontend/package.json
COPY ./packages/common/package.json ./packages/common/package.json
COPY ./packages/frontend/scripts ./packages/frontend/scripts
COPY ./packages/frontend/public ./packages/frontend/public

RUN --mount=type=cache,target=/root/.bun/install/cache bun install --frozen-lockfile --ignore-scripts

COPY ./turbo.json ./turbo.json
COPY ./packages ./packages
RUN bun run build

RUN bun run bundle
RUN bun packages/backend/scripts/package-runtime-dependencies.ts /app/packages/backend /app/runtime-node-modules /app/bun.lock

# ---- RUNNER ----
FROM runner_base AS runtime_base

ENV NODE_ENV="production"

ARG ORBIS_VERSION=development
ARG ORBIS_COMMIT
ARG ORBIS_BUILD_NUMBER
ENV ORBIS_BUILD_NUMBER=${ORBIS_BUILD_NUMBER}
ARG TIPI_VERSION=4.10.1
ENV ORBIS_VERSION=${ORBIS_VERSION}
ENV ORBIS_COMMIT=${ORBIS_COMMIT}
LABEL io.orbis.runtipi-compatibility=${TIPI_VERSION}
LABEL io.orbis.installation-protocol="orbis.installation-state.v1"
LABEL io.orbis.network-prune-scope="orbis.managed"
LABEL io.orbis.core-restore-runtime="orbis.core-restore-release.v1"
LABEL io.orbis.credential-writer-protocol="orbis.credentials.v1"
LABEL io.orbis.queue.backend="postgres.v1"

WORKDIR /app

COPY --from=wake_builder /orbis-wake /usr/local/bin/orbis-wake
RUN --network=none --mount=type=bind,source=packages/backend/scripts/verify-orbis-wake.mjs,target=/verify-wake.mjs node /verify-wake.mjs

FROM runtime_base AS application
COPY --from=builder /app/runtime-node-modules ./node_modules
COPY --from=builder /app/packages/backend/scripts/verify-node-security.cjs ./verify-node-security.cjs
COPY --from=builder /app/packages/backend/scripts/verify-runtime-dependencies.cjs ./verify-runtime-dependencies.cjs
RUN node ./verify-node-security.cjs --verify-alpine && node ./verify-runtime-dependencies.cjs
COPY --from=builder /app/package.json ./
COPY --from=builder /app/packages/backend/dist ./
RUN test -s /app/sentinel-recovery-source.mjs && test -s /app/sentinel-recovery-auth.mjs
RUN test -s /app/orbis-cli.mjs && chmod 0755 /app/orbis-cli.mjs
COPY --from=builder /app/packages/backend/src/restore-install-hold-capability.json ./restore-install-hold-capability.json
COPY --from=builder /app/packages/backend/src/retained-terminal-capability.json ./retained-terminal-capability.json
COPY --from=builder /app/packages/backend/src/retained-app-engine-capability.json ./retained-app-engine-capability.json
COPY --from=builder /app/packages/backend/src/controller-overlay-capability.json ./controller-overlay-capability.json

# Assets
COPY --from=builder /app/packages/backend/assets ./assets
COPY --from=builder /app/packages/backend/src/core/database/drizzle ./assets/migrations
COPY --from=builder /app/packages/backend/src/modules/i18n/translations ./assets/translations
COPY --from=builder /app/packages/frontend/dist/client ./assets/frontend

EXPOSE 3000

RUN mv main.js main.mjs && mv restore-worker.js restore-worker.mjs && mv retained-worker-capability.js retained-worker-capability.mjs && \
    mv core-capture-publication.js core-capture-publication.mjs && mv core-capture-seal.js core-capture-seal.mjs && \
    mv core-capture-catalog.js core-capture-catalog.mjs && mv components-capture-catalog.js components-capture-catalog.mjs && \
    mv core-capture-image-inventory.js core-capture-image-inventory.mjs && \
    mv core-portable-worker.js core-portable-worker.mjs && mv core-inspection-worker.js core-inspection-worker.mjs && \
    mv core-source-configuration-worker.js core-source-configuration-worker.mjs && \
    mv core-clean-target-worker.js core-clean-target-worker.mjs && \
    mv core-clean-target-bootstrap-worker.js core-clean-target-bootstrap-worker.mjs && \
    mv core-restoration-worker.js core-restoration-worker.mjs && \
    mv core-live-reconciliation-worker.js core-live-reconciliation-worker.mjs

# Ship the checked application as one layer. Older hosts can reject Docker's
# progress samples during parallel pulls of many tiny layers.
FROM runtime_base AS runner
RUN --network=none --mount=type=bind,from=application,source=/app,target=/payload \
    cp -a /payload/. /app/ && ln -s /app/orbis-cli.mjs /usr/local/bin/orbis-cli

CMD ["node", "--max-semi-space-size=4", "./main.mjs"]
