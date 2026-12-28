import { expect, test } from "bun:test";
import { Schema } from "effect";
import { Bot } from "grammy";
import { http, HttpResponse } from "msw";
import sharp from "sharp";
import tweetImageHandler from "@/handlers/tweet-image";
import { logger } from "@/logger";
import { runtime } from "@/services/runtime";
import { readCachedTweetVideoMeta } from "@/services/tweet/tweet-image.service";
import { s3 } from "@/storage";
import { TestNetwork } from "@/test-utils/network";
import type { Context } from "@/types";

TestNetwork.install();

// Product rule: /quote command is removed and must not trigger any response.
test("test_ignores_removed_quote_command", async () => {
  const sent: { method: string; payload: unknown }[] = [];
  const testBot = createTestBot(sent);

  await testBot.handleUpdate({
    update_id: 1,
    message: {
      chat: { first_name: "User", id: 1, type: "private" },
      date: 0,
      entities: [{ length: 6, offset: 0, type: "bot_command" }],
      from: { first_name: "User", id: 1, is_bot: false },
      message_id: 1,
      text: "/quote https://x.com/mitchellh/status/2125713695233970521",
    },
  });

  expect(sent).toEqual([]);
});

// Product rule: uncached inline video queries return an "In progress..." photo placeholder with markup
// and edit the inline message in-place into the rendered CDN video when selected (or clear the placeholder on failure).
test.each([{ outcome: "success" as const }, { outcome: "failure" as const }])(
  "test_handles_inline_video_placeholder_and_in_place_edit_on_$outcome",
  async (params) => {
    const tweet = {
      author: { avatar_url: "https://pbs.twimg.com/avatar.jpg", id: "1", name: "Author", screen_name: "author" },
      created_at: "2026-11-26",
      created_timestamp: 1_795_651_800,
      id: "2125713695233970521",
      likes: 10,
      media: {
        videos: [
          {
            height: 720,
            thumbnail_url: "https://pbs.twimg.com/thumb.jpg",
            type: "video",
            url: "https://video.twimg.com/video.mp4",
            width: 1052,
          },
        ],
      },
      replies: 1,
      retweets: 2,
      text: "Video tweet",
      url: "https://x.com/author/status/2125713695233970521",
    };

    const imageJpg = await sharp({ create: { background: "#ffffff", channels: 3, height: 16, width: 16 } })
      .jpeg()
      .toBuffer();

    // A 1-second clip renders for real; bytes ffmpeg cannot decode make the real render fail.
    const sourceVideo =
      params.outcome === "success"
        ? Bun.spawnSync([
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=0x00ff00:s=160x90:d=1:r=24",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            "-movflags",
            "frag_keyframe+empty_moov",
            "-f",
            "mp4",
            "pipe:1",
          ]).stdout
        : Buffer.from("not an mp4");

    TestNetwork.network.use(
      http.get("https://api.fxtwitter.com/status/2125713695233970521/en", () =>
        HttpResponse.json({ code: 200, message: "OK", tweet }),
      ),
      http.get("https://pbs.twimg.com/:image", () => new HttpResponse(imageJpg)),
      http.get("https://video.twimg.com/video.mp4", () => new HttpResponse(sourceVideo)),
    );

    const sent: { method: string; payload: unknown }[] = [];
    const testBot = createTestBot(sent);

    await testBot.handleUpdate({
      inline_query: {
        from: { first_name: "User", id: 1, is_bot: false },
        id: "iq-1",
        offset: "",
        query: "https://x.com/author/status/2125713695233970521",
      },
      update_id: 1,
    });

    expect(sent.map((entry) => entry.method)).toEqual(["answerInlineQuery"]);
    expect(sent[0]?.payload).toMatchObject({
      inline_query_id: "iq-1",
      results: [
        {
          caption: "https://x.com/i/status/2125713695233970521",
          id: "tweet_vid:2125713695233970521:light",
          reply_markup: {
            inline_keyboard: [[{ callback_data: "tweet_vid:rendering", text: "⏳ Rendering video..." }]],
          },
          type: "photo",
        },
        {
          caption: "https://x.com/i/status/2125713695233970521",
          id: "tweet_vid:2125713695233970521:dark",
          reply_markup: {
            inline_keyboard: [[{ callback_data: "tweet_vid:rendering", text: "⏳ Rendering video..." }]],
          },
          type: "photo",
        },
      ],
    });

    sent.length = 0;

    await testBot.handleUpdate({
      chosen_inline_result: {
        from: { first_name: "User", id: 1, is_bot: false },
        inline_message_id: "inline-msg-1",
        query: "https://x.com/author/status/2125713695233970521",
        result_id: "tweet_vid:2125713695233970521:light",
      },
      update_id: 2,
    });

    if (params.outcome === "success") {
      const renderedMeta = await runtime.runPromise(readCachedTweetVideoMeta("2125713695233970521", "light"));

      expect(sent.map((entry) => entry.method)).toEqual(["editMessageMedia"]);
      expect(sent[0]?.payload).toMatchObject({
        inline_message_id: "inline-msg-1",
        media: {
          caption: "https://x.com/i/status/2125713695233970521",
          // The 1-second source clip, composited into the 550 px card at 2x scale.
          duration: 1,
          height: renderedMeta?.height,
          supports_streaming: true,
          type: "video",
          width: 1100,
        },
      });
    } else {
      expect(sent.map((entry) => entry.method)).toEqual(["editMessageCaption"]);
      expect(sent[0]?.payload).toMatchObject({
        caption: "https://x.com/i/status/2125713695233970521",
        inline_message_id: "inline-msg-1",
        reply_markup: { inline_keyboard: [] },
      });
    }
  },
);

