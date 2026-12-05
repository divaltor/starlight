import { tool } from "ai";
import type { ToolSet } from "ai";
import { Context, Effect, Layer } from "effect";
import { z } from "zod";
import { Exa } from "@/ai/tools/exa";
import { Twitter } from "@/ai/tools/twitter";
import { Youtube } from "@/ai/tools/youtube";

export namespace ChatTools {
  const bcp47 = z.string().regex(/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/u, "Expected a BCP 47 language code");

  export interface Interface {
    readonly tools: ToolSet;
  }

  export class Service extends Context.Service<Service, Interface>()("starlight/ChatTools") {}

  export const layer: Layer.Layer<Service, never, Exa.Service | Twitter.Service | Youtube.Service> = Layer.effect(
    Service,
    Effect.gen(function* layer() {
      const exa = yield* Exa.Service;
      const twitter = yield* Twitter.Service;
      const youtube = yield* Youtube.Service;
      // The layer's context carries the app tracer and loggers; bare `Effect.runPromise` would drop both.
      const run = Effect.runPromiseWith(yield* Effect.context());

      const tools = {
        read_url: tool({
          description:
            "Read a URL: fetches a web page, an X/Twitter post thread (up to 4 ancestors oldest-first; hasMore means earlier posts were omitted; no replies below), or a public YouTube video transcript (timestamped captions with title/author; optional BCP 47 lang; truncated:true means tail cut). If a YouTube transcript fails, report that it could not be retrieved instead of falling back to web_search.",
          inputSchema: z.object({
            lang: bcp47.optional(),
            maxCharacters: z.number().int().positive().max(6000).optional(),
            url: z.url(),
          }),
          execute: async (input, options) => {
            if (Twitter.urlPattern.test(input.url)) {
              return await run(twitter.read(input.url), { signal: options.abortSignal });
            }

            if (Youtube.urlPattern.test(input.url)) {
              return await run(youtube.read({ lang: input.lang, signal: options.abortSignal, url: input.url }), {
                signal: options.abortSignal,
              });
            }

            return await exa.fetch({ maxCharacters: input.maxCharacters, url: input.url }, options.abortSignal);
          },
        }),
        web_search: tool({
          description:
            "Search the web for current, niche, ambiguous, or uncertain factual information. Never use this to inspect, identify, or summarize a specific YouTube video, including as a fallback when read_url fails.",
          inputSchema: z.object({
            numResults: z.number().int().positive().max(5).default(3),
            query: Exa.searchQuery,
          }),
          execute: async (input, options) => await exa.search(input, options.abortSignal),
        }),
      } satisfies ToolSet;

      return Service.of({ tools });
    }),
  );
}
