import { mkdtemp, rm, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { prisma } from "@starlight/utils";
import { Bot, HttpError } from "grammy";
import { http, HttpResponse, passthrough } from "msw";
import sharp from "sharp";
import videoHandler from "@/handlers/video";
import { logger } from "@/logger";
import { runtime } from "@/services/runtime";
import { readCachedTweetVideoMeta } from "@/services/tweet/tweet-image.service";
import { TestNetwork } from "@/test-utils/network";
import type { Context } from "@/types";

const downloads = await import("@/services/video");
const tweetImages = await import("@/services/tweet/tweet-image.service");
const findVideo = prisma.video.findFirst;
const createVideo = prisma.video.create;
const findUniqueVideo = prisma.video.findUnique;
const updateVideo = prisma.video.update;

TestNetwork.install();

afterEach(() => {
  mock.restore();
  Reflect.set(prisma.video, "findFirst", findVideo);
  Reflect.set(prisma.video, "create", createVideo);
  Reflect.set(prisma.video, "findUnique", findUniqueVideo);
  Reflect.set(prisma.video, "update", updateVideo);
});

test.each<{
  emptyMainVideos: boolean;
  downloadFails: boolean;
  emptyDownload?: boolean;
  metadataUnavailable?: boolean;
  fallbackFailureAt?: number;
  videoCount?: number;
  expectedFiles: string[];
  expectedNotice?: string;
}>([
  { emptyMainVideos: false, downloadFails: false, expectedFiles: ["downloaded.mp4"] },
  { emptyMainVideos: true, downloadFails: false, expectedFiles: ["downloaded.mp4"] },
  { emptyMainVideos: true, downloadFails: true, expectedFiles: ["https://video.example/quoted.mp4"] },
  {
    emptyMainVideos: true,
    downloadFails: true,
    fallbackFailureAt: 2,
    videoCount: 3,
    expectedFiles: ["https://video.example/quoted.mp4"],
    expectedNotice: "Some videos couldn't be downloaded. Sending the available ones.",
  },
  {
    emptyMainVideos: true,
    downloadFails: true,
    fallbackFailureAt: 1,
    expectedFiles: [],
    expectedNotice: "Can't download video, sorry.",
  },
  {
    emptyMainVideos: true,
    downloadFails: false,
    emptyDownload: true,
    expectedFiles: [],
    expectedNotice: "Can't download video, sorry.",
  },
  {
    emptyMainVideos: true,
    downloadFails: true,
    metadataUnavailable: true,
    expectedFiles: [],
    expectedNotice: "Can't download video, sorry.",
  },
])("test_delivers_available_videos_and_reports_missing_downloads_when_%j", async (params) => {
  const tweetData = {
    author: { avatar_url: "", id: "1", name: "Author", screen_name: "author" },
    created_at: "2026-10-18",
    created_timestamp: 1_792_310_400,
    id: "2111829705599172805",
    likes: 0,
    replies: 0,
    retweets: 0,
    text: "Some people are really out there living life man",
    url: "https://x.com/CoastalFuturist/status/2111829705599172805",
  };

  const quote = {
    ...tweetData,
    id: "2111468041951383899",
    text: "Found a dude on Instagram recording his adventures smuggling diesel off east Africa",
    media: {
      videos: Array.from({ length: params.videoCount ?? 1 }, (_, index) => ({
        type: "video",
        url: index === 0 ? "https://video.example/quoted.mp4" : `https://video.example/quoted-${index}.mp4`,
        thumbnail_url: "",
        width: 576,
        height: 1024,
      })),
    },
  };

  const servedVideoUrls: string[] = [];
  let videoRequests = 0;

  TestNetwork.network.use(
    http.get("https://api.fxtwitter.com/status/2111829705599172805/en", () =>
      params.metadataUnavailable === true
        ? HttpResponse.error()
        : HttpResponse.json({
            code: 200,
            message: "OK",
            tweet: { ...tweetData, quote, media: params.emptyMainVideos ? { videos: [] } : undefined },
          }),
    ),
    http.get("https://video.example/:file", ({ request }) => {
      videoRequests += 1;

      if (videoRequests === params.fallbackFailureAt) {
        return new HttpResponse(null, { status: 503 });
      }

      servedVideoUrls.push(request.url);

      return new HttpResponse("mp4");
    }),
  );
  Reflect.set(
    prisma.video,
    "findFirst",
    mock(async () => await Promise.resolve(null)),
  );
  Reflect.set(
    prisma.video,
    "create",
    mock(async () => {
      await Promise.resolve();
    }),
  );
  const download = spyOn(downloads, "downloadVideo");

  if (params.downloadFails) {
    // oxlint-disable-next-line landmines-testing/no-test-doubles -- yt-dlp is a subprocess doing its own network I/O to x.com; MSW cannot intercept it
    download.mockRejectedValue(new Error("yt-dlp unavailable"));
  } else {
    // oxlint-disable-next-line landmines-testing/no-test-doubles -- yt-dlp is a subprocess doing its own network I/O to x.com; MSW cannot intercept it
    download.mockResolvedValue(
      params.emptyDownload === true ? [] : [{ filePath: "downloaded.mp4", metadata: { width: 576, height: 1024 } }],
    );
  }

  const sent: { method: string; payload: unknown }[] = [];
  const testBot = createTestBot(sent);

  await testBot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1,
      date: 0,
      chat: { id: 1, type: "private", first_name: "User" },
      from: { id: 1, is_bot: false, first_name: "User" },
      text: tweetData.url,
    },
  });

  expect(sent[0]?.payload).toMatchObject({ action: "upload_video" });
  expect(sent.flatMap((message) => (message.method === "sendVideo" ? [message.payload] : []))).toMatchObject(
    params.expectedFiles.map(() => ({
      width: 576,
      height: 1024,
      supports_streaming: true,
    })),
  );
  // Fallback downloads land at generated temp paths, so the CDN request log identifies which sources were sent.
  expect(servedVideoUrls).toEqual(params.expectedFiles.filter((filePath) => filePath.startsWith("https://")));
  expect(sent.flatMap((message) => (message.method === "sendMessage" ? [message.payload] : []))).toEqual(
    params.expectedNotice === undefined ? [] : [expect.objectContaining({ text: params.expectedNotice })],
  );
  expect(sent.some((message) => message.method === "sendPhoto")).toBe(false);
});

