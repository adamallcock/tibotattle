FROM node:22-bookworm-slim@sha256:48e4b67d85f87bd551df43704e24d252f56cc5f8e9718841aace50f19948f0f9 AS build
WORKDIR /app/apps/worker/cloud-run
COPY apps/worker/cloud-run/package.json apps/worker/cloud-run/package-lock.json ./
COPY packages/accounting /app/packages/accounting
COPY packages/quota-analysis /app/packages/quota-analysis
COPY packages/telemetry-contract /app/packages/telemetry-contract
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY apps/worker/cloud-run ./
RUN mkdir -p assets
RUN ln -s /app/apps/worker/cloud-run/node_modules /app/node_modules
COPY apps/worker/src /app/apps/worker/src
COPY apps/worker/catalog/manifest-0001.json /app/apps/worker/catalog/manifest-0001.json
COPY apps/worker/postgres/migrations /app/apps/worker/postgres/migrations
COPY apps/worker/postgres/catalog-migrations /app/apps/worker/postgres/catalog-migrations
COPY apps/worker/scripts/postgres-migrations.mjs /app/apps/worker/scripts/postgres-migrations.mjs
COPY apps/worker/vendor /app/apps/worker/vendor
RUN npm run build && test -s dist/server.mjs && test -s dist/oauth-gateway.mjs && test -s dist/test-migrations.mjs && test -s dist/test-activation.mjs && test -s dist/postgres-community-graph-benchmark.mjs && test -s dist/postgres-community-graph-readback-diagnostic.mjs && test -s dist/analytics-refresh.mjs && test -s dist/analytics-reprice.mjs && test -s dist/analytics-refresh-worker.mjs && test -s dist/production-migrations.mjs && test -s dist/postgres-maintenance-job.mjs && test -s dist/ops-runtime-probe-job.mjs && test -s dist/ops-backup-audit-job.mjs && test -s dist/catalog-manifest-ops.mjs && test -s dist/unseen-token-probe-job.mjs && test -s dist/analytics-catalog-shadow.mjs && node dist/postgres-community-graph-benchmark.mjs --check-source

FROM node:22-bookworm-slim@sha256:48e4b67d85f87bd551df43704e24d252f56cc5f8e9718841aace50f19948f0f9
WORKDIR /app/apps/worker/cloud-run
COPY apps/worker/cloud-run/package.json apps/worker/cloud-run/package-lock.json ./
COPY packages/accounting /app/packages/accounting
COPY packages/quota-analysis /app/packages/quota-analysis
COPY packages/telemetry-contract /app/packages/telemetry-contract
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY --from=build /app/apps/worker/cloud-run/dist ./dist
COPY --from=build /app/apps/worker/cloud-run/assets ./assets
COPY --from=build /app/apps/worker/postgres/migrations /app/apps/worker/postgres/migrations
COPY --from=build /app/apps/worker/postgres/catalog-migrations /app/apps/worker/postgres/catalog-migrations
USER node
CMD ["node", "dist/server.mjs"]
