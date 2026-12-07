# syntax=docker/dockerfile:1.7-labs
# The Node base is pinned by digest (here and in the stages below), matching
# `src/devops/pruner/Dockerfile`, so the server and pruner images share base
# layers and Node upgrades are deliberate. Update all of them together.
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS deps
# `python3` is only for node-gyp: `npm ci` (npm 11) runs better-sqlite3's
# implicit `node-gyp rebuild` despite its `"gypfile": false`. With the package's
# prebuilt binary present, that rebuild compiles nothing, but node-gyp needs
# Python to evaluate binding.gyp at all.
# `--no-install-recommends` and `rm -rf /var/lib/apt/lists/*` keep this cached
# `deps` layer small (faster cache upload/pull); `ca-certificates` is listed
# explicitly because `--no-install-recommends` drops it from `curl`'s
# recommended packages, and `sh.rustup.rs` needs it for TLS verification.
# This stage isn't shipped.
RUN apt-get update \
  && apt-get install -y --no-install-recommends git curl build-essential python3 ca-certificates \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /morcus/node_modules /morcus/build \
  && chown -R node:node /morcus
# Point node-gyp at the base image's own Node headers (/usr/local/include/node)
# rather than downloading them from nodejs.org on every build.
ENV npm_config_nodedir=/usr/local
WORKDIR /morcus

USER node
# Layer 1: Pinned Rust toolchain and nj-cli, installed before copying any repo
# files so BuildKit caches them deterministically across builds.
ENV PATH="/home/node/.cargo/bin:${PATH}"
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y --profile minimal --default-toolchain 1.98.1 \
  && cargo install --locked --version 0.4.4 nj-cli

# Layer 2: Node dependencies (invalidated only when .npmrc or package*.json changes).
COPY --chown=node:node .npmrc package.json package-lock.json ./
RUN npm ci

# Layer 3: Rust native bindings (invalidated only when Rust sources or Cargo lock change).
COPY --chown=node:node Cargo.toml Cargo.lock build.rs lib.rs ./
COPY --chown=node:node corpus_rust/ corpus_rust/
COPY --chown=node:node morceus_rust/ morceus_rust/
RUN nj-cli build --release -o build/corpus-rust-bindings && rm -rf target

FROM deps AS builder
# Layer 4: Application source and data/asset build.
# We automatically load a .env file in node commands for the purposes
# of local development, so just create one so that we don't need to make separate
# commands.
RUN touch .env
COPY --chown=node:node ./ ./
# `.git` is excluded by `.dockerignore`, so `write_source_version.ts` reads
# the commit hash from `SOURCE_VERSION` instead of running `git rev-parse`.
ARG SOURCE_VERSION=local-docker-build
ENV SOURCE_VERSION=$SOURCE_VERSION
# Optional override for `prod_build_steps.ts` worker concurrency in CI.
ARG BUILD_CONCURRENCY=
ENV BUILD_CONCURRENCY=$BUILD_CONCURRENCY
RUN npm run build:app

FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS layers
WORKDIR /morcus
COPY --from=builder /morcus/public public
COPY --from=builder /morcus/build build
COPY --from=builder /morcus/package.json package.json
COPY --from=builder /morcus/morceus-data morceus-data
COPY --from=builder /morcus/src/morceus src/morceus
# Move each large generated data directory into its own tree under `/layers`,
# laid out with its final path (e.g. `/layers/corpus/morcus/build/corpus`), so
# that each can be copied into the final image as a separate layer.
RUN for d in dbs corpus library_processed morceus; do \
      mkdir -p "/layers/$d/morcus/build" && mv "build/$d" "/layers/$d/morcus/build/"; \
    done
# Chown the staged trees here (where `/etc/passwd` exists) so the `--link`
# copies below preserve `node:node` without passing named `--chown` to `--link`
# (which fails under BuildKit's `docker-container` driver with `invalid user index -1`).
RUN chown -R node:node /morcus /layers/*/morcus
# Normalise mtimes (including on the `morcus` and `build` parent directories)
# so that a layer's bytes depend only on the file contents.
RUN find /layers/ -exec touch -h -amt 200001010000.00 {} +

FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389
# Each data directory gets its own layer. With `--link`, a layer doesn't depend
# on the layers below it, and with normalised mtimes it's byte-identical (so
# reused by the registry and on `docker pull`) whenever its contents are.
# A typical code-only change then only re-downloads the small final layer.
#
# These are copied to `/` rather than to their final directories: copying into
# a directory that doesn't exist yet makes Docker create it with a fresh mtime,
# which changes the layer's digest on every build. Each tree already contains
# its parent directories (with normalised mtimes) instead.
COPY --from=layers --link /layers/dbs/ /
COPY --from=layers --link /layers/corpus/ /
COPY --from=layers --link /layers/library_processed/ /
COPY --from=layers --link /layers/morceus/ /
# Code, the client bundle, and the small per-build files (e.g. the commit ID),
# which change on every build.
COPY --chown=node:node --from=layers /morcus /morcus
WORKDIR /morcus
ENV PORT=5757 NODE_ENV=production
USER node
EXPOSE 5757
# Exec form, so node is PID 1 and receives SIGTERM / SIGINT from `docker stop`
# directly, letting it run its graceful shutdown in `start_server.ts`.
CMD ["node", "build/server.js"]
