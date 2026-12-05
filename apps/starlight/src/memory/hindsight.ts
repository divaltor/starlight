import { createClient, createConfig, HindsightClient, sdk } from "@vectorize-io/hindsight-client";
import type { MemoryItemInput, RecallResult } from "@vectorize-io/hindsight-client";
import { Cache, Context, Duration, Effect, Exit, Layer, Schedule, Schema } from "effect";

/**
 * Thin wrapper around the external Hindsight service (the "cloud brain").
 *
 *   Hindsight.retain  ──▶ "remember this transcript" (async op, polled
 *                          every 2s, one retry on failure, 10min timeout)
 *   Hindsight.recall  ──▶ "what do you remember about X?" → relevant facts
 *
 * Before either call, the cache lazily creates the conversation's memory
 * bank with the retain mission ("extract durable facts, ignore greetings
 * and banter"); it runs once per bank per process, deduplicated via an
 * initialization cache so concurrent calls don't race or cancel each other.
 */
export namespace Hindsight {
  const LEGACY_PROFILE_ID = "profile";
  const OPERATION_POLL_INTERVAL_MS = 2000;
  const OPERATION_TIMEOUT_MS = 600_000;
  const REQUEST_TIMEOUT_MS = 60_000;

  const RETAIN_MISSION = `Extract durable, factual memories from a multi-member Russian Telegram group chat.
1. Write all extracted facts in Russian (keeping technical terms and brand names as written).
2. Always identify chat members by their canonical handle \`Name (@username)\` from the transcript. Never create separate entities for transliterated variants (e.g. Vlad vs Влад) and never create generic entities such as "user", "author", or "participant".
3. Never extract trivial metadata facts such as "X is a participant/human/non-bot user in the chat", "X shared a link", or bare URL posts.
4. Messages tagged [forwarded], forwarded news or channel alerts ("BREAKING:", "❗Source:", "⚡️", "🔥", "#alert"), quotes, and copypasta are not the sender's personal life or opinion. Extract only what a member personally states about themselves, their real preferences, work, skills, possessions, plans, commitments, or concrete decisions.
5. Resolve first-person language to the named author and preserve exact attribution. Mentioned, quoted, and replied-to people are not the author. Never invent assistant or bot behavior.
6. Ignore greetings, jokes, sarcasm, hyperbolic insults, political rants, one-off banter, weak personality inferences, unsupported sensitive traits, and resolved or outdated state. If a window has no durable facts, extract nothing.
7. Include only concrete named entities (chat members by canonical handle, real companies, products, places), never common nouns, numbers, or dates.`;

  export interface Options {
    readonly apiKey: string;
    readonly baseUrl: string;
  }

  export interface RetainInput {
    readonly bankId: string;
    readonly items: readonly MemoryItemInput[];
    readonly operationId: string;
  }

  export interface RecallInput {
    readonly bankId: string;
    readonly maxTokens: number;
    readonly query: string;
  }

  export class HindsightError extends Schema.TaggedError<HindsightError>()("HindsightError", {
    cause: Schema.optional(Schema.Defect()),
    message: Schema.String,
    retryable: Schema.Boolean,
  }) {
    static fromCause(message: string, cause: unknown) {
      const statusCode =
        cause instanceof Error && "statusCode" in cause && typeof cause.statusCode === "number"
          ? cause.statusCode
          : undefined;

      return new HindsightError({
        cause,
        message,
        retryable: statusCode === undefined || statusCode === 408 || statusCode === 429 || statusCode >= 500,
      });
    }
  }

  export interface Interface {
    readonly recall: (input: RecallInput) => Effect.Effect<readonly RecallResult[], HindsightError>;
    readonly retain: (input: RetainInput) => Effect.Effect<void, HindsightError>;
  }

  export class Service extends Context.Service<Service, Interface>()("starlight/Hindsight") {}

  export function layer(options: Options): Layer.Layer<Service> {
    return Layer.effect(Service, make(options));
  }

