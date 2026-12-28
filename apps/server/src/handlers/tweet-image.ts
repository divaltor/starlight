import { extractTweetId, isTwitterUrl } from "@starlight/utils";
import { Schema } from "effect";
import { Composer, GrammyError, InlineKeyboard, InlineQueryResultBuilder, InputFile } from "grammy";
import sharp from "sharp";
import env from "@/env";
import { findEmbeddableVideos, renderTweetImage } from "@/services/render";
import type { RenderResult } from "@/services/render";
import { runtime } from "@/services/runtime";
import {
  generateTweetCards,
  generateTweetVideo,
  prepareTweetData,
  readCachedTweetVideoMeta,
  TWEET_IMAGE_CACHE_PREFIX,
  tweetHeroS3Path,
  tweetPageS3Path,
  tweetSingleS3Path,
} from "@/services/tweet/tweet-image.service";
import type {
  CachedTweetVideoMeta,
  Theme,
  TweetCardsResult,
  TweetCardsVariant,
} from "@/services/tweet/tweet-image.service";
import { TwitterApi } from "@/services/twitter-api";
import { s3 } from "@/storage";
import type { Context } from "@/types";

const composer = new Composer<Context>();
const chats = composer.chatType(["private", "group", "supergroup"]);

const TWEET_NOT_FOUND_MESSAGE = "Tweet not found";
const IMAGE_JPEG_TYPE = "image/jpeg";
const THUMBNAIL_WIDTH = 320;
const TWEET_TRANSLATION_LANGUAGE = "en";
const VIDEO_URL_LIMIT_BYTES = 20 * 1024 * 1024;
const RENDERING_CALLBACK_DATA = "tweet_vid:rendering";
const PAGINATION_NOOP_CALLBACK_DATA = "tweet_pg:noop";
const CHOSEN_INLINE_VIDEO_RE = /^tweet_vid:(?<tweetId>\d+):(?<theme>light|dark)$/u;
const PAGINATION_CALLBACK_RE = /^tweet_pg:(?<tweetId>\d+):(?<variantCode>l|d|ln|dn):(?<page>\d+):(?<total>\d+)$/u;

type VariantCode = "l" | "d" | "ln" | "dn";

const DARK_NO_CHAIN_VARIANT = "dark-no-chain" as const;
const LIGHT_NO_CHAIN_VARIANT = "light-no-chain" as const;

const VARIANT_TO_CODE: Record<TweetCardsVariant, VariantCode> = {
  dark: "d",
  [DARK_NO_CHAIN_VARIANT]: "dn",
  light: "l",
  [LIGHT_NO_CHAIN_VARIANT]: "ln",
};

const CODE_TO_VARIANT: Record<VariantCode, { includeReplyChain: boolean; theme: Theme; variant: TweetCardsVariant }> = {
  d: { includeReplyChain: true, theme: "dark", variant: "dark" },
  dn: { includeReplyChain: false, theme: "dark", variant: DARK_NO_CHAIN_VARIANT },
  l: { includeReplyChain: true, theme: "light", variant: "light" },
  ln: { includeReplyChain: false, theme: "light", variant: LIGHT_NO_CHAIN_VARIANT },
};

const PaginationMatchSchema = Schema.Struct({
  page: Schema.String,
  total: Schema.String,
  tweetId: Schema.String,
  variantCode: Schema.Literals(["l", "d", "ln", "dn"]),
});

function createThemeKeyboard(tweetId: string, currentTheme: Theme, userId: number, readerUrl?: string): InlineKeyboard {
  const nextTheme = currentTheme === "dark" ? "light" : "dark";
  const buttonText = currentTheme === "dark" ? "☀️ Change theme" : "🌙 Change theme";
  const keyboard = new InlineKeyboard();

  if (readerUrl !== undefined) {
    keyboard.url("📖 Read full post", readerUrl).row();
  }

  return keyboard.text(buttonText, `tweet_img:toggle:${tweetId}:${nextTheme}:${userId}`);
}

