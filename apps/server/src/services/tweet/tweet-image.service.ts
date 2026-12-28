import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Duration, Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import {
  findEmbeddableVideos,
  renderTweetCards,
  renderTweetImage,
  renderTweetVideoThemes,
  SCALE_FACTOR,
} from "@/services/render";
import type { RenderedTweetOutput, RenderResult, RenderVideoResult, TweetData } from "@/services/render";
import { LAYOUT } from "@/services/render/layout";
import type { FxEmbedMosaicPhoto, FxEmbedTweet, FxEmbedVideo } from "@/services/fxembed/types";
import { Telegraph } from "@/services/telegraph";
import { TwitterApi } from "@/services/twitter-api";
import { downloadVideoFromUrl } from "@/services/video";
import { s3 } from "@/storage";

export type Theme = "light" | "dark";

export type TweetCardsVariant = Theme | `${Theme}-no-chain`;

export const TWEET_IMAGE_CACHE_PREFIX = "tweets/v4";
const IMAGE_JPEG_CONTENT_TYPE = "image/jpeg";
const TWEET_IMAGE_TRANSLATION_LANGUAGE = "en";
const MOSAIC_METADATA_TIMEOUT_MS = 5000;
const VIDEO_SLOT_WIDTH = (LAYOUT.WIDTH - LAYOUT.PADDING * 2) * SCALE_FACTOR;
const VIDEO_DIMENSION_RE = /\/(?<width>\d+)x\d+\//u;

const TweetVideoMetaSchema = Schema.fromJsonString(
  Schema.Struct({
    duration: Schema.Number,
    height: Schema.Number,
    sizeBytes: Schema.Number,
    width: Schema.Number,
  }),
);

const TweetCardsManifestSchema = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({
      height: Schema.Number,
      kind: Schema.Literal("single"),
      tier: Schema.Literals([1, 2]),
      width: Schema.Number,
    }),
    Schema.Struct({
      kind: Schema.Literal("paginated"),
      pages: Schema.Array(
        Schema.Struct({
          height: Schema.Number,
          width: Schema.Number,
        }),
      ),
    }),
    Schema.Struct({
      charCount: Schema.Number,
      height: Schema.Number,
      kind: Schema.Literal("hero"),
      readerUrl: Schema.String,
      readMinutes: Schema.Number,
      width: Schema.Number,
    }),
  ]),
);

export type TweetCardsResult =
  | {
      card: RenderResult;
      kind: "single";
      tier: 1 | 2;
    }
  | {
      kind: "paginated";
      pages: RenderResult[];
      tier: 3;
    }
  | {
      card: RenderResult;
      charCount: number;
      kind: "hero";
      readerUrl: string;
      readMinutes: number;
      tier: 4;
    };

export function tweetSingleS3Path(tweetId: string, variant: TweetCardsVariant): string {
  return `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${variant}.jpg`;
}

export function tweetPageS3Path(tweetId: string, variant: TweetCardsVariant, pageIndex: number): string {
  return `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${variant}-p${pageIndex}.jpg`;
}

export function tweetHeroS3Path(tweetId: string, variant: TweetCardsVariant): string {
  return `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${variant}-hero.jpg`;
}

function tweetCardsManifestS3Path(tweetId: string, variant: TweetCardsVariant): string {
  return `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${variant}-cards.json`;
}

export interface CachedTweetVideoMeta {
  duration: number;
  height: number;
  mp4Path: string;
  sizeBytes: number;
  thumbnailPath: string;
  width: number;
}

