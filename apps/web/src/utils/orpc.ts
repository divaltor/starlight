import { createORPCClient, RPCJsonSerializer } from "@orpc/client";
import { RPCLink } from "@orpc/client/fetch";
import { createRouterClient } from "@orpc/server";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import type { AppRouterClient } from "@starlight/api/routers/index";
import { appRouter } from "@starlight/api/routers/index";
import { defaultShouldDehydrateQuery, QueryClient } from "@tanstack/react-query";
import { createIsomorphicFn } from "@tanstack/react-start";
import { getRequest } from "@tanstack/react-start/server";
import { retrieveRawInitData } from "@telegram-apps/sdk-react";
import { z } from "zod";
import { createApiContext } from "@/api.server";

const serializer = new RPCJsonSerializer();

const serializedDataSchema = z.object({
  json: z.unknown(),
  meta: z.array(z.tuple([z.string()], z.union([z.string(), z.number()]))).optional(),
});

export function createQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: {
        queryKeyHashFn: (queryKey) => JSON.stringify(serializer.serializeJson(queryKey)),
        staleTime: 60 * 1000,
      },
      dehydrate: {
        shouldDehydrateQuery: (query) => defaultShouldDehydrateQuery(query) || query.state.status === "pending",
        serializeData: (data) => serializer.serializeJson(data),
      },
      hydrate: {
        deserializeData: (data: z.input<typeof serializedDataSchema>) => {
          const serialized = serializedDataSchema.parse(data);

          return serializer.deserializeJson(serialized);
        },
      },
    },
  });
}

export const queryClient = createQueryClient();

const getORPCClient = createIsomorphicFn()
  .server(() =>
    createRouterClient(appRouter, {
      context: () => {
        const request = getRequest();

        return createApiContext(request);
      },
    }),
  )
  .client((): AppRouterClient => {
    let rawInitData: string;

    try {
      rawInitData = retrieveRawInitData() ?? "";
    } catch {
      rawInitData = "";
    }

    return createORPCClient(
      new RPCLink({
        url: "/api/rpc",
        headers: {
          Authorization: rawInitData,
        },
        fetch: async (request, init) => {
          const telemetry = await import("@/telemetry.client");

          return await telemetry.traceRpcRequest(request, init);
        },
      }),
    );
  });

export const client: AppRouterClient = getORPCClient();

export const orpc = createTanstackQueryUtils(client);
