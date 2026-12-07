import { Config, Effect } from "effect";
import { EnvConfig } from "./env-config";

const databaseConfig = Config.all({
  BASE_CDN_URL: Config.String("BASE_CDN_URL").pipe(Config.withDefault("")),

  DATABASE_URL: EnvConfig.url("DATABASE_URL", /^postgresql:$/u),

  NODE_ENV: Config.Literals(["development", "production"], "NODE_ENV").pipe(Config.withDefault("development")),
});

// bun test sets NODE_ENV=test; unit tests import prisma without configuring it.
const databaseEnv =
  process.env.NODE_ENV === "test"
    ? // oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- tests read env unvalidated, as env-core's skipValidation did
      (process.env as unknown as Config.Success<typeof databaseConfig>)
    : Effect.runSync(databaseConfig);

export default databaseEnv;
