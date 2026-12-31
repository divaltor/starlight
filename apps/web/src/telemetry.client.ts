import { context, propagation, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from "@opentelemetry/core";
import { StackContextManager, TracerProvider } from "@opentelemetry/sdk-trace";
import { ATTR_HTTP_RESPONSE_STATUS_CODE } from "@opentelemetry/semantic-conventions";

trace.setGlobalTracerProvider(new TracerProvider());

context.setGlobalContextManager(new StackContextManager().enable());

propagation.setGlobalPropagator(
  new CompositePropagator({ propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()] }),
);

export async function traceRpcRequest(url: string, init: RequestInit): Promise<Response> {
  const span = trace.getTracer("starlight-web").startSpan("RPC request", { kind: SpanKind.CLIENT });
  const headers = new Headers(init.headers);
  propagation.inject(trace.setSpan(context.active(), span), headers, {
    set(carrier, key, value) {
      carrier.set(key, value);
    },
  });

  try {
    const response = await fetch(url, { ...init, headers });
    span.setAttribute(ATTR_HTTP_RESPONSE_STATUS_CODE, response.status);

    return response;
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    span.recordException(error instanceof Error ? error : String(error));
    throw error;
  } finally {
    span.end();
  }
}
