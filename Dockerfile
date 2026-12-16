ARG NODE_IMAGE="node:22.23.5-alpine3.23@sha256:6868d4695b947ee120bffaa463fecd68cde370d7bfec92955e7c8ac576b4f475"
ARG ALPINE_IMAGE="alpine:3.23.8@sha256:469c9ea410b9215eaee7976ba6c0639039b444be8e5d638f7abbada189971eb2"
ARG BUN_IMAGE="oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b"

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
ARG DOCKER_COMPOSE_VERSION="v5.8.1"
ENV TARGETARCH=${TARGETARCH}

RUN apk upgrade --no-cache && apk add --no-cache curl python3 make g++ git && \
    node /usr/local/lib/orbis/verify-node-security.cjs

RUN echo "Building for ${TARGETARCH}"
RUN case "${TARGETARCH}" in \
      arm64) artifact=docker-compose-linux-aarch64; expected=e169103deb35aa6633a78eca0a2a0658275d573dd689a33c839c71badfa00cce ;; \
      amd64) artifact=docker-compose-linux-x86_64; expected=cf2713394ca63900da5d00e0be12045634cea93a504e1ab2f2ae24eed7f2d359 ;; \
      *) echo "Unsupported Docker Compose architecture: ${TARGETARCH}" >&2; exit 1 ;; \
    esac && \
    curl --fail --silent --show-error --location --retry 3 --output docker-binary \
      "https://github.com/docker/compose/releases/download/${DOCKER_COMPOSE_VERSION}/${artifact}" && \
    printf '%s  %s\n' "${expected}" docker-binary | sha256sum -c - && \
    chmod +x docker-binary

# ---- SUSPENDED POWER PAGE ----
FROM ${ALPINE_IMAGE} AS wake_builder
RUN apk add --no-cache gcc musl-dev libevent-dev libevent-static
COPY packages/backend/scripts/orbis-wake.c /src/orbis-wake.c
RUN cc -std=c11 -Os -Wall -Wextra -Werror -fstack-protector-strong -static -s \
    -Wl,-z,noexecstack -o /orbis-wake /src/orbis-wake.c -levent

# ---- RUNNER BASE ----
FROM ${ALPINE_IMAGE} AS runner_base

COPY --from=node_base /usr/local/bin/node /usr/local/bin/node
COPY --from=node_base /usr/local/lib/orbis/verify-node-security.cjs /usr/local/lib/orbis/verify-node-security.cjs
# Apply signed fixes from the same Alpine branch after selecting the base image.
# apk.log records build-time package installation and includes the wall clock.
RUN apk upgrade --no-cache && apk add --no-cache curl openssl git file tar pigz coreutils libstdc++ ffmpeg woff2 && \
    node /usr/local/lib/orbis/verify-node-security.cjs && \
    rm -f /var/log/apk.log
COPY --from=builder_base /deps/docker-binary /usr/local/bin/docker-compose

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
FROM runner_base AS runner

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

WORKDIR /app

COPY --from=wake_builder /orbis-wake /usr/local/bin/orbis-wake
RUN --network=none --mount=type=bind,source=packages/backend/scripts/verify-orbis-wake.mjs,target=/verify-wake.mjs node /verify-wake.mjs
COPY --from=builder /app/runtime-node-modules ./node_modules
COPY --from=builder /app/packages/backend/scripts/verify-node-security.cjs ./verify-node-security.cjs
COPY --from=builder /app/packages/backend/scripts/verify-runtime-dependencies.cjs ./verify-runtime-dependencies.cjs
RUN node ./verify-runtime-dependencies.cjs
COPY --from=builder /app/package.json ./
COPY --from=builder /app/packages/backend/dist ./
RUN test -s /app/sentinel-recovery-source.mjs && test -s /app/sentinel-recovery-auth.mjs
RUN test -s /app/orbis-cli.mjs && chmod 0755 /app/orbis-cli.mjs && ln -s /app/orbis-cli.mjs /usr/local/bin/orbis-cli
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

CMD ["node", "./main.mjs"]
