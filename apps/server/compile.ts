import { $ } from "bun";

// The pino-pretty transport runs in a worker thread that loads these files by path, and an AOT executable only runs
// code compiled into it, so they are extra entry points.
const pino = Bun.resolveSync("pino", import.meta.dir);

await $`bun compile --no-script src/index.ts ${Bun.resolveSync("pino/lib/worker.js", import.meta.dir)} ${Bun.resolveSync("thread-stream/lib/worker.js", pino)} ${Bun.resolveSync("pino-pretty", import.meta.dir)} --outfile dist/server`.cwd(
  import.meta.dir,
);