// Product rule: when yt-dlp downloads a file over Telegram's 50 MB upload cap, fall back to the highest-quality
// FxTwitter MP4 variant under 50 MB instead of failing silently.
test("test_selects_smaller_fxtwitter_variant_when_ytdlp_video_exceeds_telegram_limit", async () => {
  const downloadedPaths: string[] = [];

  const server = Bun.serve({
    fetch(request) {
      const { pathname } = new URL(request.url);

      if (request.method === "GET") {
        downloadedPaths.push(pathname);

        return new Response("mp4");
      }

      if (pathname.includes("2520x1724")) {
        return new Response(null, { headers: { "content-length": String(66_929_206) }, status: 200 });
      }

      if (pathname.includes("1578x1080")) {
        return new Response(null, { headers: { "content-length": String(20_893_564) }, status: 200 });
      }

      return new Response(null, { status: 404 });
    },
    port: 0,
  });

  const tempDir = await mkdtemp(path.join(tmpdir(), "starlight-"));

  try {
    const oversizedPath = path.join(tempDir, "oversized.mp4");
    // Sparse 51 MB file so Bun.file(oversizedPath).size > 50 MB without allocating 51 MB of RAM.
    await Bun.write(oversizedPath, "");
    await truncate(oversizedPath, 51 * 1024 * 1024);

    const base = server.url.toString();
    const hdUrl = `${base}vid/avc1/1578x1080/hd.mp4`;
    const uhdUrl = `${base}vid/avc1/2520x1724/uhd.mp4`;

    TestNetwork.network.use(
      // The variant CDN is the local server this test owns.
      http.all(`${base}*`, () => passthrough()),
      http.get("https://api.fxtwitter.com/status/2125713695233970521/en", () =>
        HttpResponse.json({
          code: 200,
          message: "OK",
          tweet: {
            author: { avatar_url: "", id: "1", name: "Author", screen_name: "author" },
            created_at: "2026-11-26",
            created_timestamp: 1_795_651_800,
            id: "2125713695233970521",
            likes: 0,
            media: {
              videos: [
                {
                  formats: [
                    { bitrate: 10_368_000, container: "mp4", url: hdUrl },
                    { bitrate: 25_128_000, container: "mp4", url: uhdUrl },
                  ],
                  height: 1724,
                  thumbnail_url: "",
                  type: "video",
                  url: uhdUrl,
                  width: 2520,
                },
              ],
            },
            replies: 0,
            retweets: 0,
            text: "Long demo",
            url: "https://x.com/mitchellh/status/2125713695233970521",
          },
        }),
      ),
    );
    Reflect.set(
      prisma.video,
      "findFirst",
      mock(async () => await Promise.resolve(null)),
    );
    Reflect.set(
      prisma.video,
      "create",
      mock(async () => {
        await Promise.resolve();
      }),
    );
    // oxlint-disable-next-line landmines-testing/no-test-doubles -- yt-dlp is a subprocess doing its own network I/O to x.com; MSW cannot intercept it
    spyOn(downloads, "downloadVideo").mockResolvedValue([
      { filePath: oversizedPath, metadata: { height: 1724, width: 2520 } },
    ]);

    const sent: { method: string; payload: unknown }[] = [];
    const testBot = createTestBot(sent);

    await testBot.handleUpdate({
      message: {
        chat: { first_name: "User", id: 1, type: "private" },
        date: 0,
        from: { first_name: "User", id: 1, is_bot: false },
        message_id: 1,
        text: "https://x.com/mitchellh/status/2125713695233970521",
      },
      update_id: 1,
    });

    expect(downloadedPaths).toEqual([new URL(hdUrl).pathname]);
    expect(sent.flatMap((message) => (message.method === "sendVideo" ? [message.payload] : []))).toMatchObject([
      {
        height: 1080,
        supports_streaming: true,
        width: 1578,
      },
    ]);
  } finally {
    await rm(tempDir, { force: true, recursive: true });
    await server.stop(true);
  }
});

