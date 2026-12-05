import { createMCPClient } from "@ai-sdk/mcp";
import type { CallToolResult } from "@ai-sdk/mcp";
import { Config, Context, Effect, Layer, Option, Redacted, Schema } from "effect";
import { z } from "zod";
import { Youtube } from "@/ai/tools/youtube";

export namespace Exa {
  export const searchQuery = z
    .string()
    .min(3)
    .max(300)
    .refine(
      (query) => !(query.match(/https?:\/\/[^\s"'<>]+/giu) ?? []).some((url) => Youtube.urlPattern.test(url)),
      "Use read_url for YouTube URLs",
    );
  const DEFAULT_MCP_URL = "https://mcp.exa.ai/mcp";
  const ENABLED_TOOLS = ["web_search_exa", "web_fetch_exa"] as const;

  const toolDefinitions = {
    web_fetch_exa: {
      inputSchema: z.object({
        maxCharacters: z.number().int().positive().max(6000).optional(),
        urls: z.array(z.url()).length(1),
      }),
    },
    web_search_exa: {
      inputSchema: z.object({
        numResults: z.number().int().positive().max(5).default(3),
        query: searchQuery,
      }),
    },
  };

  type McpFetchArgs = z.infer<typeof toolDefinitions.web_fetch_exa.inputSchema>;

  type McpSearchArgs = z.infer<typeof toolDefinitions.web_search_exa.inputSchema>;

  export interface FetchInput {
    readonly maxCharacters?: number;
    readonly url: string;
  }

  export interface SearchInput {
    readonly numResults?: number;
    readonly query: string;
  }

  const RATE_LIMIT_PATTERN = /free\s+(?:mcp\s+|plan\s+)?rate limit/iu;

  // Exa signals free-tier exhaustion as a successful tool result, never as a
  // thrown transport error (observed trace 4e7ce778/52728809c282f741:
  // _meta["ai.exa/rateLimited"]===true with isError:false). One typed check
  // on CallToolResult covers the retry decision; other failures propagate.
  function isRateLimitedResult(output: CallToolResult): boolean {
    if (output._meta?.["ai.exa/rateLimited"] === true) return true;

    if (!("content" in output) || !Array.isArray(output.content)) return false;

    return output.content.some((item) => {
      const text = z.object({ type: z.literal("text"), text: z.string() }).safeParse(item);

      return text.success && RATE_LIMIT_PATTERN.test(text.data.text);
    });
  }

  export class ExaError extends Schema.TaggedError<ExaError>()("ExaError", {
    cause: Schema.optional(Schema.Defect()),
    message: Schema.String,
  }) {
    static fromCause(message: string, cause: unknown) {
      return new ExaError({ cause, message });
    }
  }

  export interface Interface {
    readonly fetch: (input: FetchInput, signal?: AbortSignal) => Promise<CallToolResult>;
    readonly search: (input: SearchInput, signal?: AbortSignal) => Promise<CallToolResult>;
  }

  export class Service extends Context.Service<Service, Interface>()("starlight/Exa") {}

  export const layer: Layer.Layer<Service, ExaError> = Layer.effect(
    Service,
    Effect.gen(function* layer() {
      const configuredApiKey = yield* Config.option(Config.Redacted("EXA_API_KEY"));
      const configuredMcpUrl = yield* Config.String("EXA_MCP_URL").pipe(Config.withDefault(DEFAULT_MCP_URL));

      const apiKey = configuredApiKey.pipe(
        Option.flatMap((value) => {
          const key = Redacted.value(value).trim();

          return key ? Option.some(key) : Option.none();
        }),
      );

      const mcpUrl = new URL(configuredMcpUrl.trim() || DEFAULT_MCP_URL);
      mcpUrl.searchParams.set("tools", ENABLED_TOOLS.join(","));
      const targetUrl = mcpUrl.toString();

      const freeClient = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: async () =>
            await createMCPClient({
              transport: {
                type: "http",
                url: targetUrl,
              },
            }),
          catch: (cause) => ExaError.fromCause("Failed to connect to Exa MCP", cause),
        }),
        (mcpClient) =>
          Effect.promise(async () => {
            await mcpClient.close();
          }),
      );

      const freeDiscovered = yield* Effect.tryPromise({
        try: async () => await freeClient.tools({ schemas: toolDefinitions }),
        catch: (cause) => ExaError.fromCause("Failed to load Exa MCP tools", cause),
      });

      if (ENABLED_TOOLS.some((name) => freeDiscovered[name]?.execute === undefined)) {
        return yield* new ExaError({ message: "Required Exa MCP tool is unavailable" });
      }

      const paidKey = Option.isSome(apiKey) ? apiKey.value : null;

      const runPaid = async (
        key: string,
        name: (typeof ENABLED_TOOLS)[number],
        args: McpFetchArgs | McpSearchArgs,
        signal?: AbortSignal,
      ): Promise<CallToolResult> => {
        const paidClient = await createMCPClient({
          transport: {
            headers: { "x-api-key": key },
            type: "http",
            url: targetUrl,
          },
        });

        try {
          return await paidClient.callTool({ arguments: { ...args }, name, options: { signal } });
        } finally {
          await paidClient.close();
        }
      };

      // Free route is the default; a rate-limited call retries once with the
      // API key on an ephemeral paid client, then the next call starts free again.
      const runFreeOrPaid = async (
        name: (typeof ENABLED_TOOLS)[number],
        args: McpFetchArgs | McpSearchArgs,
        signal?: AbortSignal,
      ): Promise<CallToolResult> => {
        const freeCall = async () => await freeClient.callTool({ arguments: { ...args }, name, options: { signal } });

        if (paidKey === null) return await freeCall();
        const first = await freeCall();

        if (!isRateLimitedResult(first)) return first;

        return await runPaid(paidKey, name, args, signal);
      };

      return Service.of({
        fetch: async (input, signal) =>
          await runFreeOrPaid(
            "web_fetch_exa",
            {
              ...(input.maxCharacters !== undefined && { maxCharacters: input.maxCharacters }),
              urls: [input.url],
            },
            signal,
          ),
        search: async (input, signal) =>
          await runFreeOrPaid("web_search_exa", { numResults: input.numResults ?? 3, query: input.query }, signal),
      });
    }).pipe(
      // Config failures join the service error channel as typed ExaErrors.
      Effect.catchTag("ConfigError", (cause) => Effect.fail(ExaError.fromCause("Invalid Exa configuration", cause))),
    ),
  );

  export const defaultLayer: Layer.Layer<Service, ExaError> = layer;
}