export function selectBestVideoUrl(video: FxEmbedVideo, targetWidth = VIDEO_SLOT_WIDTH): string {
  const mp4Formats = (video.formats ?? []).filter(
    (format) => format.container === "mp4" || /\.mp4(?:\?|$)/iu.test(format.url),
  );

  if (mp4Formats.length === 0) {
    return video.url;
  }

  const sized = mp4Formats
    .map((format) => {
      const width = Number(VIDEO_DIMENSION_RE.exec(format.url)?.groups?.width);

      return Number.isFinite(width) && width > 0 ? { format, width } : null;
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .toSorted((left, right) => left.width - right.width);

  if (sized.length > 0) {
    const fitting = sized.find((entry) => entry.width >= targetWidth);

    return (fitting ?? sized.at(-1))!.format.url;
  }

  const byBitrate = mp4Formats.toSorted((left, right) => (right.bitrate ?? 0) - (left.bitrate ?? 0));

  return byBitrate[0]?.url ?? video.url;
}

export class TweetMediaError extends Schema.TaggedError<TweetMediaError>()("TweetMediaError", {
  cause: Schema.optional(Schema.Defect()),
  message: Schema.String,
}) {}

const getMosaicDimensions = Effect.fn("getMosaicDimensions")(function* getMosaicDimensions(mosaic: FxEmbedMosaicPhoto) {
  const hasWidth = (mosaic.width ?? 0) !== 0 && !Number.isNaN(mosaic.width);
  const hasHeight = (mosaic.height ?? 0) !== 0 && !Number.isNaN(mosaic.height);

  if (hasWidth && hasHeight) {
    return { width: mosaic.width!, height: mosaic.height! };
  }

  return yield* HttpClient.get(mosaic.formats.jpeg).pipe(
    Effect.flatMap(HttpClientResponse.filterStatusOk),
    Effect.flatMap((response) => response.arrayBuffer),
    // Covers the body read too, so a stalled CDN stream cannot hang the render.
    Effect.timeout(Duration.millis(MOSAIC_METADATA_TIMEOUT_MS)),
    Effect.flatMap((buffer) =>
      Effect.tryPromise({
        try: async () => await new Bun.Image(Buffer.from(buffer)).metadata(),
        catch: (cause) => new TweetMediaError({ cause, message: "Failed to read mosaic dimensions" }),
      }),
    ),
    Effect.flatMap((metadata) =>
      metadata.width && metadata.height
        ? Effect.succeed({ width: metadata.width, height: metadata.height })
        : Effect.fail(new TweetMediaError({ message: "Missing mosaic metadata" })),
    ),
    Effect.tapError((error) =>
      Effect.logWarning("Failed to read mosaic dimensions", {
        error,
        url: mosaic.formats.jpeg,
      }),
    ),
    Effect.orElseSucceed(() => ({ width: 1200, height: 900 })),
  );
});

const mapMediaData = Effect.fn("mapMediaData")(function* mapMediaData(media: FxEmbedTweet["media"]) {
  if (!media) {
    return null;
  }

  let mosaic: NonNullable<TweetData["media"]>["mosaic"];

  if (media.mosaic) {
    const dimensions = yield* getMosaicDimensions(media.mosaic);
    mosaic = {
      url: media.mosaic.url ?? media.mosaic.formats.jpeg,
      width: dimensions.width,
      height: dimensions.height,
      formats: media.mosaic.formats,
    };
  }

  return {
    mosaic,
    photos: media.photos?.map((p) => ({ url: p.url, width: p.width, height: p.height })),
    videos: media.videos?.map((v) => ({
      height: v.height,
      thumbnailUrl: v.thumbnail_url,
      type: v.type,
      url: selectBestVideoUrl(v),
      width: v.width,
    })),
  } satisfies TweetData["media"];
});

const MAX_QUOTE_DEPTH = 2;

function buildTweetData(
  tweet: FxEmbedTweet,
  replyingTo?: string,
  quoteDepth = 0,
): Effect.Effect<TweetData, never, HttpClient.HttpClient> {
  return Effect.gen(function* () {
    const media = yield* mapMediaData(tweet.media);
    const translation = tweet.translation?.source_lang === "ru" ? null : tweet.translation;

    const quote =
      tweet.quote && quoteDepth < MAX_QUOTE_DEPTH
        ? yield* buildTweetData(tweet.quote, undefined, quoteDepth + 1)
        : null;

    const text = tweet.stripLinkCardUrl(translation?.text ?? tweet.text);

    return {
      authorName: tweet.author.name,
      authorUsername: tweet.author.screen_name,
      authorAvatarUrl: tweet.author.avatar_url,
      card: tweet.getLinkCard(),
      text:
        replyingTo !== undefined && replyingTo !== ""
          ? text.replace(new RegExp(`^@${replyingTo}\\s*`, "iu"), "").trim()
          : text,
      createdAt: new Date(tweet.created_timestamp * 1000),
      media,
      article: tweet.article?.toArticleData() ?? null,
      likes: tweet.likes,
      retweets: tweet.retweets,
      replies: tweet.replies,
      translation: translation?.toTranslationData() ?? null,
      quote,
    } satisfies TweetData;
  });
}

// FxTwitter only returns 1 level of quote per request; 1 bounded follow-up hydrates Level 3.
const fetchNestedQuote = Effect.fn("fetchNestedQuote")(function* fetchNestedQuote(quoteId: string) {
  const twitterApi = yield* TwitterApi.Service;

  const quotedTweet = yield* twitterApi.getFxTweet(quoteId, TWEET_IMAGE_TRANSLATION_LANGUAGE).pipe(
    Effect.tapError((error) => Effect.logDebug("Failed to fetch nested quote", { error, quoteId })),
    Effect.orElseSucceed(() => null),
  );

  if (!quotedTweet?.quote) {
    return null;
  }

  return yield* buildTweetData(quotedTweet.quote, undefined, MAX_QUOTE_DEPTH);
});

const MAX_REPLY_CHAIN_DEPTH = 3;

interface ReplyChainResult {
  chain: TweetData[];
  hasMore: boolean;
}

function fetchReplyChain(
  tweetId: string,
  depth = 0,
  childReplyingTo?: string,
): Effect.Effect<ReplyChainResult, TwitterApi.TwitterApiError, HttpClient.HttpClient | TwitterApi.Service> {
  return Effect.gen(function* () {
    if (depth >= MAX_REPLY_CHAIN_DEPTH) {
      return { chain: [], hasMore: true };
    }

    const twitterApi = yield* TwitterApi.Service;
    const tweet = yield* twitterApi.getFxTweet(tweetId, TWEET_IMAGE_TRANSLATION_LANGUAGE);

    if (!tweet) {
      return { chain: [], hasMore: false };
    }

    const tweetData = yield* buildTweetData(tweet, childReplyingTo);

    if (
      tweet.replying_to_status !== undefined &&
      tweet.replying_to_status !== null &&
      tweet.replying_to_status !== ""
    ) {
      const parentResult = yield* fetchReplyChain(tweet.replying_to_status, depth + 1, tweet.replying_to ?? undefined);

      return {
        chain: [...parentResult.chain, tweetData],
        hasMore: parentResult.hasMore,
      };
    }

    return { chain: [tweetData], hasMore: false };
  });
}

export const prepareTweetData = Effect.fn("prepareTweetData")(function* prepareTweetData(
  tweetId: string,
  fetchedTweet?: FxEmbedTweet,
) {
  const twitterApi = yield* TwitterApi.Service;
  const tweet = fetchedTweet ?? (yield* twitterApi.getFxTweet(tweetId, TWEET_IMAGE_TRANSLATION_LANGUAGE));

  if (!tweet) {
    yield* Effect.logWarning("Could not fetch tweet", { tweetId });

    return yield* new TweetMediaError({ message: "Tweet not found" });
  }

  const replyParentId =
    tweet.replying_to_status !== undefined && tweet.replying_to_status !== null && tweet.replying_to_status !== ""
      ? tweet.replying_to_status
      : null;

  const outerQuoteId = tweet.quote != null && tweet.quote.quote == null ? tweet.quote.id : "";
  const nestedQuoteId = outerQuoteId !== "" && outerQuoteId !== tweet.id ? outerQuoteId : null;

  const [chainResult, nestedQuote] = yield* Effect.all(
    [
      replyParentId === null ? Effect.succeed({ chain: [], hasMore: false }) : fetchReplyChain(replyParentId),
      nestedQuoteId === null ? Effect.succeed(null) : fetchNestedQuote(nestedQuoteId),
    ],
    { concurrency: "unbounded" },
  );

  const base = yield* buildTweetData(
    tweet,
    chainResult.chain.length > 0 ? (tweet.replying_to ?? undefined) : undefined,
  );

  return {
    ...base,
    quote: base.quote && nestedQuote ? { ...base.quote, quote: nestedQuote } : base.quote,
    replyChain: chainResult.chain,
    hasMoreInChain: chainResult.hasMore,
  } satisfies TweetData;
});

async function readCachedTweetCardsFromS3(
  tweetId: string,
  variant: TweetCardsVariant,
): Promise<TweetCardsResult | null> {
  const manifestFile = s3.file(tweetCardsManifestS3Path(tweetId, variant));

  if (!(await manifestFile.exists())) {
    return null;
  }

  const decoded = Schema.decodeOption(TweetCardsManifestSchema)(await manifestFile.text());

  if (Option.isNone(decoded)) {
    return null;
  }

  const manifest = decoded.value;

  if (manifest.kind === "single") {
    const file = s3.file(tweetSingleS3Path(tweetId, variant));

    if (!(await file.exists())) {
      return null;
    }

    return {
      card: {
        buffer: Buffer.from(await file.arrayBuffer()),
        failedUrls: [],
        height: manifest.height,
        width: manifest.width,
      },
      kind: "single",
      tier: manifest.tier,
    };
  }

  if (manifest.kind === "hero") {
    const file = s3.file(tweetHeroS3Path(tweetId, variant));

    if (!(await file.exists())) {
      return null;
    }

    return {
      card: {
        buffer: Buffer.from(await file.arrayBuffer()),
        failedUrls: [],
        height: manifest.height,
        width: manifest.width,
      },
      charCount: manifest.charCount,
      kind: "hero",
      readerUrl: manifest.readerUrl,
      readMinutes: manifest.readMinutes,
      tier: 4,
    };
  }

  const files = manifest.pages.map((_, index) => s3.file(tweetPageS3Path(tweetId, variant, index)));
  const exists = await Promise.all(files.map(async (file) => await file.exists()));

  if (exists.some((present) => !present)) {
    return null;
  }

  const buffers = await Promise.all(files.map(async (file) => Buffer.from(await file.arrayBuffer())));

  return {
    kind: "paginated",
    pages: manifest.pages.map((page, index) => ({
      buffer: buffers[index]!,
      failedUrls: [],
      height: page.height,
      width: page.width,
    })),
    tier: 3,
  };
}

async function writeTweetCardsToS3(
  tweetId: string,
  variant: TweetCardsVariant,
  result: TweetCardsResult,
): Promise<void> {
  if (result.kind === "single") {
    await s3.write(tweetSingleS3Path(tweetId, variant), result.card.buffer, { type: IMAGE_JPEG_CONTENT_TYPE });
    await s3.write(
      tweetCardsManifestS3Path(tweetId, variant),
      JSON.stringify({
        height: result.card.height,
        kind: "single",
        tier: result.tier,
        width: result.card.width,
      }),
      { type: "application/json" },
    );

    return;
  }

  if (result.kind === "hero") {
    await s3.write(tweetHeroS3Path(tweetId, variant), result.card.buffer, { type: IMAGE_JPEG_CONTENT_TYPE });
    await s3.write(
      tweetCardsManifestS3Path(tweetId, variant),
      JSON.stringify({
        charCount: result.charCount,
        height: result.card.height,
        kind: "hero",
        readerUrl: result.readerUrl,
        readMinutes: result.readMinutes,
        width: result.card.width,
      }),
      { type: "application/json" },
    );

    return;
  }

  await Promise.all(
    result.pages.map(
      async (page, index) =>
        await s3.write(tweetPageS3Path(tweetId, variant, index), page.buffer, { type: IMAGE_JPEG_CONTENT_TYPE }),
    ),
  );

  // Write manifest after all page objects so readers never see an incomplete page set.
  await s3.write(
    tweetCardsManifestS3Path(tweetId, variant),
    JSON.stringify({
      kind: "paginated",
      pages: result.pages.map((page) => ({ height: page.height, width: page.width })),
    }),
    { type: "application/json" },
  );
}

function hasAnyFailedUrls(output: RenderedTweetOutput): boolean {
  if (output.kind === "paginated") {
    return output.pages.some((page) => page.failedUrls.length > 0);
  }

  return output.card.failedUrls.length > 0;
}

export const generateTweetCards = Effect.fn("generateTweetCards")(function* generateTweetCards(
  tweetId: string,
  theme: Theme = "light",
  options?: {
    fetchedTweet?: FxEmbedTweet;
    includeReplyChain?: boolean;
    preparedTweet?: TweetData;
  },
) {
  const variant: TweetCardsVariant = options?.includeReplyChain === false ? `${theme}-no-chain` : theme;

  const cachedResult = yield* Effect.tryPromise({
    try: async () => await readCachedTweetCardsFromS3(tweetId, variant),
    catch: (cause) => new TweetMediaError({ cause, message: "Failed to read cached tweet cards" }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Failed to read cached tweet cards from S3, falling back to render", {
        error,
        tweetId,
        variant,
      }),
    ),
    Effect.orElseSucceed(() => null),
  );

  if (cachedResult) {
    yield* Effect.logDebug("Found cached tweet cards in S3", { kind: cachedResult.kind, tweetId, variant });

    return cachedResult;
  }

  const baseTweetData = options?.preparedTweet ?? (yield* prepareTweetData(tweetId, options?.fetchedTweet));

  const tweetData: TweetData =
    options?.includeReplyChain === false ? { ...baseTweetData, hasMoreInChain: false, replyChain: [] } : baseTweetData;

  const rendered = yield* Effect.tryPromise({
    try: async () => await renderTweetCards(tweetData, theme),
    catch: (cause) => new TweetMediaError({ cause, message: "Failed to render tweet cards" }),
  });

  const result: TweetCardsResult =
    rendered.kind === "hero"
      ? {
          ...rendered,
          readerUrl:
            (yield* Telegraph.Service.use((telegraph) => telegraph.publishTweetPage(tweetId, tweetData))) ??
            `https://x.com/i/status/${tweetId}`,
        }
      : rendered;

  if (hasAnyFailedUrls(rendered)) {
    yield* Effect.logWarning("Skipping S3 write for tweet cards with failed image fetches", {
      kind: result.kind,
      tweetId,
      variant,
    });

    return result;
  }

  yield* Effect.tryPromise({
    try: async () => {
      await writeTweetCardsToS3(tweetId, variant, result);
    },
    catch: (cause) => new TweetMediaError({ cause, message: "Failed to upload rendered tweet cards" }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Failed to upload rendered tweet cards to S3", { error, tweetId, variant }),
    ),
    Effect.ignore,
  );

  return result;
});

export type TweetImageResult = RenderResult;

export const generateTweetImage = Effect.fn("generateTweetImage")(function* generateTweetImage(
  tweetId: string,
  theme: Theme = "light",
  fetchedTweet?: FxEmbedTweet,
) {
  const s3Path = `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${theme}.jpg`;
  const s3File = s3.file(s3Path);

  const cachedResult = yield* Effect.tryPromise({
    try: async () => {
      if (await s3File.exists()) {
        const buffer = Buffer.from(await s3File.arrayBuffer());
        const metadata = await new Bun.Image(buffer).metadata();

        return {
          buffer,
          failedUrls: [],
          width: metadata.width ?? 1100,
          height: metadata.height ?? 1200,
        } satisfies RenderResult;
      }

      return null;
    },
    catch: (cause) => new TweetMediaError({ cause, message: "Failed to read cached tweet image" }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Failed to read cached image from S3, falling back to API", {
        error,
        tweetId,
        theme,
        s3Path,
      }),
    ),
    Effect.orElseSucceed(() => null),
  );

  if (cachedResult) {
    yield* Effect.logDebug("Found cached tweet image in S3", { tweetId, theme, s3Path });

    return cachedResult;
  }

  const tweetData = yield* prepareTweetData(tweetId, fetchedTweet);

  yield* Effect.logDebug("Rendering tweet image", { tweetId, theme });

  const result = yield* Effect.tryPromise({
    try: async () => await renderTweetImage(tweetData, theme),
    catch: (cause) => new TweetMediaError({ cause, message: "Failed to render tweet image" }),
  });

  // A card that lost an image to a transient fetch must not become the
  // cached result: every later theme toggle or lookup would serve the hole.
  if (result.failedUrls.length > 0) {
    yield* Effect.logWarning("Skipping S3 write for tweet image with failed image fetches", {
      failedUrls: result.failedUrls,
      s3Path,
      theme,
      tweetId,
    });

    return result;
  }

  const uploaded = yield* Effect.tryPromise({
    try: async () => {
      await s3.write(s3Path, result.buffer, { type: IMAGE_JPEG_CONTENT_TYPE });

      return true;
    },
    catch: (cause) => new TweetMediaError({ cause, message: "Failed to upload rendered tweet image" }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Failed to upload rendered image to S3", {
        error,
        tweetId,
        theme,
        s3Path,
      }),
    ),
    Effect.orElseSucceed(() => false),
  );

  if (uploaded) {
    yield* Effect.logDebug("Uploaded rendered tweet image to S3", { tweetId, theme, s3Path });
  }

  return result;
});