// Product rule: transport-level Telegram failures (HttpError) must notify the user instead of being swallowed silently.
test("test_notifies_user_when_send_video_fails_with_http_error", async () => {
  Reflect.set(
    prisma.video,
    "findFirst",
    mock(async () => await Promise.resolve(null)),
  );
  // oxlint-disable-next-line landmines-testing/no-test-doubles -- yt-dlp is a subprocess doing its own network I/O; MSW cannot intercept it
  spyOn(downloads, "downloadVideo").mockResolvedValue([
    { filePath: "downloaded.mp4", metadata: { height: 720, width: 1280 } },
  ]);

  const sent: { method: string; payload: unknown }[] = [];
  const testBot = createTestBot(sent);
  testBot.api.config.use(async (previous, method, payload, signal) => {
    if (method === "sendVideo") {
      throw new HttpError("Network request for 'sendVideo' failed!", new Error("ECONNRESET"));
    }

    return await previous(method, payload, signal);
  });

  await testBot.handleUpdate({
    message: {
      chat: { first_name: "User", id: 1, type: "private" },
      date: 0,
      from: { first_name: "User", id: 1, is_bot: false },
      message_id: 1,
      text: "https://example.com/video",
    },
    update_id: 1,
  });

  expect(sent.flatMap((message) => (message.method === "sendMessage" ? [message.payload] : []))).toEqual([
    expect.objectContaining({ text: "Can't download video, sorry." }),
  ]);
});

const tweet42 = {
  author: { avatar_url: "", id: "1", name: "Author", screen_name: "author" },
  created_at: "2026-10-18",
  created_timestamp: 1_792_310_400,
  id: "42",
  likes: 0,
  replies: 0,
  retweets: 0,
  text: "Video text",
  url: "https://x.com/i/status/42",
};

