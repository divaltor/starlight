import { expect, test } from "bun:test";
import { Effect } from "effect";
import { FetchHttpClient } from "effect/http";
import { FxEmbedCard, FxEmbedTranslation, FxEmbedTweet } from "@/services/fxembed/types";
import { prepareTweetData, selectBestVideoUrl } from "@/services/tweet/tweet-image.service";
import { TwitterApi } from "@/services/twitter-api";

test("test_preserves_russian_text_in_main_quotes_and_replies_while_translating_other_languages", async () => {
  const original = {
    author: { avatar_url: "", id: "1", name: "Author", screen_name: "author" },
    created_at: "2026-09-30",
    created_timestamp: 1_790_726_400,
    id: "1",
    likes: 0,
    replies: 0,
    retweets: 0,
    text: "@parent Оригинальный текст",
    translation: new FxEmbedTranslation({
      source_lang: "ru",
      target_lang: "en",
      text: "@parent Translated text",
    }),
    url: "https://x.com/author/status/1",
  };

  const parent = new FxEmbedTweet({
    ...original,
    id: "2",
    text: "Русский ответ",
    quote: new FxEmbedTweet({
      ...original,
      text: "Texto español",
      translation: new FxEmbedTranslation({ source_lang: "es", target_lang: "en", text: "Spanish text" }),
    }),
  });

  const tweet = new FxEmbedTweet({
    ...original,
    replying_to: "parent",
    replying_to_status: "2",
    quote: new FxEmbedTweet({ ...original, text: "Русская цитата" }),
  });

  const result = await Effect.runPromise(
    prepareTweetData("1").pipe(
      Effect.provideService(TwitterApi.Service, {
        getTweet: () => Effect.succeed(null),
        getFxTweet: (id) => Effect.succeed(id === "1" ? tweet : parent),
      }),
      Effect.provide(FetchHttpClient.layer),
    ),
  );

  expect(result.text).toBe("Оригинальный текст");
  expect(result.translation).toBeNull();
  expect(result.quote?.text).toBe("Русская цитата");
  expect(result.quote?.translation).toBeNull();
  expect(result.replyChain?.[0]?.text).toBe("Русский ответ");
  expect(result.replyChain?.[0]?.translation).toBeNull();
  expect(result.replyChain?.[0]?.quote?.text).toBe("Spanish text");
  expect(result.replyChain?.[0]?.quote?.translation).toEqual({ sourceLanguage: "es" });
});

test("test_renders_the_classified_tweet_without_refetching_it", async () => {
  const tweetData = {
    author: { avatar_url: "", id: "1", name: "Author", screen_name: "author" },
    created_at: "2026-09-30",
    created_timestamp: 1_790_726_400,
    id: "1",
    likes: 0,
    replies: 0,
    retweets: 0,
    text: "Already fetched tweet",
    url: "https://x.com/author/status/1",
    replying_to: "parent",
    replying_to_status: "2",
  };

  const tweet = new FxEmbedTweet(tweetData);

  const result = await Effect.runPromise(
    prepareTweetData("1", tweet).pipe(
      Effect.provideService(TwitterApi.Service, {
        getTweet: () => Effect.succeed(null),
        getFxTweet: (id) =>
          id === "2"
            ? Effect.succeed(
                new FxEmbedTweet({ ...tweetData, id: "2", text: "Parent tweet", replying_to_status: null }),
              )
            : Effect.fail(new TwitterApi.TwitterApiError({ message: "Main tweet must not be refetched" })),
      }),
      Effect.provide(FetchHttpClient.layer),
    ),
  );

  expect(result.text).toBe("Already fetched tweet");
  expect(result.replyChain?.map((reply) => reply.text)).toEqual(["Parent tweet"]);
});

// The link preview stands in for the trailing link as on X; when media takes
// the card's place the link must stay in the text, or the image loses it.
test.each([
  ["no_media", undefined, "Read this", "Cognitive Mercantilism"],
  [
    "media",
    { photos: [{ height: 1, type: "photo", url: "https://pbs.twimg.com/p.jpg", width: 1 }] },
    "Read this\n\nhttps://example.com/post",
    undefined,
  ],
] as const)("test_card_replaces_trailing_link_when_%s", async (_, media, expectedText, expectedTitle) => {
  const tweet = new FxEmbedTweet({
    author: { avatar_url: "", id: "1", name: "Author", screen_name: "author" },
    card: new FxEmbedCard({ title: "Cognitive Mercantilism", url: "https://example.com/post" }),
    created_at: "2026-10-26",
    created_timestamp: 1_793_047_419,
    id: "1",
    likes: 0,
    media,
    replies: 0,
    retweets: 0,
    text: "Read this\n\nhttps://example.com/post",
    url: "https://x.com/author/status/1",
  });

  const result = await Effect.runPromise(
    prepareTweetData("1", tweet).pipe(
      Effect.provideService(TwitterApi.Service, {
        getTweet: () => Effect.succeed(null),
        getFxTweet: () => Effect.succeed(null),
      }),
      Effect.provide(FetchHttpClient.layer),
    ),
  );

  expect(result.text).toBe(expectedText);
  expect(result.card?.title).toBe(expectedTitle);
});

