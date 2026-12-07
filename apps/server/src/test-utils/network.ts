import { FetchInterceptor } from "@mswjs/interceptors/fetch/web";
import { afterAll, afterEach, beforeAll, expect } from "bun:test";
import { defineNetwork, HttpNetworkFrame, InterceptorSource } from "msw/experimental";

type SourceInterceptor = ConstructorParameters<typeof InterceptorSource>[0]["interceptors"][number];

export namespace TestNetwork {
  const unhandledUrls: string[] = [];

  // msw/node intercepts at Node's socket layer, which Bun's native fetch never reaches (mswjs/msw#2811);
  // the web FetchInterceptor patches the global fetch instead.
  export const network = defineNetwork({
    sources: [
      new InterceptorSource({
        // oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- same runtime class; @mswjs/interceptors ships separate browser and node .d.ts copies of Interceptor
        interceptors: [new FetchInterceptor() as unknown as SourceInterceptor],
      }),
    ],
    onUnhandledFrame: ({ defaults, frame }) => {
      unhandledUrls.push(frame instanceof HttpNetworkFrame ? frame.data.request.url : frame.protocol);
      defaults.error();
    },
  });

  // Production code swallows many fetch errors, so an unhandled request fails the test explicitly.
  // Bun runs every test file in one process; each file enables the patched fetch only for its own tests.
  export function install() {
    beforeAll(() => {
      network.enable();
    });

    afterEach(() => {
      network.resetHandlers();
      expect(unhandledUrls.splice(0)).toEqual([]);
    });

    afterAll(() => {
      network.disable();
    });
  }
}
