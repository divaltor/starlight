import { context, propagation, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { ATTR_HTTP_RESPONSE_STATUS_CODE, ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import env from "@/env.server";

declare global {
  var starlightWebTracerProvider: TracerProvider | undefined;
  var starlightWebTelemetryShutdown: Promise<void> | undefined;
}

if (globalThis.starlightWebTracerProvider === undefined) {
  const otlpEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;

  const spanProcessors =
    otlpEndpoint !== undefined && otlpEndpoint.length > 0
      ? [
          new BatchSpanProcessor({
            exporter: new OTLPTraceExporter({
              url: `${otlpEndpoint}/v1/traces`,
              headers: Object.fromEntries(
                env.OTEL_EXPORTER_OTLP_HEADERS.split(",").flatMap((pair) => {
                  const separator = pair.indexOf("=");

                  if (separator < 1) return [];

                  const key = pair.slice(0, separator).trim();
                  const value = pair.slice(separator + 1).trim();

                  return key.length > 0 && value.length > 0 ? [[key, value] as const] : [];
                }),
              ),
            }),
          }),
        ]
      : [];

  const provider = new TracerProvider({
    resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: "starlight-web" }),
    spanProcessors,
  });

  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(
    new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }),
  );
  globalThis.starlightWebTracerProvider = provider;
}

export async function shutdownTelemetry(): Promise<void> {
  globalThis.starlightWebTelemetryShutdown ??= globalThis.starlightWebTracerProvider?.shutdown() ?? Promise.resolve();

  await globalThis.starlightWebTelemetryShutdown;
}

export async function traceRpcRequest(request: Request, handler: () => Promise<Response>): Promise<Response> {
  const parentContext = propagation.extract(context.active(), request.headers, {
    get(carrier, key) {
      return carrier.get(key) ?? undefined;
    },
    keys(carrier) {
      return [...carrier.keys()];
    },
  });

  return await context.with(
    parentContext,
    async () =>
      await trace.getTracer("starlight-web").startActiveSpan("RPC request", { kind: SpanKind.SERVER }, async (span) => {
        try {
          const response = await handler();
          span.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, response.status);

          if (response.status >= 500) {
            span.setStatus({ code: SpanStatusCode.ERROR });
          }

          return response;
        } catch (error) {
          span.setStatus({ code: SpanStatusCode.ERROR });
          span.recordException(error instanceof Error ? error : String(error));
          throw error;
        } finally {
          span.end();
        }
      }),
  );
}
