# Archon Mission Control. Runs from source with Bun, as Archon itself does.
# Reproducible inputs: the base image by digest, Debian packages from a dated snapshot at exact
# versions, the Bun lockfile, and SOURCE_DATE_EPOCH (see docs/releasing.md).
FROM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61 AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

FROM oven/bun:1.4.2-slim@sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61
ARG DEBIAN_SNAPSHOT=20260824T000000Z
ARG VERSION=0.0.0-local
ARG REVISION=unknown
ARG CREATED=1970-01-01T00:00:00Z
LABEL org.opencontainers.image.title="Archon Mission Control" \
  org.opencontainers.image.description="Cross-project dashboard and governed orchestration for an existing Archon" \
  org.opencontainers.image.version="${VERSION}" \
  org.opencontainers.image.revision="${REVISION}" \
  org.opencontainers.image.created="${CREATED}" \
  org.opencontainers.image.source="https://github.com/jan-philippvieth-svg/archon-mission-control" \
  org.opencontainers.image.url="https://github.com/jan-philippvieth-svg/archon-mission-control" \
  org.opencontainers.image.documentation="https://github.com/jan-philippvieth-svg/archon-mission-control/blob/main/docs/quickstart.md" \
  org.opencontainers.image.licenses="MIT" \
  org.opencontainers.image.base.name="docker.io/oven/bun:1.4.2-slim" \
  org.opencontainers.image.base.digest="sha256:cb3bbbb08e13a4a2ff400f24c7a2a1d5efa83f6ef8544d52d95a519631e2fc61"
# tini is PID 1 and reaps orphaned children. git only reads a run's checkout, for the backup of
# uncommitted work taken before every cancel and abandon and by the recovery runbook. Security
# updates arrive by bumping the snapshot.
RUN rm -f /etc/apt/sources.list /etc/apt/sources.list.d/* \
  && echo "deb [check-valid-until=no] https://snapshot.debian.org/archive/debian/${DEBIAN_SNAPSHOT} trixie main" \
    > /etc/apt/sources.list \
  && apt-get -o Acquire::Retries=5 update \
  && apt-get -o Acquire::Retries=5 install -y --no-install-recommends \
    git=1:2.47.3-0+deb13u1 tini=0.19.0-3+b7 \
  && rm -rf /var/lib/apt/lists/* /var/cache/apt/* /var/log/apt /var/log/dpkg.log \
    /var/log/alternatives.log /var/cache/ldconfig/aux-cache \
  && printf '#!/bin/sh\nexec bun /app/src/cli.ts "$@"\n' > /usr/local/bin/amc \
  && chmod 0755 /usr/local/bin/amc \
  && mkdir -p /var/lib/archon-mission-control /etc/archon-mission-control \
  && chown bun:bun /var/lib/archon-mission-control
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json tsconfig.json LICENSE THIRD_PARTY_LICENSES.md ./
COPY src ./src
COPY mocks ./mocks
ENV NODE_ENV=production \
  AMC_CONFIG=/etc/archon-mission-control/config.json \
  AMC_DATA_DIR=/var/lib/archon-mission-control \
  AMC_HOST=0.0.0.0 \
  AMC_PORT=4310 \
  BUN_RUNTIME_TRANSPILER_CACHE_PATH=0
USER bun
VOLUME ["/var/lib/archon-mission-control"]
EXPOSE 4310
HEALTHCHECK --interval=10s --timeout=5s --start-period=10s --retries=3 \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:' + (process.env.AMC_PORT ?? '4310') + '/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bun", "src/main.ts"]
