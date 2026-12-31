# Archon Mission Control. Runs from source with Bun, as Archon itself does.
FROM oven/bun:1.4.2-slim AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

FROM oven/bun:1.4.2-slim
# git is used only by the operator-confirmed patch backup of uncommitted work (recovery runbook).
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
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
CMD ["bun", "src/main.ts"]