export type TweetVideoResult = RenderVideoResult;

function tweetVideoS3Paths(tweetId: string, theme: Theme) {
  return {
    metaPath: `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${theme}-video.json`,
    mp4Path: `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${theme}.mp4`,
    thumbnailPath: `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${theme}-video-thumb.jpg`,
  };
}

export const readCachedTweetVideoMeta = Effect.fn("readCachedTweetVideoMeta")(function* readCachedTweetVideoMeta(
  tweetId: string,
  theme: Theme,
) {
  const paths = tweetVideoS3Paths(tweetId, theme);
  const metaFile = s3.file(paths.metaPath);

  return yield* Effect.tryPromise({
    try: async () => {
      if (!(await metaFile.exists())) {
        return null;
      }

      const decoded = Schema.decodeOption(TweetVideoMetaSchema)(await metaFile.text());

      if (Option.isNone(decoded)) {
        return null;
      }

      return {
        duration: decoded.value.duration,
        height: decoded.value.height,
        mp4Path: paths.mp4Path,
        sizeBytes: decoded.value.sizeBytes,
        thumbnailPath: paths.thumbnailPath,
        width: decoded.value.width,
      } satisfies CachedTweetVideoMeta;
    },
    catch: (cause) => new TweetMediaError({ cause, message: "Failed to read cached tweet video metadata" }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Failed to read cached tweet video metadata from S3", {
        error,
        metaPath: paths.metaPath,
        theme,
        tweetId,
      }),
    ),
    Effect.orElseSucceed(() => null),
  );
});

