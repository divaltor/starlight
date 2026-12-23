import { or, param } from "@starlight/utils/prisma/client";
import type { MemoryItemInput } from "@vectorize-io/hindsight-client";
import { Cause, Context, Effect, Layer, RcMap, Schedule, Schema, Semaphore } from "effect";
import type { ConversationKey } from "@/conversation/key";
import { Hindsight } from "@/memory/hindsight";
import { Database } from "@/services/database";

/**
 * Ships recorded observations from Postgres to Hindsight ("retain") in
 * incremental UTC-day windows and advances the retention watermark on success.
 *
 *   pending observations in Postgres
 *           │
 *           │  worker scans every 30s
 *           ▼
 *   ready when:  idleMs passed  OR  ≥ maxPendingChars  OR  correction arrived
 *           │
 *           ▼
 *   processPending
 *   (load only affected UTC days, render clean transcript,
 *    document_id: "day-YYYY-MM-DD", update_mode: "replace")
 *           │
 *           ▼
 *   Hindsight.retain ────────────▶  cloud brain
 *           │  success only
 *           ▼
 *   retentionWatermark = observation #N   ◀── the bookmark
 *
 * On failure nothing advances: the watermark only moves after a successful
 * retain round-trip, so the next scan retries the same observations.
 */
export namespace HindsightRetention {
  const NAMESPACE_CONCURRENCY = 5;
  const RETENTION_RENDER_VERSION = "conversation-retention-v2";
  const WORKER_SCAN_INTERVAL = "30 seconds";
  const REPLY_SNIPPET_CHARS = 80;
  const BARE_URL = /^https?:\/\/\S+$/iu;

  const ObservationContent = Schema.Struct({
    author: Schema.Struct({
      firstName: Schema.String,
      isBot: Schema.Boolean,
      lastName: Schema.NullOr(Schema.String),
      username: Schema.NullOr(Schema.String),
    }),
    forwarded: Schema.optional(Schema.Boolean),
    messageId: Schema.Int,
    repliedText: Schema.optional(Schema.NullOr(Schema.String)),
    reply: Schema.NullOr(Schema.Struct({ messageId: Schema.Int })),
    text: Schema.String,
    timestamp: Schema.String,
  });

  type DecodedObservation = typeof ObservationContent.Type;

  export interface WorkerOptions {
    readonly idleMs: number;
    readonly maxPendingChars: number;
  }

  export interface Interface {
    readonly flush: (key: ConversationKey.Db) => Effect.Effect<void, Database.QueryError | Hindsight.HindsightError>;
    readonly retainPending: (
      namespaceId: string,
    ) => Effect.Effect<bigint | null, Database.QueryError | Hindsight.HindsightError>;
  }

  export class Service extends Context.Service<Service, Interface>()("starlight/HindsightRetention") {}