// Product rule: already-cached video cards skip the placeholder and return direct inline video results.
test("test_returns_cached_inline_video_cards_directly", async () => {
  const tweet = {
    author: { avatar_url: "", id: "1", name: "Author", screen_name: "author" },
    created_at: "2026-11-26",
    created_timestamp: 1_795_651_800,
    id: "99",
    likes: 0,
    media: {
      videos: [
        {
          height: 720,
          thumbnail_url: "https://pbs.twimg.com/thumb.jpg",
          type: "video",
          url: "https://video.twimg.com/video.mp4",
          width: 1052,
        },
      ],
    },
    replies: 0,
    retweets: 0,
    text: "Cached video tweet",
    url: "https://x.com/author/status/99",
  };

  // Both themes were rendered and cached by an earlier request.
  await Promise.all(
    ["light", "dark"].map(
      async (theme) =>
        await s3.write(
          `tweets/v4/99/${theme}-video.json`,
          JSON.stringify({ duration: 20, height: 1200, sizeBytes: 3_000_000, width: 1100 }),
        ),
    ),
  );
  TestNetwork.network.use(
    http.get("https://api.fxtwitter.com/status/99/en", () => HttpResponse.json({ code: 200, message: "OK", tweet })),
  );

  const sent: { method: string; payload: unknown }[] = [];
  const testBot = createTestBot(sent);

  await testBot.handleUpdate({
    inline_query: {
      from: { first_name: "User", id: 1, is_bot: false },
      id: "iq-cached",
      offset: "",
      query: "https://x.com/author/status/99",
    },
    update_id: 1,
  });

  expect(sent.map((entry) => entry.method)).toEqual(["answerInlineQuery"]);
  expect(sent[0]?.payload).toMatchObject({
    results: [
      { id: "tweet_vid:99:light:cached", type: "video", video_duration: 20, video_height: 1200, video_width: 1100 },
      { id: "tweet_vid:99:dark:cached", type: "video", video_duration: 20, video_height: 1200, video_width: 1100 },
    ],
  });
});

