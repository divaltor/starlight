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

# Compile the Nitro server into one executable; public assets are inlined by Nitro (serveStatic: "inline").
# --no-aot keeps Bun's JIT: AOT starts faster but serves ~25% fewer requests once warm,
# because the bundled JS gives the compiler too few object shapes to work with.
WORKDIR /code/apps/web
RUN bun compile --no-aot ./.output/server/index.mjs --outfile /web-server

# The executable carries its own runtime, so the image needs no Bun, only the base OS
FROM alpine:3.24.4 AS runtime

ENV NODE_ENV=production

# Shared libraries for the executable (libstdc++, libgcc) and Prisma
COPY --from=base /usr/lib /usr/lib

# No shell is needed at runtime; remove busybox to cut its CVEs
RUN sed -i '/^P:busybox$/,/^$/d' /lib/apk/db/installed && rm -f /bin/busybox /usr/sbin/sh

COPY --from=base /web-server /web-server

CMD ["/web-server"]