  export const layer: Layer.Layer<Service, never, Database.Service | Hindsight.Service> = Layer.effect(
    Service,
    Effect.gen(function* make() {
      const database = yield* Database.Service;
      const hindsight = yield* Hindsight.Service;
      const locks = yield* RcMap.make({ lookup: (_namespaceId: string) => Semaphore.make(1) });

      const processPending = Effect.fn("HindsightRetention.processPending")(function* processPending(
        namespaceId: string,
      ) {
        const stored = yield* database.query(async (client) => {
          const namespace = await client.orm.public.MemoryNamespace.where({ id: namespaceId }).firstOrThrow();

          const pending = await client.orm.public.MemoryObservation.where({ namespaceId })
            .where((observation) => observation.id.gt(namespace.retentionWatermark ?? 0n))
            .orderBy((observation) => observation.id.asc())
            .select("content", "id")
            .all();

          return { namespace, pending };
        });

        if (stored.pending.length === 0) return null;

        const sourceThrough = stored.pending.at(-1)!.id;

        // Bucket by UTC day of the original message timestamp rather than Telegram messageId:
        // in forum supergroups messageId is shared across all topics, so quiet topics would
        // otherwise fragment into 1-message buckets whenever other topics are active.
        const days = [
          ...new Set(
            stored.pending.map((row) =>
              Schema.decodeUnknownSync(ObservationContent)(row.content).timestamp.slice(0, 10),
            ),
          ),
        ].toSorted();

        const dayObservations = yield* database.query(
          async (client) =>
            await client.query(
              client.raw.sql`
                SELECT content
                FROM memory_observations
                WHERE namespace_id = ${namespaceId}::uuid
                  AND left(content ->> 'timestamp', 10) = ANY(${param(days, { codecId: "pg/text@1" })}::text[])
                ORDER BY id
              `
                .returnsRow({ content: client.sql.public.memory_observations.columns.content })
                .build(),
            ),
        );

        const contents = yield* Schema.decodeUnknownEffect(Schema.Array(ObservationContent))(
          dayObservations.map((observation) => observation.content),
        ).pipe(Effect.orDie);

        const messagesByDay = new Map<string, Map<number, DecodedObservation>>();

        for (const content of contents) {
          const day = content.timestamp.slice(0, 10);
          const byId = messagesByDay.get(day) ?? new Map<number, DecodedObservation>();
          byId.set(content.messageId, content);
          messagesByDay.set(day, byId);
        }

        const items = days.flatMap((day): MemoryItemInput[] => {
          const byId = messagesByDay.get(day);

          if (byId === undefined) return [];

          const sorted = [...byId.values()].toSorted((left, right) => left.messageId - right.messageId);
          const lines = sorted.flatMap((content) => renderLine(content, byId));

          if (lines.length === 0) return [];

          return [
            {
              content: lines.join("\n"),
              context:
                "Ordered Russian Telegram group conversation for one UTC day. Authors are formatted as Name (@username). Messages tagged [forwarded] were forwarded from elsewhere and are not the sender's own statements.",
              document_id: `day-${day}`,
              metadata: {
                day,
                memory_namespace_id: stored.namespace.id,
                render_version: RETENTION_RENDER_VERSION,
                source_chat_id: stored.namespace.chatId!.toString(),
                source_thread_key: stored.namespace.threadKey!.toString(),
              },
              timestamp: new Date(sorted[0]!.timestamp),
              update_mode: "replace",
            },
          ];
        });

        if (items.length > 0) {
          yield* hindsight.retain({
            bankId: stored.namespace.ownerKey,
            items,
            operationId: Bun.randomUUIDv5(`${stored.namespace.id}:${sourceThrough}:${RETENTION_RENDER_VERSION}`, "url"),
          });
        }

        yield* database.query(
          async (client) =>
            await client.orm.public.MemoryNamespace.where({ id: stored.namespace.id })
              .where((namespace) =>
                or(namespace.retentionWatermark.isNull(), namespace.retentionWatermark.lt(sourceThrough)),
              )
              .updateAndCount({ retentionWatermark: sourceThrough }),
        );
        yield* Effect.logInfo("Hindsight conversation retention completed").pipe(
          Effect.annotateLogs({
            bankId: stored.namespace.ownerKey,
            buckets: items.length,
            namespaceId,
            pendingObservations: stored.pending.length,
          }),
        );

        return sourceThrough;
      });

      const retainPending = Effect.fn("HindsightRetention.retainPending")(function* retainPending(namespaceId: string) {
        const lock = yield* RcMap.get(locks, namespaceId);

        return yield* lock.withPermit(processPending(namespaceId));
      }, Effect.scoped);

      const flush = Effect.fn("HindsightRetention.flush")(function* flush(key: ConversationKey.Db) {
        const namespace = yield* database.query(
          async (client) =>
            await client.orm.public.MemoryNamespace.where({
              ownerKey: `conversation:${key.assistantId}:${key.chatId}:${key.threadKey}`,
            })
              .select("id")
              .first(),
        );

        if (namespace === null) return;

        while ((yield* retainPending(namespace.id)) !== null) {
          // A finalized observation can arrive after one retain completed.
        }
      });

      return Service.of({ flush, retainPending });
    }),
  );