test.each([
  {
    failure: "missing tweet",
    handlers: [
      http.get("https://api.fxtwitter.com/status/42/en", () =>
        HttpResponse.json({ code: 404, message: "NOT_FOUND" }, { status: 404 }),
      ),
    ],
  },
  {
    failure: "fetch error",
    handlers: [http.get("https://api.fxtwitter.com/status/42/en", () => HttpResponse.error())],
  },
  {
    // The parent of a reply is unavailable, so neither the video card nor the fallback image can be built.
    failure: "render error",
    handlers: [
      http.get("https://api.fxtwitter.com/status/42/en", () =>
        HttpResponse.json({ code: 200, message: "OK", tweet: { ...tweet42, replying_to_status: "41" } }),
      ),
      http.get("https://api.fxtwitter.com/status/41/en", () => HttpResponse.error()),
    ],
  },
])("test_preserves_video_and_offers_retry_when_$failure", async (params) => {
  TestNetwork.network.use(...params.handlers);

  Reflect.set(
    prisma.video,
    "findUnique",
    mock(
      async () =>
        await Promise.resolve({
          id: "stored-video",
          tweetId: "42",
          tweetText: "Cached description",
          telegramFileId: "video",
        }),
    ),
  );
  Reflect.set(
    prisma.video,
    "update",
    mock(async () => await Promise.resolve({})),
  );
  const sent: { method: string; payload: unknown }[] = [];
  const testBot = createTestBot(sent);

  await testBot.handleUpdate({
    update_id: 1,
    callback_query: {
      id: "callback",
      chat_instance: "chat",
      from: { id: 1, is_bot: false, first_name: "User" },
      data: "video:add_desc:stored-video:1",
      message: {
        message_id: 10,
        date: 0,
        chat: { id: 1, type: "private", first_name: "User" },
        message_thread_id: 7,
        video: { file_id: "video", file_unique_id: "unique", width: 576, height: 1024, duration: 33 },
        reply_markup: {
          inline_keyboard: [[{ text: "Add description", callback_data: "video:add_desc:stored-video:1" }]],
        },
      },
    },
  });

  expect(sent.map((message) => message.method)).toEqual([
    "answerCallbackQuery",
    "editMessageReplyMarkup",
    "editMessageReplyMarkup",
    "sendMessage",
  ]);
  expect(sent[1]?.payload).toMatchObject({
    reply_markup: { inline_keyboard: [[{ callback_data: "video:rendering", text: "Rendering...⏳" }]] },
  });
  expect(sent[2]?.payload).toMatchObject({
    reply_markup: { inline_keyboard: [[{ callback_data: "video:add_desc:stored-video:1", text: "Add description" }]] },
  });
  expect(sent[3]?.payload).toMatchObject({
    chat_id: 1,
    message_thread_id: 7,
    text: "Can't load the description right now. Please try again.",
  });
});

// Product rule: when video-card rendering fails on Add description or Change theme, fall back to a static tweet image.
test("test_falls_back_to_tweet_image_when_video_card_render_fails", async () => {
  // The tweet carries no video, so the video card cannot render and the real image card is the fallback.
  TestNetwork.network.use(
    http.get("https://api.fxtwitter.com/status/42/en", () =>
      HttpResponse.json({ code: 200, message: "OK", tweet: tweet42 }),
    ),
  );
  Reflect.set(
    prisma.video,
    "findUnique",
    mock(
      async () =>
        await Promise.resolve({
          height: 1024,
          id: "stored-video",
          telegramFileId: "video",
          tweetId: "42",
          tweetText: "Video text",
          width: 576,
        }),
    ),
  );

  const sent: { method: string; payload: unknown }[] = [];
  const testBot = createTestBot(sent);

  await testBot.handleUpdate({
    callback_query: {
      chat_instance: "chat",
      data: "video:add_desc:stored-video:1",
      from: { first_name: "User", id: 1, is_bot: false },
      id: "callback",
      message: {
        chat: { first_name: "User", id: 1, type: "private" },
        date: 0,
        message_id: 10,
        message_thread_id: 7,
      },
    },
    update_id: 1,
  });

  expect(sent.map((message) => message.method)).toEqual([
    "answerCallbackQuery",
    "editMessageReplyMarkup",
    "editMessageMedia",
  ]);
  expect(sent[2]?.payload).toMatchObject({
    media: { type: "photo" },
    reply_markup: {
      inline_keyboard: [
        [{ callback_data: "video:theme:stored-video:dark:1", text: "🌙 Change theme" }],
        [{ callback_data: "video:remove_desc:stored-video:1", text: "Remove description" }],
      ],
    },
  });
});

