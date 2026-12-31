// biome-ignore-all lint/style/useFilenamingConvention: TanStack file route requires "$" in filename for dynamic segments
import { COMMON_ERROR_STATUSES, onError } from "@orpc/server";
import { RPCHandler } from "@orpc/server/fetch";
import { CORSHandlerPlugin } from "@orpc/server/plugins";
import { appRouter } from "@starlight/api/routers/index";
import { createFileRoute } from "@tanstack/react-router";
import { corsOrigin, createApiContext } from "@/api.server";
import { traceRpcRequest } from "@/telemetry.server";

const rpcHandler = new RPCHandler(appRouter, {
  errorStatuses: {
    ...COMMON_ERROR_STATUSES,
    "Service not available, sorry!": 500,
    "Failed to search images": 500,
  },
  plugins: [
    new CORSHandlerPlugin({
      origin: corsOrigin,
      allowMethods: ["GET", "POST", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization", "X-Request-Id", "traceparent", "tracestate", "baggage"],
      credentials: true,
    }),
  ],
  interceptors: [
    onError((error) => {
      console.error("RPC handler error", { error });
    }),
  ],
});

async function handleRPC({ request }: { request: Request }) {
  return await traceRpcRequest(request, async () => {
    const context = createApiContext(request);

    const { matched, response } = await rpcHandler.handle(request, {
      prefix: "/api/rpc",
      context,
    });

    if (matched) {
      return response;
    }

    return new Response("Not Found", { status: 404 });
  });
}

export const Route = createFileRoute("/api/rpc/$")({
  server: {
    handlers: {
      GET: handleRPC,
      POST: handleRPC,
    },
  },
});
