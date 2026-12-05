import { Context, Effect, Layer, Schema } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

export namespace Twitter {
  const MAX_POSTS = 4;
  const FETCH_TIMEOUT_MS = 5000;

  export const urlPattern =
    /^https?:\/\/(?:(?:www|mobile)\.)?(?:x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com)\/(?:\w+|i\/web)\/status\/\d+(?:[/?#].*)?$/iu;

  const postSchema = Schema.Struct({
    id: Schema.String,
    url: Schema.String,
    text: Schema.String,
    author: Schema.Struct({ name: Schema.String, screen_name: Schema.String }),
    created_at: Schema.String,
    replying_to_status: Schema.optional(Schema.NullOr(Schema.String)),
    media: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          photos: Schema.optional(Schema.Array(Schema.Struct({ url: Schema.String }))),
          videos: Schema.optional(Schema.Array(Schema.Struct({ url: Schema.String, thumbnail_url: Schema.String }))),
        }),
      ),
    ),
    article: Schema.optional(Schema.NullOr(Schema.Struct({ title: Schema.String, preview_text: Schema.String }))),
  });

  const tweetSchema = Schema.Struct({
    ...postSchema.fields,
    quote: Schema.optional(Schema.NullOr(postSchema)),
  });

  const responseSchema = Schema.Struct({
    code: Schema.Number,
    message: Schema.String,
    tweet: Schema.optional(Schema.NullOr(tweetSchema)),
  });

  export interface Thread {
    readonly hasMore: boolean;
    readonly posts: readonly (typeof tweetSchema.Type)[];
  }

  export class TwitterError extends Schema.TaggedError<TwitterError>()("TwitterError", {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  }) {
    static fromCause(input: { message: string; cause: unknown }) {
      return new TwitterError(input);
    }
  }

  export interface Interface {
    readonly read: (url: string) => Effect.Effect<Thread, TwitterError>;
  }

  export class Service extends Context.Service<Service, Interface>()("starlight/Twitter") {}

  export const layer: Layer.Layer<Service, never, HttpClient.HttpClient> = Layer.effect(
    Service,
    Effect.gen(function* layer() {
      const client = yield* HttpClient.HttpClient;

      const fetchPost = Effect.fn("Twitter.fetchPost")(function* fetchPost(id: string) {
        const data = yield* client.get(`https://api.fxtwitter.com/status/${encodeURIComponent(id)}`).pipe(
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap((response) => response.json),
          Effect.flatMap(Schema.decodeUnknownEffect(responseSchema)),
          Effect.timeout(FETCH_TIMEOUT_MS),
          Effect.mapError((cause) => TwitterError.fromCause({ message: "Failed to read post from FxTwitter", cause })),
        );

        if (data.code !== 200 || !data.tweet) {
          return yield* new TwitterError({ message: `FxTwitter post unavailable: ${data.message}` });
        }

        return data.tweet;
      });

      const readChain = Effect.fn("Twitter.readChain")(function* readChain(
        id: string,
        remaining: number,
      ): Effect.fn.Return<Thread, TwitterError> {
        const post = yield* fetchPost(id);

        if (post.replying_to_status == null || post.replying_to_status === "" || remaining === 1) {
          return { posts: [post], hasMore: Boolean(post.replying_to_status) };
        }

        const parent = yield* readChain(post.replying_to_status, remaining - 1);

        return { posts: [...parent.posts, post], hasMore: parent.hasMore };
      });

      return Service.of({
        read: Effect.fn("Twitter.read")(function* read(url: string) {
          const id = /\/status\/(?<id>\d+)/iu.exec(new URL(url).pathname)?.groups?.id;

          if (id === undefined || id === "") {
            return yield* new TwitterError({ message: "Expected an X/Twitter post URL" });
          }

          return yield* readChain(id, MAX_POSTS);
        }),
      });
    }),
  );
}