// Product rule: Tier 3 long tweets return an inline photo with Prev/Next pagination buttons that flip pages in-place
// via editMessageMediaInline.
test("test_paginates_tier_3_inline_tweet_and_flips_pages_in_place", async () => {
  const paragraph =
    "Telegram resizes tall photos into fixed bounding boxes, so splitting long tweets at paragraph boundaries keeps every page crisp on phones.";

  const tweet = {
    author: { avatar_url: "https://pbs.twimg.com/avatar.jpg", id: "1", name: "Author", screen_name: "author" },
    created_at: "2026-12-28",
    created_timestamp: 1_798_450_000,
    id: "3001",
    likes: 10,
    replies: 1,
    retweets: 2,
    text: Array.from({ length: 30 }, (_, index) => `${index + 1}. ${paragraph}`).join("\n\n"),
    url: "https://x.com/author/status/3001",
  };

  const avatarJpg = await sharp({ create: { background: "#336699", channels: 3, height: 16, width: 16 } })
    .jpeg()
    .toBuffer();

  TestNetwork.network.use(
    http.get("https://api.fxtwitter.com/status/3001/en", () => HttpResponse.json({ code: 200, message: "OK", tweet })),
    http.get("https://pbs.twimg.com/avatar.jpg", () => new HttpResponse(avatarJpg)),
  );

  const sent: { method: string; payload: unknown }[] = [];
  const testBot = createTestBot(sent);

  await testBot.handleUpdate({
    inline_query: {
      from: { first_name: "User", id: 1, is_bot: false },
      id: "iq-tier3",
      offset: "",
      query: "https://x.com/author/status/3001",
    },
    update_id: 1,
  });

  expect(sent.map((entry) => entry.method)).toEqual(["answerInlineQuery"]);

  const InlineAnswerSchema = Schema.Struct({
    results: Schema.Array(
      Schema.Struct({
        reply_markup: Schema.optional(
          Schema.Struct({
            inline_keyboard: Schema.Array(
              Schema.Array(
                Schema.Struct({
                  callback_data: Schema.optional(Schema.String),
                  text: Schema.String,
                }),
              ),
            ),
          }),
        ),
      }),
    ),
  });

  const inlineAnswer = Schema.decodeUnknownSync(InlineAnswerSchema)(sent[0]?.payload);
  const firstRow = inlineAnswer.results[0]?.reply_markup?.inline_keyboard[0];
  expect(firstRow?.[0]?.text).toMatch(/^1 \/ [2-6]$/u);
  expect(firstRow?.[1]?.text).toBe("Next ▶");

  const nextCallback = firstRow?.[1]?.callback_data;
  expect(nextCallback).toMatch(/^tweet_pg:3001:l:1:[2-6]$/u);

  sent.length = 0;

  await testBot.handleUpdate({
    callback_query: {
      chat_instance: "chat-1",
      data: nextCallback,
      from: { first_name: "Reader", id: 2, is_bot: false },
      id: "cb-next",
      inline_message_id: "inline-pg-1",
    },
    update_id: 2,
  });

  expect(sent.map((entry) => entry.method)).toEqual(["answerCallbackQuery", "editMessageMedia"]);

  const EditMediaSchema = Schema.Struct({
    inline_message_id: Schema.String,
    media: Schema.Struct({
      caption: Schema.String,
      media: Schema.String,
      type: Schema.String,
    }),
    reply_markup: Schema.Struct({
      inline_keyboard: Schema.Array(Schema.Array(Schema.Struct({ text: Schema.String }))),
    }),
  });

  const editPayload = Schema.decodeUnknownSync(EditMediaSchema)(sent[1]?.payload);
  expect(editPayload.inline_message_id).toBe("inline-pg-1");
  expect(editPayload.media.caption).toBe("https://x.com/i/status/3001");
  expect(editPayload.media.media).toContain("/tweets/v4/3001/light-p1.jpg");
  expect(editPayload.media.type).toBe("photo");

  const [flippedRow] = editPayload.reply_markup.inline_keyboard;
  expect(flippedRow?.[0]?.text).toBe("◀ Prev");
  expect(flippedRow?.[1]?.text).toMatch(/^2 \/ [2-6]$/u);
});

