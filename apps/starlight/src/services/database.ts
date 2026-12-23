import { createDatabaseClient } from "@starlight/utils/prisma/client";
import type { DatabaseClient, DatabaseTransaction } from "@starlight/utils/prisma/client";
import { Context, Effect, Layer, Schema } from "effect";

export namespace Database {
  export class QueryError extends Schema.TaggedError<QueryError>()("QueryError", {
    cause: Schema.Defect(),
    message: Schema.String,
  }) {}

  export class TransactionError extends Schema.TaggedError<TransactionError>()("TransactionError", {
    cause: Schema.Defect(),
    message: Schema.String,
  }) {}

  export class StartupError extends Schema.TaggedError<StartupError>()("DatabaseStartupError", {
    cause: Schema.Defect(),
    message: Schema.String,
  }) {}

  export interface Interface {
    readonly query: <A>(operation: (client: DatabaseClient) => Promise<A>) => Effect.Effect<A, QueryError>;
    readonly transaction: <A>(
      operation: (client: DatabaseTransaction) => Promise<A>,
    ) => Effect.Effect<A, TransactionError>;
  }

  export class Service extends Context.Service<Service, Interface>()("starlight/Database") {}

  export function layer(connectionString: string): Layer.Layer<Service, StartupError> {
    return Layer.effect(
      Service,
      Effect.gen(function* make() {
        const client = createDatabaseClient(connectionString);

        yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: async () => {
              // connect() only creates the pool, so an unreachable server shows up on the first query
              await client.query(client.raw.sql`SELECT 1 AS ok`.returnsRow({ ok: "pg/int4@1" }).build());
            },
            catch: (cause) => new StartupError({ cause, message: "Failed to connect to PostgreSQL" }),
          }),
          () =>
            Effect.promise(async () => {
              await client.close();
            }),
        );

        const query: Interface["query"] = (operation) =>
          Effect.tryPromise({
            try: async () => await operation(client),
            catch: (cause) => new QueryError({ cause, message: "Database query failed" }),
          });

        const transaction: Interface["transaction"] = (operation) =>
          Effect.tryPromise({
            try: async () => await client.transaction(operation),
            catch: (cause) => new TransactionError({ cause, message: "Database transaction failed" }),
          }).pipe(Effect.uninterruptible);

        return Service.of({ query, transaction });
      }),
    );
  }
}