  export function workerLayer(options: WorkerOptions): Layer.Layer<never, never, Database.Service | Service> {
    return Layer.effectDiscard(
      Effect.gen(function* make() {
        const database = yield* Database.Service;
        const retention = yield* Service;

        const retainReady = database
          .query(
            async (client) =>
              await client.query(
                client.raw.sql`
                SELECT namespace.id
                FROM memory_namespaces AS namespace
                JOIN LATERAL (
                  SELECT
                    MAX(observation.created_at) AS newest_at,
                    COALESCE(SUM(LENGTH(observation.content ->> 'text')), 0) AS pending_chars,
                    BOOL_OR(observation.kind = 'correction') AS has_correction
                  FROM memory_observations AS observation
                  WHERE observation.namespace_id = namespace.id
                    AND observation.id > COALESCE(namespace.retention_watermark, 0)
                ) AS pending ON pending.newest_at IS NOT NULL
                WHERE namespace.owner_key LIKE 'conversation:%'
                  AND (
                    pending.newest_at <= NOW() - (${options.idleMs} * INTERVAL '1 millisecond')
                    OR pending.pending_chars >= ${options.maxPendingChars}
                    OR pending.has_correction
                  )
                ORDER BY pending.newest_at ASC, namespace.id ASC
                LIMIT 100
              `
                  .returnsRow({ id: client.sql.public.memory_namespaces.columns.id })
                  .build(),
              ),
          )
          .pipe(
            // Idle scans run every 30 seconds; only scans with work get a trace.
            Effect.flatMap((namespaces) =>
              namespaces.length === 0
                ? Effect.void
                : Effect.forEach(
                    namespaces,
                    (namespace) =>
                      retention.retainPending(namespace.id).pipe(
                        // One unavailable bank or corrupt observation must not prevent unrelated conversations
                        // from progressing, nor stop the worker loop.
                        Effect.catchCauseIf(
                          // oxlint-disable-next-line sonarjs/no-nested-functions
                          (cause) => !Cause.hasInterrupts(cause),
                          // oxlint-disable-next-line sonarjs/no-nested-functions
                          (cause) =>
                            Effect.logError("Hindsight conversation retention failed", cause).pipe(
                              Effect.annotateLogs({ namespaceId: namespace.id }),
                            ),
                        ),
                      ),
                    { concurrency: NAMESPACE_CONCURRENCY, discard: true },
                  ).pipe(
                    Effect.withSpan("HindsightRetention.scan", {
                      attributes: { "memory.namespace_count": namespaces.length },
                    }),
                  ),
            ),
            Effect.catch((error) =>
              Effect.logError("Hindsight retention scan failed").pipe(
                Effect.annotateLogs({ error: error.message, errorTag: error._tag }),
              ),
            ),
          );

        yield* Effect.forkScoped(retainReady.pipe(Effect.repeat(Schedule.spaced(WORKER_SCAN_INTERVAL))));
      }),
    );
  }

  function renderLine(content: DecodedObservation, byId: ReadonlyMap<number, DecodedObservation>): string[] {
    const trimmed = content.text.trim();

    if (trimmed === "" || BARE_URL.test(trimmed)) return [];

    const handle = formatHandle(content.author);
    const forwardTag = content.forwarded === true ? " [forwarded]" : "";
    const replyTarget = content.reply === null ? undefined : byId.get(content.reply.messageId);

    const replyTag = (() => {
      if (replyTarget !== undefined) {
        const snippet = (replyTarget.text.trim() || "[media]").replaceAll(/\s+/gu, " ").slice(0, REPLY_SNIPPET_CHARS);

        return ` [reply to ${formatHandle(replyTarget.author)}: "${snippet}"]`;
      }

      if (content.repliedText != null && content.repliedText.trim() !== "") {
        const snippet = content.repliedText.trim().replaceAll(/\s+/gu, " ").slice(0, REPLY_SNIPPET_CHARS);

        return ` [reply: "${snippet}"]`;
      }

      return "";
    })();

    return [
      `[${content.timestamp.slice(0, 16)}] ${handle}${forwardTag}${replyTag}: ${trimmed.replaceAll(/\s+/gu, " ")}`,
    ];
  }

  function formatHandle(author: DecodedObservation["author"]): string {
    if (author.username !== null && author.username !== "") return `${author.firstName} (@${author.username})`;

    return author.lastName !== null && author.lastName !== ""
      ? `${author.firstName} ${author.lastName}`
      : author.firstName;
  }
}
