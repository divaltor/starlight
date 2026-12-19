# syntax=docker/dockerfile:1

FROM oven/bun:1.5.0-alpine AS base

WORKDIR /code

ENV NODE_ENV=production

# For Prisma and build dependencies
RUN apk add --no-cache openssl zlib

COPY package.json bun.lock ./
COPY patches ./patches
COPY apps/web/package.json ./apps/web/package.json
COPY apps/server/package.json ./apps/server/package.json
COPY packages/api/package.json ./packages/api/package.json
COPY packages/utils/package.json ./packages/utils/package.json
COPY packages/crypto/package.json ./packages/crypto/package.json

RUN bun install --ignore-scripts

COPY . .

RUN bun run --cwd packages/utils db:generate && bun run --cwd apps/web build

# AOT-compile the Nitro server into one executable with the public assets embedded.
# It has to be built on the platform it runs on, so it is compiled in this musl stage.
WORKDIR /code/apps/web
RUN bun compile ./.output/server/index.mjs --asset .output/public --outfile /web-server

# The executable carries its own runtime, so the image needs no Bun, only the base OS
FROM alpine:3.24.4 AS runtime

ENV NODE_ENV=production

# Shared libraries for the executable (libstdc++, libgcc) and Prisma
COPY --from=base /usr/lib /usr/lib

# No shell is needed at runtime; remove busybox to cut its CVEs
RUN sed -i '/^P:busybox$/,/^$/d' /lib/apk/db/installed && rm -f /bin/busybox /usr/sbin/sh

COPY --from=base /web-server /web-server

CMD ["/web-server"]
