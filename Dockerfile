# syntax=docker/dockerfile:1.27.1@sha256:4edf897a3ffa55b89f906fc8cc78afdb3f1834cc9c7083565e611a8a7d5fe99e
# The frontend that reads this file, pinned like the images below: it decides
# how every step builds. Refresh with
# `docker buildx imagetools inspect docker/dockerfile:1`.
#
# Modeled on raccoon-vtt's Dockerfile at commit d2768be0, with the same
# pinned frontend and base image.

# The base is pinned by digest as well as by tag, so a rebuild a year from now
# gets this runtime rather than whatever `24-trixie-slim` has moved to. The
# cost is that base image patches no longer arrive on their own: this line is
# something to bump on purpose. Refresh it with
#
#   docker buildx imagetools inspect node:24-trixie-slim
#
# and rebuild. The digest names the multi-platform index, so it resolves on
# both linux/amd64 (a typical server) and linux/arm64 (a Mac).
ARG NODE_IMAGE=node:24-trixie-slim@sha256:173f125896c3b47ddf056734c7ea789d04595a6a08769a8f78e0df642781fb66

# ---------------------------------------------------------------- deps
# Every dependency, for the Vite build.
#
# pnpm comes from corepack, at the version package.json's `packageManager`
# field names, so the image installs with the same pnpm as a laptop. Only the
# two install stages have it. The runtime image has no package manager at all.
#
# This stage and the next run on the builder's own platform even when the
# image targets another one: the client bundle is the same bytes on every
# CPU, and running Vite under emulation would only make a cross build slow.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable pnpm
RUN --mount=type=cache,id=hoard-pnpm-store,target=/pnpm/store,sharing=locked \
    pnpm install --frozen-lockfile --store-dir /pnpm/store

# --------------------------------------------------------------- build
# The SPA into dist/.
FROM deps AS build
COPY vite.config.ts ./
COPY client ./client
COPY shared ./shared
COPY core ./core
COPY public ./public
# vite.config.ts puts CREDITS.md in dist/, so the image carries the notices.
COPY CREDITS.md ./
RUN pnpm build

# ----------------------------------------------------------- prod-deps
# Production dependencies only, in a clean stage that sees nothing but
# package.json and the lockfile. This stage runs on the target platform, so
# any package with a native binary installs the one for the image's CPU.
#
# pnpm's own records of the install are deleted: they hold the time it ran,
# which would make each build's node_modules differ, and nothing in the
# runtime image reads them.
FROM ${NODE_IMAGE} AS prod-deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN corepack enable pnpm
RUN --mount=type=cache,id=hoard-pnpm-store,target=/pnpm/store,sharing=locked \
    pnpm install --prod --frozen-lockfile --store-dir /pnpm/store \
 && rm -f node_modules/.modules.yaml node_modules/.pnpm-workspace-state-v1.json

# ------------------------------------------------------------- runtime
FROM ${NODE_IMAGE} AS runtime
WORKDIR /app

# Configuration that is the same for every deployment, so baking it in is
# fine. No secret is ever an ARG or an ENV here: both are recorded in the
# image and come back out of `docker history` and `docker inspect` for anyone
# who can pull it. DATABASE_URL and SECRET_KEY arrive at run time from the
# compose file.
#
# NODE_ENV=production makes the server refuse to start without an https
# PUBLIC_ORIGIN, both egress proxies and SECRET_KEY, so an image run by hand
# with nothing set fails loudly instead of serving with development settings.
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000

# npm, npx, yarn and corepack ship with the base image. This one runs a
# single `node` command and needs none of them, and a package installer next
# to the app is the first thing anyone with code execution reaches for.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
           /opt/yarn-v* /usr/local/bin/yarn /usr/local/bin/yarnpkg

# Copied without --chown, so the app's own files are owned by root and read
# only to the `node` user. The server has no reason to rewrite its code, its
# schema or its static files, and a compromised one should not be able to.
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./
COPY server ./server
COPY shared ./shared
COPY core ./core
COPY db ./db
COPY --from=build /app/dist ./dist

# The image volume's mount point, owned by `node` before `USER node`, so a
# new named volume starts writable by the server and by nothing else
# (docs/design/m4b-images.md, section 10). The server makes `campaigns/`,
# `tmp/` and `trash/` inside it and refuses to start when it cannot write it.
RUN mkdir -p /data/images && chown node:node /data/images && chmod 700 /data/images
ENV IMAGE_DIR=/data/images

USER node
EXPOSE 3000

# /healthz answers 200 while the server runs and the database answers, and
# 503 when the database does not, so `docker compose ps` shows the stack
# unhealthy for as long as the app cannot reach its data. Node's own fetch,
# because the image has no curl or wget.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# What a registry shows for the published image. The release workflow will
# pass VERSION, REVISION and SOURCE_URL, so no file here names the
# repository. Last in the stage, because a changed build argument would
# otherwise rebuild every layer after it. The defaults mark a local build.
ARG VERSION=dev
ARG REVISION=unknown
ARG SOURCE_URL=
LABEL org.opencontainers.image.title="raccoon-hoard" \
      org.opencontainers.image.description="A self-hosted campaign notebook for D&D groups" \
      org.opencontainers.image.source="${SOURCE_URL}" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"

# The server's .ts files run directly through Node's type stripping. There is
# no server build step.
#
# The heap's limit is set here rather than left to V8's guess from the
# container: live editing budgets its memory against 704 MiB of old space
# and a young generation pinned at 16 MiB a semi-space, 752 MiB of heap in
# all, which the budgets keep it under, so V8's own limit, which ends the
# whole process, is never met (docs/design/m5-coediting.md, section 7,
# The heap, and Appendix F). In the command, not NODE_OPTIONS, so the image
# decoder's child and the health check keep Node's defaults.
CMD ["node", "--max-old-space-size=704", "--max-semi-space-size=16", "server/main.ts"]
