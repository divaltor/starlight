import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { ChatTools } from "@/ai/chat-tools";
import { Exa } from "@/ai/tools/exa";
import { Twitter } from "@/ai/tools/twitter";
import { Youtube } from "@/ai/tools/youtube";

test("routes read_url by host to Twitter, YouTube, or Exa and exposes web_search", async () => {
  const calls: string[] = [];

  const layer = ChatTools.layer.pipe(
    Layer.provide(
      Layer.succeed(Twitter.Service)({
        read: (url) => {
          calls.push(`twitter:${url}`);

          return Effect.succeed({ hasMore: false, posts: [] });
        },
      }),
    ),
    Layer.provide(
      Layer.succeed(Youtube.Service)({
        read: (input) => {
          calls.push(`youtube:${input.url}:${input.lang ?? ""}`);

          return Effect.succeed({
            author: "Channel",
            durationSeconds: 10,
            language: "en",
            text: "[0:00] hello",
            title: "Video",
            totalChars: 12,
            truncated: false,
            videoId: "rD3G6Tj6i3M",
          });
        },
      }),
    ),
    Layer.provide(
      Layer.succeed(Exa.Service)({
        fetch: async (input) => {
          calls.push(`exa-fetch:${input.url}:${input.maxCharacters ?? ""}`);

          return await Promise.resolve({ content: [{ text: "page", type: "text" as const }] });
        },
        search: async (input) => {
          calls.push(`exa-search:${input.query}:${input.numResults ?? ""}`);

          return await Promise.resolve({ content: [{ text: "results", type: "text" as const }] });
        },
      }),
    ),
  );

  const tools = await Effect.runPromise(
    ChatTools.Service.pipe(
      Effect.map((service) => service.tools),
      Effect.provide(layer),
    ),
  );

  expect(Object.keys(tools)).toEqual(["read_url", "web_search"]);

  const execOptions = { context: null, messages: [], toolCallId: "test-call" };

  await tools.read_url!.execute!({ url: "https://x.com/author/status/12345" }, execOptions);
  await tools.read_url!.execute!({ lang: "en", url: "https://www.youtube.com/watch?v=rD3G6Tj6i3M" }, execOptions);
  await tools.read_url!.execute!({ maxCharacters: 1500, url: "https://example.com/article" }, execOptions);
  await tools.web_search!.execute!({ numResults: 2, query: "latest news" }, execOptions);

  expect(calls).toEqual([
    "twitter:https://x.com/author/status/12345",
    "youtube:https://www.youtube.com/watch?v=rD3G6Tj6i3M:en",
    "exa-fetch:https://example.com/article:1500",
    "exa-search:latest news:2",
  ]);
});