function createPaginationKeyboard(
  tweetId: string,
  variantCode: VariantCode,
  page: number,
  total: number,
): InlineKeyboard {
  const keyboard = new InlineKeyboard();

  if (page > 0) {
    keyboard.text("◀ Prev", `tweet_pg:${tweetId}:${variantCode}:${page - 1}:${total}`);
  }

  keyboard.text(`${page + 1} / ${total}`, PAGINATION_NOOP_CALLBACK_DATA);

  if (page < total - 1) {
    keyboard.text("Next ▶", `tweet_pg:${tweetId}:${variantCode}:${page + 1}:${total}`);
  }

  return keyboard;
}

function buildCachedInlineVideoCard(
  tweetId: string,
  theme: Theme,
  title: string,
  meta: CachedTweetVideoMeta,
  description: string,
) {
  return InlineQueryResultBuilder.videoMp4(
    `tweet_vid:${tweetId}:${theme}:cached`,
    title,
    `${env.BASE_CDN_URL}/${meta.mp4Path}`,
    `${env.BASE_CDN_URL}/${meta.thumbnailPath}`,
    {
      caption: `https://x.com/i/status/${tweetId}`,
      description,
      video_duration: meta.duration,
      video_height: meta.height,
      video_width: meta.width,
    },
  );
}

