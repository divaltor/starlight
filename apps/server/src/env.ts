import { EnvConfig } from "@starlight/utils/env-config";
import { Config, Effect, Schema } from "effect";

const envConfig = Config.all({
  BOT_TOKEN: Config.String("BOT_TOKEN"),

  DATABASE_URL: EnvConfig.url("DATABASE_URL", /^postgresql:$/u),
  REDIS_URL: EnvConfig.url("REDIS_URL", /^rediss?:$/u),

  COOKIE_ENCRYPTION_KEY: Config.schema(
    Schema.String.check(
      Schema.isMinLength(64, { message: "Cookie encryption key must be at least 64 characters (32 bytes hex)" }),
    ),
    "COOKIE_ENCRYPTION_KEY",
  ),
  COOKIE_ENCRYPTION_SALT: Config.schema(Schema.String.check(Schema.isMinLength(16)), "COOKIE_ENCRYPTION_SALT"),

  YOUTUBE_DL_PATH: Config.String("YOUTUBE_DL_PATH").pipe(Config.withDefault("yt-dlp")),

  AWS_ACCESS_KEY_ID: Config.String("AWS_ACCESS_KEY_ID"),
  AWS_SECRET_ACCESS_KEY: Config.String("AWS_SECRET_ACCESS_KEY"),
  AWS_ENDPOINT: Config.String("AWS_ENDPOINT").pipe(Config.withDefault(undefined)),

  NODE_ENV: Config.Literals(["development", "production"], "NODE_ENV").pipe(Config.withDefault("development")),
  LOG_LEVEL: Config.Literals(["trace", "debug", "info", "warn", "error", "fatal"], "LOG_LEVEL").pipe(
    Config.withDefault(undefined),
  ),

  ML_BASE_URL: EnvConfig.url("ML_BASE_URL").pipe(Config.withDefault(undefined)),
  ML_API_TOKEN: Config.String("ML_API_TOKEN").pipe(Config.withDefault(undefined)),
  ENABLE_CLASSIFICATION: Config.Boolean("ENABLE_CLASSIFICATION").pipe(Config.withDefault(false)),
  ENABLE_EMBEDDINGS: Config.Boolean("ENABLE_EMBEDDINGS").pipe(Config.withDefault(false)),

  SUPERVISOR_IDS: EnvConfig.telegramIds("SUPERVISOR_IDS"),
  WHITELIST_CHAT_IDS: EnvConfig.telegramIds("WHITELIST_CHAT_IDS", { allowNegative: true }),

  BASE_FRONTEND_URL: Config.String("BASE_FRONTEND_URL").pipe(Config.withDefault("")),
  BASE_CDN_URL: Config.String("BASE_CDN_URL").pipe(Config.withDefault("")),
});

// bun test sets NODE_ENV=test; unit tests import the full env transitively
// (logger) without configuring it, so validation stays production-only.
const env =
  process.env.NODE_ENV === "test"
    ? // oxlint-disable-next-line anti-slop/no-chained-type-assertions, typescript/no-unsafe-type-assertion -- tests read env unvalidated, as env-core's skipValidation did
      (process.env as unknown as Config.Success<typeof envConfig>)
    : Effect.runSync(envConfig);

export default env;
