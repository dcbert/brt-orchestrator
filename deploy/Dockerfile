# Orchestrator image: server and web UI. Build context is the repository root:
#   docker build -f deploy/Dockerfile .
# Only the paths named below are copied, so host node_modules and dist folders never enter the image.
# The Node version is the same in deploy/Dockerfile.runner and in CI; a test compares them.

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS brt-manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/runner/package.json packages/runner/
COPY packages/server/package.json packages/server/
COPY packages/testkit/package.json packages/testkit/
COPY packages/web/package.json packages/web/

FROM brt-manifests AS brt-web
RUN npm ci # brt-image
COPY tsconfig.json ./
COPY packages/protocol/src packages/protocol/src
COPY packages/web/index.html packages/web/vite.config.ts packages/web/tsconfig.json packages/web/
COPY packages/web/src packages/web/src
COPY packages/web/public packages/web/public
RUN npm run build -w @brt/web # brt-image

FROM brt-manifests AS brt-deps
RUN npm ci --omit=dev -w @brt/server # brt-image

FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS brt-server
ENV NODE_ENV=production \
    BRT_HOST=0.0.0.0 \
    BRT_PORT=7400 \
    BRT_DB=/data/orchestrator.sqlite
WORKDIR /app
COPY --from=brt-deps /app/node_modules node_modules
COPY package.json LICENSE NOTICE THIRD-PARTY.md ./
COPY packages/protocol/package.json packages/protocol/
COPY packages/protocol/src packages/protocol/src
COPY packages/server/package.json packages/server/
COPY packages/server/src packages/server/src
COPY --from=brt-web /app/packages/web/dist packages/web/dist
# Backup and restore (deploy/database.sh), and the owner of the volumes (compose.yaml).
COPY deploy/database.ts deploy/volume-owner.sh deploy/
# A new named volume takes the owner of this directory, so the non-root user can write the database
# and the token file of the local worker (compose.yaml).
# The server has an id of its own. Accounts of a host are not given one above 60000, it is not the id of the worker,
# and it is below 65536, so it also fits a user namespace. deploy/volume-owner.sh has the same number.
RUN groupadd --gid 61000 brt \
    && useradd --no-log-init --uid 61000 --gid 61000 --create-home --shell /usr/sbin/nologin brt \
    && mkdir /data /enrol && chown brt:brt /data /enrol # brt-image
USER 61000:61000
EXPOSE 7400
CMD ["node", "packages/server/src/main.ts"]