composer
  .on("inline_query")
  .filter((ctx) => isTwitterUrl(ctx.inlineQuery.query.trim()))
  .use(async (ctx) => {
    const query = ctx.inlineQuery.query.trim();
    const tweetId = extractTweetId(query);

    ctx.logger.info({ userId: ctx.from.id, query, tweetId }, "Processing inline query for tweet");

    if (tweetId === null || tweetId === "") {
      ctx.logger.debug({ query }, "Failed to extract tweet ID from inline query");
      await ctx.answerInlineQuery([]);

      return;
    }

    try {
      const tweet = await runtime.runPromise(
        TwitterApi.Service.use((twitterApi) => twitterApi.getFxTweet(tweetId, TWEET_TRANSLATION_LANGUAGE)),
      );

      const tweetData = await runtime.runPromise(prepareTweetData(tweetId, tweet ?? undefined));
      const hasVideo = findEmbeddableVideos(tweetData).length > 0;

      if (hasVideo) {
        const [cachedLight, cachedDark] = await Promise.all([
          runtime.runPromise(readCachedTweetVideoMeta(tweetId, "light")),
          runtime.runPromise(readCachedTweetVideoMeta(tweetId, "dark")),
        ]);

        const lightCachedOk = cachedLight !== null && cachedLight.sizeBytes <= VIDEO_URL_LIMIT_BYTES;
        const darkCachedOk = cachedDark !== null && cachedDark.sizeBytes <= VIDEO_URL_LIMIT_BYTES;

        // Telegram can only swap an inline message into a video when it starts as media with a reply_markup,
        // so uncached video tweets send the static card photo with an "In progress..." state and edit in-place on selection.
        const [lightPlaceholder, darkPlaceholder] = await Promise.all([
          lightCachedOk ? null : renderTweetImage(tweetData, "light"),
          darkCachedOk ? null : renderTweetImage(tweetData, "dark"),
        ]);

        const results = await Promise.all([
          lightCachedOk
            ? buildCachedInlineVideoCard(tweetId, "light", "Light theme (video)", cachedLight, tweetData.text)
            : uploadPendingInlineVideoPhoto(tweetId, "light", "Light theme (video)", lightPlaceholder!),
          darkCachedOk
            ? buildCachedInlineVideoCard(tweetId, "dark", "Dark theme (video)", cachedDark, tweetData.text)
            : uploadPendingInlineVideoPhoto(tweetId, "dark", "Dark theme (video)", darkPlaceholder!),
        ]);

        ctx.logger.info(
          { darkCached: darkCachedOk, lightCached: lightCachedOk, tweetId },
          "Generated inline tweet video results",
        );

        await ctx.answerInlineQuery(results);

        return;
      }

      const [lightResult, darkResult] = await Promise.all([
        runtime.runPromise(generateTweetCards(tweetId, "light", { preparedTweet: tweetData })),
        runtime.runPromise(generateTweetCards(tweetId, "dark", { preparedTweet: tweetData })),
      ]);

      const results = await Promise.all([
        uploadInlineCardsResult(tweetId, "light", "Light theme", lightResult),
        uploadInlineCardsResult(tweetId, "dark", "Dark theme", darkResult),
      ]);

      const generatedImages = [summarizeCardsLog("light", lightResult), summarizeCardsLog("dark", darkResult)];

      if ((tweetData.replyChain?.length ?? 0) !== 0) {
        const [lightNoChainResult, darkNoChainResult] = await Promise.all([
          runtime.runPromise(
            generateTweetCards(tweetId, "light", { includeReplyChain: false, preparedTweet: tweetData }),
          ),
          runtime.runPromise(
            generateTweetCards(tweetId, "dark", { includeReplyChain: false, preparedTweet: tweetData }),
          ),
        ]);

        results.push(
          ...(await Promise.all([
            uploadInlineCardsResult(
              tweetId,
              LIGHT_NO_CHAIN_VARIANT,
              "Light theme, without replies",
              lightNoChainResult,
            ),
            uploadInlineCardsResult(tweetId, DARK_NO_CHAIN_VARIANT, "Dark theme, without replies", darkNoChainResult),
          ])),
        );

        generatedImages.push(
          summarizeCardsLog(LIGHT_NO_CHAIN_VARIANT, lightNoChainResult),
          summarizeCardsLog(DARK_NO_CHAIN_VARIANT, darkNoChainResult),
        );
      }

      ctx.logger.info({ generatedImages, tweetId }, "Generated tweet inline results");

      await ctx.answerInlineQuery(results);

      ctx.logger.info({ tweetId }, "Inline query answered successfully");
    } catch (error) {
      ctx.logger.error({ error, tweetId }, "Failed to generate inline tweet images");

      if (error instanceof Error && error.message === TWEET_NOT_FOUND_MESSAGE) {
        await ctx.answerInlineQuery([
          InlineQueryResultBuilder.article(`tweet-not-found:${tweetId}`, TWEET_NOT_FOUND_MESSAGE).text(
            "Could not fetch this tweet. It may be private or deleted.",
          ),
        ]);

        return;
      }

      await ctx.answerInlineQuery([]);
    }
  });

composer.on("chosen_inline_result", async (ctx) => {
  const match = CHOSEN_INLINE_VIDEO_RE.exec(ctx.chosenInlineResult.result_id);

  if (!match?.groups) {
    return;
  }

  const { theme, tweetId } = Schema.decodeUnknownSync(
    Schema.Struct({
      theme: Schema.Literals(["light", "dark"]),
      tweetId: Schema.String,
    }),
  )(match.groups);

  const inlineMessageId = ctx.chosenInlineResult.inline_message_id;

  if (inlineMessageId === undefined || inlineMessageId === "") {
    ctx.logger.warn({ theme, tweetId }, "Missing inline_message_id for chosen inline video result");

    return;
  }

  const caption = `https://x.com/i/status/${tweetId}`;

  try {
    await runtime.runPromise(generateTweetVideo(tweetId, theme));
    const meta = await runtime.runPromise(readCachedTweetVideoMeta(tweetId, theme));

    if (!meta || meta.sizeBytes > VIDEO_URL_LIMIT_BYTES) {
      ctx.logger.warn(
        { sizeBytes: meta?.sizeBytes, theme, tweetId },
        "Rendered inline tweet video unavailable on CDN or over Telegram URL limit",
      );
      await ctx.api.editMessageCaptionInline(inlineMessageId, {
        caption,
        reply_markup: { inline_keyboard: [] },
      });

      return;
    }

    await ctx.api.editMessageMediaInline(inlineMessageId, {
      caption,
      cover: `${env.BASE_CDN_URL}/${meta.thumbnailPath}`,
      duration: meta.duration,
      height: meta.height,
      media: `${env.BASE_CDN_URL}/${meta.mp4Path}`,
      supports_streaming: true,
      type: "video",
      width: meta.width,
    });

    ctx.logger.info({ sizeBytes: meta.sizeBytes, theme, tweetId }, "Updated inline message with rendered tweet video");
  } catch (error) {
    ctx.logger.warn({ error, theme, tweetId }, "Failed to update inline message with rendered tweet video");

    try {
      await ctx.api.editMessageCaptionInline(inlineMessageId, {
        caption,
        reply_markup: { inline_keyboard: [] },
      });
    } catch (cleanupError) {
      ctx.logger.debug({ error: cleanupError, tweetId }, "Failed to clear rendering state on inline message");
    }
  }
});