test.each([
  { storedText: null, fetchedText: "Fresh description" },
  { storedText: "", fetchedText: "Fresh description" },
  { storedText: "Cached description", fetchedText: "Fresh description" },
  { storedText: null, fetchedText: "" },
  { storedText: "", fetchedText: "" },
  { storedText: "Cached description", fetchedText: "" },
])("test_keeps_description_toggle_reversible_when_%j", async (params) => {
  const avatarJpg = await sharp({ create: { background: "#ffffff", channels: 3, height: 16, width: 16 } })
    .jpeg()
    .toBuffer();

  // A 1-second clip that the real ffmpeg pipeline composites into the card.
  const sourceVideo = Bun.spawnSync([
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
  ]).stdout;

  TestNetwork.network.use(
    http.get("https://api.fxtwitter.com/status/42/en", () =>
      HttpResponse.json({
        code: 200,
        message: "OK",
        tweet: {
          ...tweet42,
          author: { ...tweet42.author, avatar_url: "https://pbs.twimg.com/avatar.jpg" },
          media: {
            videos: [
              {
                height: 1024,
                thumbnail_url: "",
                type: "video",
                url: "https://video.twimg.com/video.mp4",
                width: 576,
              },
            ],
          },
          text: params.fetchedText,
        },
      }),
    ),
    http.get("https://pbs.twimg.com/avatar.jpg", () => new HttpResponse(avatarJpg)),
    http.get("https://video.twimg.com/video.mp4", () => new HttpResponse(sourceVideo)),
  );

  const renderSpy = spyOn(tweetImages, "generateTweetVideo");

  const video = {
    id: "stored-video",
    tweetId: "42",
    tweetText: params.storedText,
    telegramFileId: "video",
    width: 576,
    height: 1024,
  };

  Reflect.set(
    prisma.video,
    "findUnique",
    mock(async () => await Promise.resolve({ ...video })),
  );
  Reflect.set(
    prisma.video,
    "update",
    mock(async (args: { data: { tweetText: string } }) => await Promise.resolve(Object.assign(video, args.data))),
  );
  const sent: { method: string; payload: unknown }[] = [];
  const testBot = createTestBot(sent);

  const callback = {
    id: "callback",
    chat_instance: "chat",
    from: { id: 1, is_bot: false, first_name: "User" },
    message: {
      message_id: 10,
      date: 0,
      chat: { id: 1, type: "private", first_name: "User" },
      message_thread_id: 7,
    },
  } as const;

  await testBot.handleUpdate({ update_id: 1, callback_query: { ...callback, data: "video:add_desc:stored-video:1" } });

  expect(sent.map((message) => message.method)).toEqual([
    "answerCallbackQuery",
    "editMessageReplyMarkup",
    "editMessageMedia",
  ]);
  expect(sent[1]?.payload).toMatchObject({
    reply_markup: { inline_keyboard: [[{ callback_data: "video:rendering", text: "Rendering...⏳" }]] },
  });
  const renderedMeta = await runtime.runPromise(readCachedTweetVideoMeta("42", "light"));

  expect(sent[2]?.payload).toMatchObject({
    media: {
      // The 1-second source clip, composited into the 550 px card at 2x scale.
      duration: 1,
      height: renderedMeta?.height,
      supports_streaming: true,
      type: "video",
      width: 1100,
    },
    reply_markup: {
      inline_keyboard: [
        [{ text: "🌙 Change theme", callback_data: "video:theme:stored-video:dark:1" }],
        [{ text: "Remove description", callback_data: "video:remove_desc:stored-video:1" }],
      ],
    },
  });

  sent.length = 0;
  await testBot.handleUpdate({
    update_id: 2,
    callback_query: { ...callback, data: "video:theme:stored-video:dark:1" },
  });

  expect(renderSpy.mock.lastCall?.slice(0, 2)).toEqual(["42", "dark"]);
  expect(sent.map((message) => message.method)).toEqual(["answerCallbackQuery", "editMessageMedia"]);
  expect(sent[1]?.payload).toHaveProperty("reply_markup.inline_keyboard", [
    [{ text: "☀️ Change theme", callback_data: "video:theme:stored-video:light:1" }],
    [{ text: "Remove description", callback_data: "video:remove_desc:stored-video:1" }],
  ]);

  sent.length = 0;
  await testBot.handleUpdate({
    update_id: 3,
    callback_query: { ...callback, data: "video:theme:stored-video:light:1" },
  });

  expect(renderSpy.mock.lastCall?.slice(0, 2)).toEqual(["42", "light"]);
  expect(sent.map((message) => message.method)).toEqual(["answerCallbackQuery", "editMessageMedia"]);
  expect(sent[1]?.payload).toHaveProperty("reply_markup.inline_keyboard", [
    [{ text: "🌙 Change theme", callback_data: "video:theme:stored-video:dark:1" }],
    [{ text: "Remove description", callback_data: "video:remove_desc:stored-video:1" }],
  ]);

  sent.length = 0;
  await testBot.handleUpdate({
    update_id: 4,
    callback_query: { ...callback, data: "video:remove_desc:stored-video:1" },
  });

  expect(sent.map((message) => message.method)).toEqual(["answerCallbackQuery", "editMessageMedia"]);
  expect(sent[1]?.payload).toMatchObject({
    media: { type: "video", media: "video", width: 576, height: 1024, supports_streaming: true },
    reply_markup: { inline_keyboard: [[{ text: "Add description", callback_data: "video:add_desc:stored-video:1" }]] },
  });

  sent.length = 0;
  await testBot.handleUpdate({ update_id: 5, callback_query: { ...callback, data: "video:add_desc:stored-video:1" } });

  expect(sent.map((message) => message.method)).toEqual([
    "answerCallbackQuery",
    "editMessageReplyMarkup",
    "editMessageMedia",
  ]);
  expect(sent[2]?.payload).toHaveProperty("reply_markup.inline_keyboard", [
    [{ text: "🌙 Change theme", callback_data: "video:theme:stored-video:dark:1" }],
    [{ text: "Remove description", callback_data: "video:remove_desc:stored-video:1" }],
  ]);
});

