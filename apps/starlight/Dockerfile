# syntax=docker/dockerfile:1

FROM oven/bun:1.5.0-alpine AS base

WORKDIR /code

ENV NODE_ENV=production

RUN apk add --no-cache openssl zlib

COPY package.json bun.lock ./
COPY patches ./patches
COPY apps/server/package.json ./apps/server/package.json
COPY apps/starlight/package.json ./apps/starlight/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/api/package.json ./packages/api/package.json
COPY packages/utils/package.json ./packages/utils/package.json
COPY packages/crypto/package.json ./packages/crypto/package.json

# Dev dependencies are installed too: bun compile type checks the program, which needs @types/bun
RUN bun install --ignore-scripts --filter @starlight/bot

COPY . .

RUN bun run --cwd packages/utils db:generate && bun run --cwd apps/starlight compile

FROM oven/bun:1.5.0-alpine AS runtime

WORKDIR /code

ENV NODE_ENV=production

# Shared libraries for native modules
COPY --from=base /usr/lib /usr/lib

# The AOT executable embeds the program, its dependencies and their native addons
COPY --from=base /code/apps/starlight/dist/bot ./bot

CMD ["./bot"]