async function readCachedTweetVideoFromS3(tweetId: string, theme: Theme): Promise<RenderVideoResult | null> {
  const paths = tweetVideoS3Paths(tweetId, theme);
  const metaFile = s3.file(paths.metaPath);

  if (!(await metaFile.exists())) {
    return null;
  }

  const decoded = Schema.decodeOption(TweetVideoMetaSchema)(await metaFile.text());

  if (Option.isNone(decoded)) {
    return null;
  }

  const mp4File = s3.file(paths.mp4Path);
  const thumbnailFile = s3.file(paths.thumbnailPath);

  if (!(await mp4File.exists()) || !(await thumbnailFile.exists())) {
    return null;
  }

  const [mp4Bytes, thumbnailBytes] = await Promise.all([mp4File.arrayBuffer(), thumbnailFile.arrayBuffer()]);

  return {
    buffer: Buffer.from(mp4Bytes),
    duration: decoded.value.duration,
    failedUrls: [],
    height: decoded.value.height,
    thumbnail: Buffer.from(thumbnailBytes),
    width: decoded.value.width,
  };
}

async function writeTweetVideoToS3(tweetId: string, theme: Theme, result: RenderVideoResult): Promise<void> {
  const paths = tweetVideoS3Paths(tweetId, theme);

  await Promise.all([
    s3.write(paths.mp4Path, result.buffer, { type: "video/mp4" }),
    s3.write(paths.thumbnailPath, result.thumbnail, { type: IMAGE_JPEG_CONTENT_TYPE }),
  ]);

  // Write metadata after the media objects so readers never see a metadata entry for an unuploaded video.
  await s3.write(
    paths.metaPath,
    JSON.stringify({
      duration: result.duration,
      height: result.height,
      sizeBytes: result.buffer.length,
      width: result.width,
    }),
    { type: "application/json" },
  );
}