function createTestBot(sent: { method: string; payload: unknown }[]) {
  const testBot = new Bot<Context>("123:test", {
    botInfo: {
      id: 123,
      is_bot: true,
      first_name: "Bot",
      username: "test_bot",
      can_join_groups: true,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
      has_topics_enabled: false,
      allows_users_to_create_topics: false,
      can_manage_bots: false,
      supports_join_request_queries: false,
      supports_guest_queries: false,
      needs_inline_query_location: false,
      has_topic_sidebar: false,
    },
    client: {
      fetch: async () =>
        await Promise.resolve(
          Response.json({
            ok: true,
            result: {
              message_id: 2,
              date: 0,
              chat: { id: 1, type: "private" },
              video: { file_id: "video", file_unique_id: "unique", width: 576, height: 1024, duration: 33 },
            },
          }),
        ),
    },
  });

  testBot.api.config.use(async (previous, method, payload, signal) => {
    sent.push({ method, payload });

    return await previous(method, payload, signal);
  });
  testBot.use(async (ctx, next) => {
    ctx.logger = logger;
    ctx.user = {
      id: "user",
      telegramId: 1n,
      firstName: "User",
      lastName: null,
      username: null,
      isBot: false,
      isPublic: false,
      cookies: null,
      createdAt: new Date(0),
      updatedAt: new Date(0),
    };
    await next();
  });
  testBot.use(videoHandler);

  return testBot;
}