// Picking the smallest MP4 >= card slot width avoids downloading 60+ MB 4K variants for a 1004 px slot.
test.each([
  {
    name: "smallest_variant_meeting_slot_width",
    formats: [
      { container: "m3u8", url: "https://video.twimg.com/pl/playlist.m3u8" },
      { bitrate: 832_000, container: "mp4", url: "https://video.twimg.com/vid/avc1/526x360/low.mp4" },
      { bitrate: 2_176_000, container: "mp4", url: "https://video.twimg.com/vid/avc1/1052x720/med.mp4" },
      { bitrate: 25_128_000, container: "mp4", url: "https://video.twimg.com/vid/avc1/2520x1724/high.mp4" },
    ],
    expected: "https://video.twimg.com/vid/avc1/1052x720/med.mp4",
  },
  {
    name: "widest_variant_when_all_below_slot_width",
    formats: [
      { bitrate: 256_000, container: "mp4", url: "https://video.twimg.com/vid/avc1/394x270/tiny.mp4" },
      { bitrate: 832_000, container: "mp4", url: "https://video.twimg.com/vid/avc1/526x360/small.mp4" },
    ],
    expected: "https://video.twimg.com/vid/avc1/526x360/small.mp4",
  },
  {
    name: "fallback_url_when_formats_absent",
    expected: "https://video.twimg.com/fallback.mp4",
  },
])("test_selects_$name", (params) => {
  expect(
    selectBestVideoUrl(
      {
        formats: params.formats,
        height: 1724,
        thumbnail_url: "https://pbs.twimg.com/thumb.jpg",
        type: "video",
        url: "https://video.twimg.com/fallback.mp4",
        width: 2520,
      },
      1004,
    ),
  ).toBe(params.expected);
});

// Product rule: FxTwitter omits quote.quote on the first call, so prepareTweetData makes 1 bounded follow-up fetch
// to hydrate Level 3 while capping depth at 3 levels and degrading gracefully if the follow-up fails.
test("test_hydrates_level_3_nested_quote_and_strips_level_4", async () => {
  const base = {
    author: { avatar_url: "", id: "1", name: "Author", screen_name: "author" },
    created_at: "2026-12-28",
    created_timestamp: 1_798_450_000,
    likes: 0,
    replies: 0,
    retweets: 0,
    url: "https://x.com/author/status/1",
  };

  const level4 = new FxEmbedTweet({ ...base, id: "400", text: "Level 4 (must be dropped)" });
  const level3 = new FxEmbedTweet({ ...base, id: "300", quote: level4, text: "Level 3 setup" });
  const level2Full = new FxEmbedTweet({ ...base, id: "200", quote: level3, text: "Level 2 middle" });
  const level2Shallow = new FxEmbedTweet({ ...base, id: "200", quote: null, text: "Level 2 middle" });
  const main = new FxEmbedTweet({ ...base, id: "100", quote: level2Shallow, text: "Level 1 punchline" });

  const requestedIds: string[] = [];

  const result = await Effect.runPromise(
    prepareTweetData("100", main).pipe(
      Effect.provideService(TwitterApi.Service, {
        getTweet: () => Effect.succeed(null),
        getFxTweet: (id) => {
          requestedIds.push(id);

          return Effect.succeed(id === "200" ? level2Full : null);
        },
      }),
      Effect.provide(FetchHttpClient.layer),
    ),
  );

  expect(requestedIds).toEqual(["200"]);
  expect(result.text).toBe("Level 1 punchline");
  expect(result.quote?.text).toBe("Level 2 middle");
  expect(result.quote?.quote?.text).toBe("Level 3 setup");
  expect(result.quote?.quote?.quote).toBeNull();
});

test("test_preserves_level_2_quote_when_level_3_follow_up_fetch_fails", async () => {
  const base = {
    author: { avatar_url: "", id: "1", name: "Author", screen_name: "author" },
    created_at: "2026-12-28",
    created_timestamp: 1_798_450_000,
    likes: 0,
    replies: 0,
    retweets: 0,
    url: "https://x.com/author/status/1",
  };

  const main = new FxEmbedTweet({
    ...base,
    id: "101",
    quote: new FxEmbedTweet({ ...base, id: "201", quote: null, text: "Level 2 survives" }),
    text: "Main survives",
  });

  const result = await Effect.runPromise(
    prepareTweetData("101", main).pipe(
      Effect.provideService(TwitterApi.Service, {
        getTweet: () => Effect.succeed(null),
        getFxTweet: () => Effect.fail(new TwitterApi.TwitterApiError({ message: "Deleted quoted tweet" })),
      }),
      Effect.provide(FetchHttpClient.layer),
    ),
  );

  expect(result.text).toBe("Main survives");
  expect(result.quote?.text).toBe("Level 2 survives");
  expect(result.quote?.quote).toBeNull();
});
