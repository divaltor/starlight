import { afterEach } from "bun:test";

// bun test sets NODE_ENV=test, so env validation is skipped. Modules in the
// handler import graph still read these values at import time.
process.env.BOT_TOKEN ??= "123:test";

process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test";

// In-memory object storage for Bun's native S3 client, which bypasses fetch and
// so cannot be intercepted by MSW. Overridden (not defaulted) so a developer's
// real S3 credentials from .env can never be used by tests.
const objects = new Map<string, Uint8Array<ArrayBuffer>>();

const objectStorage = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const key = new URL(request.url).pathname;

    if (request.method === "PUT") {
      objects.set(key, new Uint8Array(await request.arrayBuffer()));

      return new Response(null, { headers: { ETag: "test" } });
    }

    const object = objects.get(key);

    if (!object) {
      return new Response(null, { status: 404 });
    }

    return new Response(request.method === "HEAD" ? null : object);
  },
});

objectStorage.unref();

process.env.AWS_ACCESS_KEY_ID = "test";

process.env.AWS_SECRET_ACCESS_KEY = "test";

process.env.AWS_ENDPOINT = objectStorage.url.toString();

afterEach(() => {
  objects.clear();
});