// Product rule: Tier 4 mega-tweets (> 6 pages) return a crisp hero preview with a Telegraph Instant View button.
test("test_returns_hero_preview_with_telegraph_reader_button_for_tier_4_inline_tweet", async () => {
  const paragraph =
    "Telegram resizes tall photos into fixed bounding boxes, so essay-length Note Tweets open in Instant View with native selectable text.";

  const tweet = {
    author: { avatar_url: "https://pbs.twimg.com/avatar.jpg", id: "1", name: "Author", screen_name: "author" },
    created_at: "2026-12-28",
    created_timestamp: 1_798_450_000,
    id: "4001",
    likes: 100,
    replies: 10,
    retweets: 20,
    text: Array.from({ length: 65 }, (_, index) => `${index + 1}. ${paragraph}`).join("\n\n"),
    url: "https://x.com/author/status/4001",
  };

  const avatarJpg = await sharp({ create: { background: "#336699", channels: 3, height: 16, width: 16 } })
    .jpeg()
    .toBuffer();

  TestNetwork.network.use(
    http.get("https://api.fxtwitter.com/status/4001/en", () => HttpResponse.json({ code: 200, message: "OK", tweet })),
    http.get("https://pbs.twimg.com/avatar.jpg", () => new HttpResponse(avatarJpg)),
    http.post("https://api.telegra.ph/createAccount", () =>
      HttpResponse.json({ ok: true, result: { access_token: "test-token" } }),
    ),
    http.post("https://api.telegra.ph/createPage", () =>
      HttpResponse.json({ ok: true, result: { url: "https://telegra.ph/Author-12-28" } }),
    ),
  );

  const sent: { method: string; payload: unknown }[] = [];
  const testBot = createTestBot(sent);

  await testBot.handleUpdate({
    inline_query: {
      from: { first_name: "User", id: 1, is_bot: false },
      id: "iq-tier4",
      offset: "",
      query: "https://x.com/author/status/4001",
    },
    update_id: 1,
  });

  expect(sent.map((entry) => entry.method)).toEqual(["answerInlineQuery"]);
  expect(sent[0]?.payload).toMatchObject({
    results: [
      {
        id: "tweet:4001:light",
        reply_markup: {
          inline_keyboard: [[{ text: "📖 Read full post", url: "https://telegra.ph/Author-12-28" }]],
        },
        type: "photo",
      },
      {
        id: "tweet:4001:dark",
        reply_markup: {
          inline_keyboard: [[{ text: "📖 Read full post", url: "https://telegra.ph/Author-12-28" }]],
        },
        type: "photo",
      },
    ],
  });
});

function createTestBot(sent: { method: string; payload: unknown }[]) {
  const testBot = new Bot<Context>("123:test", {
    botInfo: {
      allows_users_to_create_topics: false,
      can_connect_to_business: false,
      can_join_groups: true,
      can_manage_bots: false,
      can_read_all_group_messages: false,
      first_name: "Bot",
      has_main_web_app: false,
      has_topics_enabled: false,
      id: 123,
      is_bot: true,
      supports_inline_queries: true,
      supports_join_request_queries: false,
      supports_guest_queries: false,
      needs_inline_query_location: false,
      has_topic_sidebar: false,
      username: "test_bot",
    },
    client: {
      fetch: async () => await Promise.resolve(Response.json({ ok: true, result: true })),
    },
  });

  testBot.api.config.use(async (previous, method, payload, signal) => {
    sent.push({ method, payload });

    return await previous(method, payload, signal);
  });
  testBot.use(async (ctx, next) => {
    ctx.logger = logger;
    await next();
  });
  testBot.use(tweetImageHandler);

  return testBot;
}