composer.callbackQuery(RENDERING_CALLBACK_DATA, async (ctx) => {
  await ctx.answerCallbackQuery({ text: "Rendering video, please wait..." });
});

composer.callbackQuery(PAGINATION_NOOP_CALLBACK_DATA, async (ctx) => {
  await ctx.answerCallbackQuery();
});

composer
  .callbackQuery(PAGINATION_CALLBACK_RE)
  .filter((ctx) => ctx.inlineMessageId !== undefined && ctx.inlineMessageId !== "")
  .use(async (ctx) => {
    const parsed = Schema.decodeUnknownSync(PaginationMatchSchema)(
      typeof ctx.match === "string" ? undefined : ctx.match.groups,
    );

    const { includeReplyChain, theme, variant } = CODE_TO_VARIANT[parsed.variantCode];
    const requestedPage = Number(parsed.page);
    const expectedTotal = Number(parsed.total);
    const pagePath = tweetPageS3Path(parsed.tweetId, variant, requestedPage);

    await ctx.answerCallbackQuery();

    let totalPages = expectedTotal;

    if (!(await s3.file(pagePath).exists())) {
      const generated = await runtime.runPromise(generateTweetCards(parsed.tweetId, theme, { includeReplyChain }));

      if (generated.kind !== "paginated" || requestedPage >= generated.pages.length) {
        return;
      }

      totalPages = generated.pages.length;
      await s3.write(pagePath, generated.pages[requestedPage]!.buffer, { type: IMAGE_JPEG_TYPE });
    }

    try {
      await ctx.api.editMessageMediaInline(
        ctx.inlineMessageId!,
        {
          caption: `https://x.com/i/status/${parsed.tweetId}`,
          media: `${env.BASE_CDN_URL}/${pagePath}`,
          type: "photo",
        },
        {
          reply_markup: createPaginationKeyboard(parsed.tweetId, parsed.variantCode, requestedPage, totalPages),
        },
      );
    } catch (error) {
      if (!(error instanceof GrammyError)) {
        throw error;
      }

      ctx.logger.warn({ error, page: requestedPage, tweetId: parsed.tweetId }, "Failed to flip inline tweet page");
    }
  });

composer
  .callbackQuery(PAGINATION_CALLBACK_RE)
  .filter((ctx) => ctx.inlineMessageId === undefined && ctx.chat !== undefined)
  .use(async (ctx) => {
    const parsed = Schema.decodeUnknownSync(PaginationMatchSchema)(
      typeof ctx.match === "string" ? undefined : ctx.match.groups,
    );

    const { includeReplyChain, theme } = CODE_TO_VARIANT[parsed.variantCode];
    const requestedPage = Number(parsed.page);

    await ctx.answerCallbackQuery();

    const generated = await runtime.runPromise(generateTweetCards(parsed.tweetId, theme, { includeReplyChain }));

    if (generated.kind !== "paginated" || requestedPage >= generated.pages.length) {
      return;
    }

    try {
      await ctx.editMessageMedia(
        {
          caption: ctx.msg?.caption,
          media: new InputFile(generated.pages[requestedPage]!.buffer, `tweet-${parsed.tweetId}-p${requestedPage}.jpg`),
          type: "photo",
        },
        {
          reply_markup: createPaginationKeyboard(
            parsed.tweetId,
            parsed.variantCode,
            requestedPage,
            generated.pages.length,
          ),
        },
      );
    } catch (error) {
      if (error instanceof GrammyError) {
        ctx.logger.warn({ error, page: requestedPage, tweetId: parsed.tweetId }, "Failed to flip chat tweet page");
      } else {
        throw error;
      }
    }
  });