  const make = Effect.fn("Hindsight.make")(function* make(options: Options) {
    const headers = { Authorization: `Bearer ${options.apiKey}` };
    const client = new HindsightClient({ apiKey: options.apiKey, baseUrl: options.baseUrl });
    const generatedClient = createClient(createConfig({ baseUrl: options.baseUrl, headers }));

    const banks = yield* Cache.makeWith(
      (bankId: string) =>
        Effect.tryPromise({
          try: async (signal) => {
            if (!bankId.startsWith("conversation:")) throw new Error(`Unsupported Hindsight bank: ${bankId}`);
            await client.createBank(bankId, {
              enableObservations: false,
              enableReranking: true,
              retainMission: RETAIN_MISSION,
              signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
            });

            const configured = await sdk.updateBankConfig({
              body: {
                updates: {
                  enable_auto_consolidation: false,
                  memory_defense: {
                    enabled: true,
                    rules: [{ action: "redact", on: "sensitive_data" }],
                  },
                },
              },
              client: generatedClient,
              path: { bank_id: bankId },
              signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
            });

            if (configured.error !== undefined) {
              throw new Error(`Hindsight bank configuration failed: ${JSON.stringify(configured.error)}`);
            }

            const models = await client.listMentalModels(bankId, {
              detail: "metadata",
              signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
            });

            if (models.items.some((model) => model.id === LEGACY_PROFILE_ID)) {
              const deleted = await sdk.deleteMentalModel({
                client: generatedClient,
                path: { bank_id: bankId, mental_model_id: LEGACY_PROFILE_ID },
                signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
              });

              if (deleted.error !== undefined && deleted.response?.status !== 404) {
                throw new Error(`Hindsight legacy profile deletion failed: ${JSON.stringify(deleted.error)}`);
              }
            }
          },
          catch: (cause) => HindsightError.fromCause("Failed to initialize Hindsight bank", cause),
        }),
      {
        capacity: Infinity,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      },
    );

    const retain = Effect.fn("Hindsight.retain")(function* retain(
      input: RetainInput,
    ): Effect.fn.Return<void, HindsightError> {
      yield* Cache.get(banks, input.bankId);

      const submission = yield* Effect.tryPromise({
        try: async (signal) =>
          await client.retainBatch(input.bankId, [...input.items], {
            async: true,
            operationId: input.operationId,
            signal,
          }),
        catch: (cause) => HindsightError.fromCause("Failed to retain Hindsight memories", cause),
      }).pipe(
        Effect.timeout(Duration.millis(REQUEST_TIMEOUT_MS)),
        Effect.mapError(foldTimeout("Failed to retain Hindsight memories")),
      );

      const operationIds =
        submission.operation_ids ??
        (submission.operation_id === null || submission.operation_id === undefined ? [] : [submission.operation_id]);

      if (operationIds.length === 0) {
        yield* Effect.fail(HindsightError.fromCause("Hindsight async retain returned no operation ID", submission));
      }

      // oxlint-disable-next-line github/array-foreach -- Effect.forEach, not Array.prototype.forEach
      yield* Effect.forEach(operationIds, (operationId) => waitForOperation(input.bankId, operationId), {
        concurrency: "unbounded",
        discard: true,
      }).pipe(
        Effect.timeout(Duration.millis(OPERATION_TIMEOUT_MS)),
        Effect.mapError(foldTimeout("Hindsight retain timed out waiting for operations")),
        Effect.withSpan("Hindsight retain", { attributes: { "memory.item_count": input.items.length } }),
      );
    });

    const recall = Effect.fn("Hindsight.recall")(function* recall(input: RecallInput) {
      yield* Cache.get(banks, input.bankId);

      const response = yield* Effect.tryPromise({
        try: async (signal) =>
          await client.recall(input.bankId, input.query, {
            budget: "low",
            includeEntities: false,
            maxTokens: input.maxTokens,
            preferObservations: false,
            signal,
            types: ["world"],
          }),
        catch: (cause) => HindsightError.fromCause("Failed to recall Hindsight memory", cause),
      }).pipe(
        Effect.timeout(Duration.millis(REQUEST_TIMEOUT_MS)),
        Effect.mapError(foldTimeout("Failed to recall Hindsight memory")),
        Effect.withSpan("Hindsight recall"),
      );

      return response.results;
    });

    const waitForOperation = Effect.fn("Hindsight.waitForOperation")(function* waitForOperation(
      bankId: string,
      operationId: string,
    ): Effect.fn.Return<void, HindsightError> {
      const poll = Effect.tryPromise({
        try: async (signal) =>
          await sdk.getOperationStatus({
            client: generatedClient,
            path: { bank_id: bankId, operation_id: operationId },
            signal,
          }),
        catch: (cause) => HindsightError.fromCause(`Hindsight operation ${operationId} lookup failed`, cause),
      }).pipe(
        Effect.timeout(Duration.millis(REQUEST_TIMEOUT_MS)),
        Effect.mapError(foldTimeout(`Hindsight operation ${operationId} lookup failed`)),
        Effect.flatMap((response) =>
          response.data === undefined
            ? Effect.fail(HindsightError.fromCause(`Hindsight operation ${operationId} lookup failed`, response.error))
            : Effect.succeed(response.data),
        ),
        Effect.repeat({
          schedule: Schedule.spaced(Duration.millis(OPERATION_POLL_INTERVAL_MS)),
          while: (operation) => operation.status === "pending" || operation.status === "processing",
        }),
      );

      const initial = yield* poll;

      if (initial.status === "completed") return yield* Effect.void;

      if (initial.status !== "failed") {
        return yield* Effect.fail(
          HindsightError.fromCause(
            `Hindsight operation ${operationId} ${initial.status}: ${initial.error_message}`,
            initial.error_message,
          ),
        );
      }

      const retry = yield* Effect.tryPromise({
        try: async (signal) =>
          await sdk.retryOperation({
            client: generatedClient,
            path: { bank_id: bankId, operation_id: operationId },
            signal,
          }),
        catch: (cause) => HindsightError.fromCause(`Hindsight operation ${operationId} retry failed`, cause),
      }).pipe(
        Effect.timeout(Duration.millis(REQUEST_TIMEOUT_MS)),
        Effect.mapError(foldTimeout(`Hindsight operation ${operationId} retry failed`)),
      );

      if (retry.data === undefined) {
        return yield* Effect.fail(
          HindsightError.fromCause(`Hindsight operation ${operationId} retry failed`, retry.error),
        );
      }

      const retried = yield* poll;

      if (retried.status !== "completed") {
        return yield* Effect.fail(
          HindsightError.fromCause(
            `Hindsight operation ${operationId} ${retried.status}: ${retried.error_message}`,
            retried.error_message,
          ),
        );
      }

      return yield* Effect.void;
    });

    return Service.of({ recall, retain });
  });

  function foldTimeout(message: string) {
    return (cause: unknown) => (cause instanceof HindsightError ? cause : HindsightError.fromCause(message, cause));
  }
}
