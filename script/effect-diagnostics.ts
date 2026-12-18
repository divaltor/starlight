// Effect diagnostics from the @effect/tsgo `strict` preset. They used to run inside the Effect-patched oxlint;
// `bun lint` has no Effect plugin, so they run through the language service CLI instead.
import { strict } from "@effect/tsgo/oxlint-presets";

// `effect/http` is marked unstable in v4 yet is the only HTTP client; JSON numbers can't be NaN, so `Schema.Finite`
// adds nothing over `Schema.Number`; tagged errors are already discriminated by `_tag`, so a brand type argument on
// every class is ceremony.
const DISABLED_RULES = new Set(["unstableApiUsage", "schemaNumber", "schemaClassMissingBrand"]);
const PROJECTS = ["apps/server", "apps/starlight", "apps/web", "packages/api", "packages/utils"];

const diagnosticSeverity = Object.fromEntries(
  Object.entries(strict.rules ?? {}).map(([rule, severity]) => {
    const name = rule.replace("effecttsgo/", "").replaceAll(/-[a-z]/gu, (match) => match[1]!.toUpperCase());

    return [name, DISABLED_RULES.has(name) ? "off" : severity];
  }),
);

const exitCodes = await Promise.all(
  PROJECTS.map(
    async (project) =>
      await Bun.spawn(
        [
          "bunx",
          "effect-tsgo",
          "diagnostics",
          "--project",
          `${process.cwd()}/${project}/tsconfig.json`,
          "--lspconfig",
          JSON.stringify({ diagnosticSeverity }),
          "--format",
          "pretty",
        ],
        { stdout: "inherit", stderr: "inherit" },
      ).exited,
  ),
);

process.exitCode = Math.max(...exitCodes);