async function downloadSourceVideo(
  primaryUrl: string,
  fallbackUrl: string | undefined,
  folder: string,
): Promise<string> {
  try {
    const downloaded = await downloadVideoFromUrl(primaryUrl, folder);

    return downloaded.filePath;
  } catch (error) {
    if (fallbackUrl === undefined || fallbackUrl === primaryUrl) {
      throw error;
    }

    const fallback = await downloadVideoFromUrl(fallbackUrl, folder);

    return fallback.filePath;
  }
}

const ALL_THEMES: readonly Theme[] = ["light", "dark"];
const inFlightTweetVideoRenders = new Map<string, Promise<Map<Theme, RenderVideoResult>>>();

function startRenderBothThemes(
  tweetId: string,
  tweetData: TweetData,
  fetchedTweet: FxEmbedTweet | undefined,
): Effect.Effect<Map<Theme, RenderVideoResult>, TweetMediaError> {
  return Effect.gen(function* () {
    const existing = inFlightTweetVideoRenders.get(tweetId);

    if (existing) {
      return yield* Effect.tryPromise({
        try: async () => await existing,
        catch: (cause) => new TweetMediaError({ cause, message: "Failed to render tweet video" }),
      });
    }

    const embeddables = findEmbeddableVideos(tweetData);

    if (embeddables.length === 0) {
      return yield* new TweetMediaError({ message: "Tweet has no video" });
    }

    // Only the main tweet and its quote come with the raw FxEmbed video URL to fall back to.
    const fallbackMedia = new Map([
      [tweetData, fetchedTweet?.media],
      [tweetData.quote, fetchedTweet?.quote?.media],
    ]);

    const renderPromise = (async (): Promise<Map<Theme, RenderVideoResult>> => {
      const tempDir = await mkdtemp(path.join(tmpdir(), "starlight-"));

      try {
        const sources = await Promise.all(
          embeddables.map(async (embeddable) => ({
            ...embeddable,
            path: await downloadSourceVideo(
              embeddable.video.url,
              fallbackMedia.get(embeddable.target)?.videos?.at(0)?.url,
              tempDir,
            ),
          })),
        );

        const videos = await renderTweetVideoThemes(tweetData, sources, ALL_THEMES);

        await Promise.all(
          ALL_THEMES.map(async (theme) => {
            const rendered = videos.get(theme);

            if (!rendered || rendered.failedUrls.length > 0) {
              return;
            }

            try {
              await writeTweetVideoToS3(tweetId, theme, rendered);
            } catch {
              // S3 caching is best-effort; callers still receive the in-memory rendered buffer.
            }
          }),
        );

        return videos;
      } finally {
        await rm(tempDir, { force: true, recursive: true });
      }
    })();

    inFlightTweetVideoRenders.set(tweetId, renderPromise);

    return yield* Effect.tryPromise({
      try: async () => await renderPromise,
      catch: (cause) => new TweetMediaError({ cause, message: "Failed to render tweet video" }),
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          inFlightTweetVideoRenders.delete(tweetId);
        }),
      ),
    );
  });
}

