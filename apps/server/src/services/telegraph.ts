import { Context, Duration, Effect, Layer, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import type { TweetData } from "@/services/render";
import { cleanTweetText, formatTweetTimestamp, splitTextRuns } from "@/services/render/card";

export namespace Telegraph {
  const TELEGRAPH_API_BASE = "https://api.telegra.ph";
  const TELEGRAPH_TIMEOUT_MS = 5000;
  const TELEGRAPH_AUTHOR_NAME = "Starlight";
  const MAX_TITLE_LENGTH = 256;

  export type TelegraphNode =
    | string
    | {
        attrs?: Record<string, string>;
        children?: TelegraphNode[];
        tag: string;
      };

  export class TelegraphError extends Schema.TaggedError<TelegraphError>()("TelegraphError", {
    cause: Schema.optional(Schema.Defect()),
    message: Schema.String,
  }) {}

  const CreateAccountResponseSchema = Schema.Struct({
    ok: Schema.Boolean,
    result: Schema.optional(
      Schema.Struct({
        access_token: Schema.String,
      }),
    ),
  });

  const CreatePageResponseSchema = Schema.Struct({
    ok: Schema.Boolean,
    result: Schema.optional(
      Schema.Struct({
        url: Schema.String,
      }),
    ),
  });

  export interface Interface {
    readonly publishTweetPage: (tweetId: string, tweet: TweetData) => Effect.Effect<string | null>;
  }

  export class Service extends Context.Service<Service, Interface>()("starlight/Telegraph") {}

  function runsToNodes(line: string): TelegraphNode[] {
    return splitTextRuns(line).map((run): TelegraphNode => {
      if (run.kind === "link") {
        return { attrs: { href: run.value }, children: [run.value], tag: "a" };
      }

      if (run.kind === "mention") {
        return { attrs: { href: `https://x.com/${run.value.slice(1)}` }, children: [run.value], tag: "a" };
      }

      return run.value;
    });
  }

  function textToParagraphNodes(rawText: string): TelegraphNode[] {
    const cleaned = cleanTweetText(rawText).trim();

    if (cleaned === "") {
      return [];
    }

    return cleaned
      .split(/\n\n+/u)
      .map((paragraph) => paragraph.trim())
      .filter((paragraph) => paragraph !== "")
      .map((paragraph): TelegraphNode => {
        const lines = paragraph
          .split(/\n/u)
          .map((line) => line.trim())
          .filter((line) => line !== "");

        const children = lines.flatMap((line, index): TelegraphNode[] => [
          ...(index === 0 ? [] : [{ tag: "br" }]),
          ...runsToNodes(line),
        ]);

        return { children, tag: "p" };
      });
  }

  function quoteToNodes(quote: TweetData, depth = 1): TelegraphNode[] {
    const nodes: TelegraphNode[] = [
      {
        children: [
          { children: [`${quote.authorName} (@${quote.authorUsername})`], tag: "strong" },
          ...textToParagraphNodes(quote.text).flatMap((paragraph): TelegraphNode[] => [
            { tag: "br" },
            ...(typeof paragraph === "string" ? [paragraph] : (paragraph.children ?? [])),
          ]),
        ],
        tag: "blockquote",
      },
    ];

    if (depth < 2 && quote.quote) {
      nodes.push(...quoteToNodes(quote.quote, depth + 1));
    }

    return nodes;
  }

  export function buildContent(tweetId: string, tweet: TweetData): TelegraphNode[] {
    const nodes: TelegraphNode[] = [];

    for (const reply of tweet.replyChain ?? []) {
      nodes.push(...quoteToNodes(reply, 2));
    }

    nodes.push(...textToParagraphNodes(tweet.text));

    for (const photo of tweet.media?.photos ?? []) {
      nodes.push({
        children: [{ attrs: { src: photo.url }, tag: "img" }],
        tag: "figure",
      });
    }

    if (tweet.quote) {
      nodes.push(...quoteToNodes(tweet.quote, 1));
    }

    const metaParts = [...(tweet.createdAt ? [formatTweetTimestamp(tweet.createdAt)] : []), `@${tweet.authorUsername}`];

    nodes.push({
      children: [
        `${metaParts.join(" · ")} · `,
        { attrs: { href: `https://x.com/i/status/${tweetId}` }, children: ["View original on X"], tag: "a" },
      ],
      tag: "p",
    });

    return nodes;
  }

  export const layer: Layer.Layer<Service, never, HttpClient.HttpClient> = Layer.effect(
    Service,
    Effect.gen(function* layer() {
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
      let cachedAccessToken: string | null = null;

      const getAccessToken = Effect.fn("Telegraph.getAccessToken")(function* getAccessToken() {
        if (cachedAccessToken !== null) {
          return cachedAccessToken;
        }

        const request = yield* HttpClientRequest.post(`${TELEGRAPH_API_BASE}/createAccount`).pipe(
          HttpClientRequest.bodyJson({
            author_name: TELEGRAPH_AUTHOR_NAME,
            short_name: TELEGRAPH_AUTHOR_NAME,
          }),
          Effect.mapError(
            (cause) => new TelegraphError({ cause, message: "Failed to build Telegraph account request" }),
          ),
        );

        const response = yield* client.execute(request).pipe(
          Effect.timeout(Duration.millis(TELEGRAPH_TIMEOUT_MS)),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(CreateAccountResponseSchema)),
          Effect.mapError((cause) => new TelegraphError({ cause, message: "Failed to create Telegraph account" })),
        );

        const token = response.ok ? response.result?.access_token : undefined;

        if (token === undefined || token === "") {
          return yield* new TelegraphError({ message: "Telegraph createAccount returned no access token" });
        }

        cachedAccessToken = token;

        return token;
      });

      const publishTweetPage = Effect.fn("Telegraph.publishTweetPage")(function* publishTweetPage(
        tweetId: string,
        tweet: TweetData,
      ) {
        const title = `${tweet.authorName} (@${tweet.authorUsername})`.slice(0, MAX_TITLE_LENGTH);
        const content = buildContent(tweetId, tweet);

        return yield* Effect.gen(function* () {
          const accessToken = yield* getAccessToken();

          const request = yield* HttpClientRequest.post(`${TELEGRAPH_API_BASE}/createPage`).pipe(
            HttpClientRequest.bodyJson({
              access_token: accessToken,
              author_name: `${tweet.authorName} (@${tweet.authorUsername})`,
              author_url: `https://x.com/${tweet.authorUsername}`,
              content,
              return_content: false,
              title,
            }),
            Effect.mapError(
              (cause) => new TelegraphError({ cause, message: "Failed to build Telegraph page request" }),
            ),
          );

          const response = yield* client.execute(request).pipe(
            Effect.timeout(Duration.millis(TELEGRAPH_TIMEOUT_MS)),
            Effect.flatMap(HttpClientResponse.schemaBodyJson(CreatePageResponseSchema)),
            Effect.mapError((cause) => new TelegraphError({ cause, message: "Failed to create Telegraph page" })),
          );

          const pageUrl = response.ok ? response.result?.url : undefined;

          if (pageUrl === undefined || pageUrl === "") {
            return yield* new TelegraphError({ message: "Telegraph createPage returned no URL" });
          }

          return pageUrl;
        }).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("Failed to publish Telegraph Instant View page", { error, tweetId }),
          ),
          Effect.orElseSucceed(() => null),
        );
      });

      return Service.of({ publishTweetPage });
    }),
  );

  export const defaultLayer: Layer.Layer<Service> = layer.pipe(Layer.provide(FetchHttpClient.layer));
}