async function uploadPendingInlineVideoPhoto(tweetId: string, theme: Theme, title: string, result: RenderResult) {
  const s3Path = `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${theme}.jpg`;
  const thumbnailS3Path = `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${theme}-thumb.jpg`;

  await Promise.all([
    s3.write(s3Path, result.buffer, { type: IMAGE_JPEG_TYPE }),
    sharp(result.buffer)
      .resize({ width: THUMBNAIL_WIDTH })
      .jpeg({ quality: 80 })
      .toBuffer()
      .then(async (thumbnail) => await s3.write(thumbnailS3Path, thumbnail, { type: IMAGE_JPEG_TYPE })),
  ]);

  return InlineQueryResultBuilder.photo(`tweet_vid:${tweetId}:${theme}`, `${env.BASE_CDN_URL}/${s3Path}`, {
    caption: `https://x.com/i/status/${tweetId}`,
    photo_height: result.height,
    photo_width: result.width,
    reply_markup: new InlineKeyboard().text("⏳ Rendering video...", RENDERING_CALLBACK_DATA),
    thumbnail_url: `${env.BASE_CDN_URL}/${thumbnailS3Path}`,
    title,
  });
}

function summarizeCardsLog(variant: TweetCardsVariant, result: TweetCardsResult) {
  if (result.kind === "paginated") {
    return {
      kind: result.kind,
      pageCount: result.pages.length,
      theme: variant,
      tier: result.tier,
    };
  }

  return {
    height: result.card.height,
    kind: result.kind,
    sizeBytes: result.card.buffer.length,
    theme: variant,
    tier: result.tier,
    width: result.card.width,
  };
}

// Telegram Desktop caches inline images by URL; a thumbnail sharing the photo URL let a
// partially downloaded preview show up as the sent photo (gray lower half).
async function writeInlineThumbnail(buffer: Buffer, thumbnailS3Path: string): Promise<void> {
  const thumbnail = await sharp(buffer).resize({ width: THUMBNAIL_WIDTH }).jpeg({ quality: 80 }).toBuffer();
  await s3.write(thumbnailS3Path, thumbnail, { type: IMAGE_JPEG_TYPE });
}

