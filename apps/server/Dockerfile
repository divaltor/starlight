# syntax=docker/dockerfile:1

FROM oven/bun:1.5.0-alpine AS base

WORKDIR /code

ENV NODE_ENV=production
ENV YOUTUBE_DL_SKIP_DOWNLOAD=true
ENV YOUTUBE_DL_SKIP_PYTHON_CHECK=true

# For Prisma and the standalone yt-dlp download
RUN apk add --no-cache openssl zlib curl

# yt-dlp ships self-contained binaries, so no Python runtime is needed
ARG TARGETARCH
RUN set -eux; \
	arch="${TARGETARCH:-$(uname -m)}"; \
	case "$arch" in \
		arm64|aarch64) ytdlp="yt-dlp_musllinux_aarch64" ;; \
		amd64|x86_64) ytdlp="yt-dlp_musllinux" ;; \
		*) echo "Unsupported architecture: $arch" >&2; exit 1 ;; \
	esac; \
	curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/download/2026.07.04/$ytdlp" -o /usr/local/bin/yt-dlp; \
	chmod +x /usr/local/bin/yt-dlp

COPY package.json bun.lock ./
COPY patches ./patches
COPY apps/server/package.json ./apps/server/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/api/package.json ./packages/api/package.json
COPY packages/utils/package.json ./packages/utils/package.json
COPY packages/crypto/package.json ./packages/crypto/package.json

# Ignore scripts to prevent installation of msgpackr-extract, can't compile it in docker somehow.
# Dev dependencies are installed too: bun compile type checks the program, which needs @types/bun.
RUN bun install --ignore-scripts --filter server

COPY . .

RUN bun run --cwd packages/utils db:generate && bun run --cwd apps/server compile

FROM mwader/static-ffmpeg:9.0 AS ffmpeg

FROM oven/bun:1.5.0-alpine AS runtime

# Fonts load from ./assets relative to the working directory
WORKDIR /code/apps/server

ENV NODE_ENV=production
ENV YOUTUBE_DL_SKIP_DOWNLOAD=true
ENV YOUTUBE_DL_SKIP_PYTHON_CHECK=true
ENV HOME=/root

# Shared libraries for Prisma engines and native modules
COPY --from=base /usr/lib /usr/lib

# Static ffmpeg/ffprobe; the image also carries the fontconfig config and fonts its filters use
COPY --from=ffmpeg /ffmpeg /ffprobe /usr/local/bin/
COPY --from=ffmpeg /etc/fonts /etc/fonts
COPY --from=ffmpeg /usr/share/fonts /usr/share/fonts

COPY --from=base /usr/local/bin/yt-dlp /usr/local/bin/yt-dlp
# The AOT executable embeds the program, its dependencies and their native addons, but on musl not the libvips
# shared library that sharp's addon links against
COPY --from=base /code/node_modules/.bun/@img+sharp-libvips-linuxmusl-*/node_modules/@img/*/lib/libvips-cpp.so.* /usr/lib/
COPY --from=base /code/apps/server/dist/server ./server
COPY --from=base /code/apps/server/assets ./assets

CMD ["./server"]
