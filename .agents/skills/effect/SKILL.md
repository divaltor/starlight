---
name: effect
description: Starlight Effect v4 house conventions for service modules, layers, runtime assembly, typed errors, observability, and lint enforcement. Load when writing or reviewing any Effect TypeScript code in this repo.
---

# Effect in starlight

House rules for the Effect code in `apps/starlight/src` (bot: `ai`, `conversation`, `memory`, `media`, `stickers`, `services`), `apps/server/src/services`, and `packages/api/src/services`. For API details, read the installed `effect` source; do not rely on v2/v3 examples or memory.

## Version facts (effect 4.2.x)

- HTTP lives at `effect/http` (`FetchHttpClient`, `HttpClient`, `HttpClientRequest`, `HttpClientResponse`); there is no `effect/unstable/*`.
- Typed errors are `Schema.TaggedError`; `Schema.TaggedErrorClass` does not exist.
- Verify an unfamiliar API in `node_modules/.bun/effect@<version>/node_modules/effect/src` before using it.

## Service module anatomy

One service per file, all exports inside one `export namespace <Name>` block; imports stay at module scope:

```ts
import { Context, Effect, Layer, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

export namespace Name {
  export class NameError extends Schema.TaggedError<NameError>()("NameError", {
    cause: Schema.optional(Schema.Defect()),
    message: Schema.String,
  }) {}

  export interface Interface {
    readonly method: (input: Input) => Effect.Effect<Output, NameError>;
  }

  export class Service extends Context.Service<Service, Interface>()("starlight/Name") {}

  export const layer: Layer.Layer<Service, never, HttpClient.HttpClient> = Layer.effect(
    Service,
    Effect.gen(function* layer() {
      const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk); // bind deps once
      return Service.of({
        method: Effect.fn("Name.method")(
          function* method(input) {
            const response = yield* client.execute(HttpClientRequest.get(url));
            return yield* HttpClientResponse.schemaBodyJson(Output)(response);
          },
          Effect.mapError((cause) => new NameError({ message: "Name request failed", cause })),
        ),
      });
    }),
  );

  export const defaultLayer: Layer.Layer<Service> = layer.pipe(Layer.provide(FetchHttpClient.layer));
}
```

- Consumers import the namespace by name (`import { Exa } from "@/ai/tools/exa"`). Star imports and import aliases are lint errors.
- Top-level `await` cannot live inside a namespace body; keep such bindings as module-scope consts and re-export them.
- No module-level accessor wrappers (`export const getX = Effect.fn(...)(function* () { return yield* (yield* Service).getX() })`). Callers outside Effect write `X.Service.use((x) => x.getX(...))`.

## Errors

- Construct errors directly: `new NameError({ message, cause })`. Add a `static fromCause` only when it derives fields (as `Hindsight.HindsightError` derives `statusCode`); never one that copies its arguments.
- Fail with `return yield* new NameError(...)`, not `yield* Effect.fail(new NameError(...))`.
- The error channel never holds `unknown` or the global `Error`: every `Effect.tryPromise` `catch` returns a tagged error, even when the next step recovers with `orElseSucceed`.
- Translate transport failures into the service error at the innermost boundary with `Effect.mapError`; never leak raw `HttpClient` or `SchemaError` upward.
- Corrupt trusted data (our own DB rows) is a defect: decode with `Schema.decodeUnknownEffect(...).pipe(Effect.orDie)` inside generators, not `decodeUnknownSync`.

## Effect.fn, fnUntraced, plain functions

- `Effect.fn("Module.method")(function* method(...))` for service methods and workflows worth a span.
- `Effect.fnUntraced` for per-item hot paths (per message, per token, per row) and for setup functions whose span would end before the work it parents.
- A plain arrow returning an Effect for one-line delegation.
- Never wrap a generator twice: `Effect.fn("x")((a) => Effect.gen(function* () {...}))` becomes `Effect.fn("x")(function* x(a) {...})`.

## Runtime boundaries

- One `ManagedRuntime` per process: `apps/starlight/src/services/runtime.ts`, `apps/server/src/services/runtime.ts`. Provide layers there, never inside handlers or queue processors.
- Effect inside Promise callbacks (AI SDK tools, Pi harness hooks): capture `Effect.runPromiseWith(yield* Effect.context())` while building the layer; bare `Effect.runPromise` drops the tracer, loggers, and clock.
- Do not wrap a one-shot operation in Effect only so Promise code can `runtime.runPromise` it; Promise-only code uses `fetch`/Bun APIs directly.
- Background loops in layers: `Effect.forkScoped(loop.pipe(Effect.repeat(schedule)))`. A loop must survive defects, not just typed errors: recover per item with `Effect.catchCauseIf((cause) => !Cause.hasInterrupts(cause), (cause) => Effect.logError("...", cause))`.

## Observability

- Bot tracing is `OtelTracer.layerGlobal`: Effect spans share the global OTel context with the AI SDK, Langfuse, and Pi spans started in `instrumentation.ts`. Do not switch to Effect's `OtlpTracer`; it does not populate that context.
- Bot logs export through `OtelLogger.make` with `OtelLogger.layerLoggerProvider(createOtlpLogProcessor(...))`; the runtime flushes it on dispose. The server forwards Effect logs to pino in its runtime.
- Log a stable message plus fields: `Effect.logError("Retention failed", cause).pipe(Effect.annotateLogs({ namespaceId }))`. A `Cause` passed as a message argument becomes the record's cause.

## Enforcement

- `bun run lint` runs oxlint with `@effect/tsgo`'s `strict` preset (`effecttsgo/*` rules), ast-grep, and type checks. `oxlint.config.ts` turns off `unstable-api-usage`, `schema-number`, and `schema-class-missing-brand` with reasons.
- The `effecttsgo` plugin needs the patched oxlint binary. The root `prepare` script runs `effect-tsgo patch --no-typescript --oxlint` on install; after upgrading `oxlint` or `oxlint-tsgolint`, check the supported versions in `node_modules/@effect/tsgo/README.md` and re-run the patch. An unpatched binary fails with `Unknown plugin: 'effecttsgo'`.
- Apply Effect fixes with `oxlint --fix-suggestions` scoped to the files you touched, then review: the fixer drops comments and can merge layers where it should provide them.
- ast-grep in `script/ast-grep`: no import aliases, no `JSON.parse(x) as T`, no nested `(yield* X.Service).method()`, `Effect.die` only with `new Error(...)`, and `flatMap(() => suspend(...))` → `andThen`. Edit rules with their tests under `rule-tests/`; verify with `bun run test:ast-grep-rules`.

## Testing

- Tests run on `bun:test`. Run isolated effects with `Effect.runPromise`, providing layers in one `Effect.provide` (`Layer.provide` dependencies into the layer under test, don't chain provides).