async function uploadInlineCardsResult(
  tweetId: string,
  variant: TweetCardsVariant,
  title: string,
  result: TweetCardsResult,
) {
  if (result.kind === "paginated") {
    const firstPage = result.pages[0]!;
    const firstPagePath = tweetPageS3Path(tweetId, variant, 0);
    const thumbnailS3Path = `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${variant}-p0-thumb.jpg`;

    await Promise.all([
      ...result.pages.map(
        async (page, index) =>
          await s3.write(tweetPageS3Path(tweetId, variant, index), page.buffer, { type: IMAGE_JPEG_TYPE }),
      ),
      writeInlineThumbnail(firstPage.buffer, thumbnailS3Path),
    ]);

    return InlineQueryResultBuilder.photo(`tweet:${tweetId}:${variant}`, `${env.BASE_CDN_URL}/${firstPagePath}`, {
      caption: `https://x.com/i/status/${tweetId}`,
      photo_height: firstPage.height,
      photo_width: firstPage.width,
      reply_markup: createPaginationKeyboard(tweetId, VARIANT_TO_CODE[variant], 0, result.pages.length),
      thumbnail_url: `${env.BASE_CDN_URL}/${thumbnailS3Path}`,
      title: `${title} (${result.pages.length} pages)`,
    });
  }

  if (result.kind === "hero") {
    const heroPath = tweetHeroS3Path(tweetId, variant);
    const thumbnailS3Path = `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${variant}-hero-thumb.jpg`;

    await Promise.all([
      s3.write(heroPath, result.card.buffer, { type: IMAGE_JPEG_TYPE }),
      writeInlineThumbnail(result.card.buffer, thumbnailS3Path),
    ]);

    return InlineQueryResultBuilder.photo(`tweet:${tweetId}:${variant}`, `${env.BASE_CDN_URL}/${heroPath}`, {
      caption: `https://x.com/i/status/${tweetId}`,
      photo_height: result.card.height,
      photo_width: result.card.width,
      reply_markup: new InlineKeyboard().url("📖 Read full post", result.readerUrl),
      thumbnail_url: `${env.BASE_CDN_URL}/${thumbnailS3Path}`,
      title: `${title} (preview + reader)`,
    });
  }

  const s3Path = tweetSingleS3Path(tweetId, variant);
  const thumbnailS3Path = `${TWEET_IMAGE_CACHE_PREFIX}/${tweetId}/${variant}-thumb.jpg`;

  await Promise.all([
    s3.write(s3Path, result.card.buffer, { type: IMAGE_JPEG_TYPE }),
    writeInlineThumbnail(result.card.buffer, thumbnailS3Path),
  ]);

  return InlineQueryResultBuilder.photo(`tweet:${tweetId}:${variant}`, `${env.BASE_CDN_URL}/${s3Path}`, {
    caption: `https://x.com/i/status/${tweetId}`,
    photo_height: result.card.height,
    photo_width: result.card.width,
    thumbnail_url: `${env.BASE_CDN_URL}/${thumbnailS3Path}`,
    title,
  });
}

chats.callbackQuery(/^tweet_img:toggle:(?<tweetId>\d+):(?<theme>light|dark):(?<userId>\d+)$/u, async (ctx) => {
  // The regex callback query route guarantees all named match groups are present
  const { theme, tweetId, userId } = Schema.decodeUnknownSync(
    Schema.Struct({
      theme: Schema.Literals(["light", "dark"]),
      tweetId: Schema.String,
      userId: Schema.String,
    }),
  )(typeof ctx.match === "string" ? undefined : ctx.match.groups);

  const newTheme = theme;
  const ownerId = userId;

  if (ctx.from.id !== Number(ownerId)) {
    await ctx.answerCallbackQuery({
      text: "Only the person who requested this image can change the theme",
      show_alert: true,
    });

    return;
  }

  ctx.logger.info({ userId: ctx.from.id, tweetId, newTheme }, "Processing theme toggle callback");

  await ctx.answerCallbackQuery({
    text: `Generating ${newTheme} theme...`,
  });

  try {
    const result = await runtime.runPromise(generateTweetCards(tweetId, newTheme));
    const card = result.kind === "paginated" ? result.pages[0]! : result.card;
    const readerUrl = result.kind === "hero" ? result.readerUrl : undefined;

    ctx.logger.debug({ kind: result.kind, tweetId, newTheme }, "Theme toggle image generated");

    await ctx.editMessageMedia(
      {
        type: "photo",
        media: new InputFile(card.buffer, `tweet-${tweetId}.jpg`),
        caption: ctx.msg?.caption,
      },
      {
        reply_markup: createThemeKeyboard(tweetId, newTheme, ctx.from.id, readerUrl),
      },
    );
  } catch (error) {
    if (error instanceof GrammyError) {
      ctx.logger.warn({ error, tweetId }, "Failed to edit message for theme toggle");
    } else {
      throw error;
    }
  }
});

export default composer;
