# syntax=docker/dockerfile:1.7-labs
# The Node base is pinned by digest (here and in the stages below), matching
# `src/devops/pruner/Dockerfile`, so the server and pruner images share base
# layers and Node upgrades are deliberate. Update all of them together.
FROM node:26-trixie-slim@sha256:e4db4c914bf8ad241bd24804fc25d272d89bad97e68cdc8a1414862790a02c39
# `python3` is only for node-gyp: `npm ci` (npm 11) runs better-sqlite3's
# implicit `node-gyp rebuild` despite its `"gypfile": false`. With the package's
# prebuilt binary present, that rebuild compiles nothing, but node-gyp needs
# Python to evaluate binding.gyp at all. This stage isn't shipped.
RUN apt-get update && apt-get install -y git curl build-essential python3 && mkdir -p /morcus/node_modules && mkdir -p /morcus/build
# Point node-gyp at the base image's own Node headers (/usr/local/include/node)
# rather than downloading them from nodejs.org on every build.
ENV npm_config_nodedir=/usr/local
WORKDIR /morcus
# We automatically load a .env file in node commands for the purposes
# of local development, so just create one so that we don't need to make separate
# commands.
RUN touch .env
COPY --chown=node:node ./ ./
RUN chown -R node:node /morcus

USER node
RUN npm ci
# `.git` is excluded by `.dockerignore`, so `write_source_version.ts` reads
# the commit hash from `SOURCE_VERSION` instead of running `git rev-parse`.
ARG SOURCE_VERSION=local-docker-build
ENV SOURCE_VERSION=$SOURCE_VERSION
# Optional override for `prod_build_steps.ts` worker concurrency in CI.
ARG BUILD_CONCURRENCY=
ENV BUILD_CONCURRENCY=$BUILD_CONCURRENCY
RUN npm run build

FROM node:26-trixie-slim@sha256:e4db4c914bf8ad241bd24804fc25d272d89bad97e68cdc8a1414862790a02c39
WORKDIR /morcus
COPY --from=0 /morcus/public public
COPY --from=0 /morcus/build build
COPY --from=0 /morcus/package.json package.json
COPY --from=0 /morcus/morceus-data morceus-data
COPY --from=0 /morcus/src/morceus src/morceus
# Move each large generated data directory into its own tree under `/layers`,
# laid out with its final path (e.g. `/layers/corpus/morcus/build/corpus`), so
# that each can be copied into the final image as a separate layer.
RUN for d in dbs corpus library_processed morceus; do \
      mkdir -p "/layers/$d/morcus/build" && mv "build/$d" "/layers/$d/morcus/build/"; \
    done
RUN chown -R node:node /morcus
# Normalise mtimes (including on the `morcus` and `build` parent directories)
# so that a layer's bytes depend only on the file contents.
RUN find /layers/ -exec touch -h -amt 200001010000.00 {} +

FROM node:26-trixie-slim@sha256:e4db4c914bf8ad241bd24804fc25d272d89bad97e68cdc8a1414862790a02c39
# Each data directory gets its own layer. With `--link`, a layer doesn't depend
# on the layers below it, and with normalised mtimes it's byte-identical (so
# reused by the registry and on `docker pull`) whenever its contents are.
# A typical code-only change then only re-downloads the small final layer.
#
# These are copied to `/` rather than to their final directories: copying into
# a directory that doesn't exist yet makes Docker create it with a fresh mtime,
# which changes the layer's digest on every build. Each tree already contains
# its parent directories (with normalised mtimes) instead.
COPY --chown=node:node --from=1 --link /layers/dbs/ /
COPY --chown=node:node --from=1 --link /layers/corpus/ /
COPY --chown=node:node --from=1 --link /layers/library_processed/ /
COPY --chown=node:node --from=1 --link /layers/morceus/ /
# Code, the client bundle, and the small per-build files (e.g. the commit ID),
# which change on every build.
COPY --chown=node:node --from=1 /morcus /morcus
WORKDIR /morcus
ENV PORT=5757 NODE_ENV=production
USER node
EXPOSE 5757
# Exec form, so node is PID 1 and receives SIGTERM / SIGINT from `docker stop`
# directly, letting it run its graceful shutdown in `start_server.ts`.
CMD ["node", "build/server.js"]
