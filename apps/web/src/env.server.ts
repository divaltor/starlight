import { EnvConfig } from "@starlight/utils/env-config";
import { Config, Effect, Schema } from "effect";

const env = Effect.runSync(
  Config.all({
    BOT_TOKEN: Config.String("BOT_TOKEN"),

    CORS_ORIGIN: Config.String("CORS_ORIGIN").pipe(Config.withDefault("http://localhost:3001")),

    COOKIE_ENCRYPTION_KEY: Config.schema(
      Schema.String.check(
        Schema.isMinLength(64, { message: "Cookie encryption key must be at least 64 characters (32 bytes hex)" }),
      ),
      "COOKIE_ENCRYPTION_KEY",
    ),
    COOKIE_ENCRYPTION_SALT: Config.schema(Schema.String.check(Schema.isMinLength(16)), "COOKIE_ENCRYPTION_SALT"),

    NODE_ENV: Config.Literals(["development", "production"], "NODE_ENV").pipe(Config.withDefault("development")),

    ML_BASE_URL: EnvConfig.url("ML_BASE_URL").pipe(Config.withDefault(undefined)),
    ML_API_TOKEN: Config.String("ML_API_TOKEN").pipe(Config.withDefault(undefined)),

    OTEL_EXPORTER_OTLP_ENDPOINT: Config.String("OTEL_EXPORTER_OTLP_ENDPOINT").pipe(Config.withDefault(undefined)),
    OTEL_EXPORTER_OTLP_HEADERS: Config.String("OTEL_EXPORTER_OTLP_HEADERS").pipe(Config.withDefault("")),

    BASE_CDN_URL: Config.String("BASE_CDN_URL").pipe(Config.withDefault("")),
  }),
);

export default env;