export const generateTweetVideo = Effect.fn("generateTweetVideo")(function* generateTweetVideo(
  tweetId: string,
  theme: Theme = "light",
  fetchedTweet?: FxEmbedTweet,
) {
  const cachedResult = yield* Effect.tryPromise({
    try: async () => await readCachedTweetVideoFromS3(tweetId, theme),
    catch: (cause) => new TweetMediaError({ cause, message: "Failed to read cached tweet video" }),
  }).pipe(
    Effect.tapError((error) =>
      Effect.logWarning("Failed to read cached tweet video from S3, falling back to render", {
        error,
        theme,
        tweetId,
      }),
    ),
    Effect.orElseSucceed(() => null),
  );

  if (cachedResult) {
    yield* Effect.logDebug("Found cached tweet video in S3", { theme, tweetId });

    return cachedResult;
  }

  const tweetData = yield* prepareTweetData(tweetId, fetchedTweet);
  const videos = yield* startRenderBothThemes(tweetId, tweetData, fetchedTweet);
  const result = videos.get(theme);

  if (!result) {
    return yield* new TweetMediaError({ message: `Failed to render tweet video for theme ${theme}` });
  }

  if (result.failedUrls.length > 0) {
    yield* Effect.logWarning("Skipped S3 write for tweet video with failed image fetches", {
      failedUrls: result.failedUrls,
      theme,
      tweetId,
    });
  }

  return result;
});
