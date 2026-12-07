import { EnvConfig } from "@starlight/utils/env-config";
import { Config, ConfigProvider, Effect, Schema } from "effect";
import { ModelProfile } from "@/ai/model-profile";

export interface LangfuseConfig {
  readonly baseUrl: string;
  readonly environment?: string;
  readonly publicKey: string;
  readonly secretKey: string;
}

export interface OtlpConfig {
  readonly endpoint: string;
  readonly headers: Record<string, string>;
  readonly axiomDatasets: {
    readonly traces: string;
    readonly logs: string;
  };
}

const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));
const NonEmptyTrimmed = Schema.Trim.check(Schema.isNonEmpty());

/**
 * Environment surface of the Starlight bot, declared once and validated at
 * import. Factory-shaped so tests can feed a synthetic environment instead of
 * mutating process.env.
 */
export function createBotEnv(runtimeEnv: NodeJS.ProcessEnv = process.env) {
  const raw = Effect.runSync(
    Config.all({
      STARLIGHT_BOT_TOKEN: Config.String("STARLIGHT_BOT_TOKEN"),

      DATABASE_URL: EnvConfig.url("DATABASE_URL", /^postgresql:$/u),
      REDIS_URL: EnvConfig.url("REDIS_URL", /^rediss?:$/u),

      CONVERSATION_BATCH_QUIET_MS: Config.schema(PositiveInt, "CONVERSATION_BATCH_QUIET_MS").pipe(
        Config.withDefault(1000),
      ),
      CONVERSATION_BATCH_MAX_WAIT_MS: Config.schema(PositiveInt, "CONVERSATION_BATCH_MAX_WAIT_MS").pipe(
        Config.withDefault(3000),
      ),
      RANDOM_RESPONSE_CHANCE: Config.schema(
        Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
        "RANDOM_RESPONSE_CHANCE",
      ).pipe(Config.withDefault(0.04)),
      MEMORY_RETENTION_IDLE_MS: Config.schema(PositiveInt, "MEMORY_RETENTION_IDLE_MS").pipe(
        Config.withDefault(900_000),
      ),
      MEMORY_RETENTION_MAX_PENDING_CHARS: Config.schema(PositiveInt, "MEMORY_RETENTION_MAX_PENDING_CHARS").pipe(
        Config.withDefault(8000),
      ),

      // Reject/compact a prepared request once it exceeds this size; keep reply headroom below the model limit.
      CONTEXT_COMPACTION_TRIGGER_TOKENS: Config.schema(PositiveInt, "CONTEXT_COMPACTION_TRIGGER_TOKENS").pipe(
        Config.withDefault(28_000),
      ),
      // Amount of recent and relevant context a checkpoint aims to preserve.
      CONTEXT_RETAINED_TOKEN_TARGET: Config.schema(PositiveInt, "CONTEXT_RETAINED_TOKEN_TARGET").pipe(
        Config.withDefault(6000),
      ),

      // Internal Docker service discovery does not terminate TLS.
      // oxlint-disable-next-line sonarjs/no-clear-text-protocols
      HINDSIGHT_BASE_URL: EnvConfig.url("HINDSIGHT_BASE_URL").pipe(Config.withDefault("http://hindsight:8888")),
      HINDSIGHT_API_KEY: Config.String("HINDSIGHT_API_KEY"),
      HINDSIGHT_RECALL_MAX_QUERY_TOKENS: Config.schema(PositiveInt, "HINDSIGHT_RECALL_MAX_QUERY_TOKENS").pipe(
        Config.withDefault(800),
      ),

      OPENROUTER_API_KEY: Config.schema(NonEmptyTrimmed, "OPENROUTER_API_KEY"),
      STARLIGHT_MODEL: Config.Literals(ModelProfile.modelIds, "STARLIGHT_MODEL").pipe(
        Config.withDefault(ModelProfile.ids.gemini38Flash),
      ),
      STICKER_CAPTION_MODEL: Config.schema(NonEmptyTrimmed, "STICKER_CAPTION_MODEL").pipe(
        Config.withDefault(undefined),
      ),
      STICKER_EMBEDDING_MODEL: Config.schema(NonEmptyTrimmed, "STICKER_EMBEDDING_MODEL").pipe(
        Config.withDefault("BAAI/bge-m3"),
      ),
      TOPIC_METADATA_MODEL: Config.schema(NonEmptyTrimmed, "TOPIC_METADATA_MODEL").pipe(Config.withDefault(undefined)),

      CLASSIFICATION_URL: EnvConfig.url("CLASSIFICATION_URL").pipe(Config.withDefault(undefined)),
      CLASSIFICATION_API_TOKEN: Config.schema(NonEmptyTrimmed, "CLASSIFICATION_API_TOKEN").pipe(
        Config.withDefault(undefined),
      ),

      AWS_ACCESS_KEY_ID: Config.String("AWS_ACCESS_KEY_ID"),
      AWS_SECRET_ACCESS_KEY: Config.String("AWS_SECRET_ACCESS_KEY"),
      AWS_ENDPOINT: Config.String("AWS_ENDPOINT").pipe(Config.withDefault(undefined)),

      NODE_ENV: Config.Literals(["development", "production"], "NODE_ENV").pipe(Config.withDefault("development")),
      LOG_LEVEL: Config.Literals(["trace", "debug", "info", "warn", "error", "fatal"], "LOG_LEVEL").pipe(
        Config.withDefault(undefined),
      ),

      LANGFUSE_PUBLIC_KEY: Config.String("LANGFUSE_PUBLIC_KEY").pipe(Config.withDefault(undefined)),
      LANGFUSE_SECRET_KEY: Config.String("LANGFUSE_SECRET_KEY").pipe(Config.withDefault(undefined)),
      LANGFUSE_BASE_URL: EnvConfig.url("LANGFUSE_BASE_URL").pipe(Config.withDefault("https://cloud.langfuse.com")),
      LANGFUSE_TRACING_ENVIRONMENT: Config.String("LANGFUSE_TRACING_ENVIRONMENT").pipe(Config.withDefault(undefined)),

      OTEL_EXPORTER_OTLP_ENDPOINT: Config.String("OTEL_EXPORTER_OTLP_ENDPOINT").pipe(Config.withDefault(undefined)),
      OTEL_EXPORTER_OTLP_HEADERS: Config.String("OTEL_EXPORTER_OTLP_HEADERS").pipe(Config.withDefault("")),

      // Axiom routes traces and logs by dataset header. The Axiom plan caps this
      // organization at three datasets, so logs reuse the existing events
      // dataset instead of a dedicated `starlight-logs`. Metrics are not
      // exported.
      AXIOM_TRACES_DATASET: Config.String("AXIOM_TRACES_DATASET").pipe(Config.withDefault("starlight-traces")),
      AXIOM_LOGS_DATASET: Config.String("AXIOM_LOGS_DATASET").pipe(Config.withDefault("starlight")),
    }).parse(ConfigProvider.fromEnvRecord(runtimeEnv)),
  );

  return {
    ...raw,
    // Tracing enables only when both Langfuse keys are present.
    langfuse:
      raw.LANGFUSE_PUBLIC_KEY !== undefined && raw.LANGFUSE_SECRET_KEY !== undefined
        ? {
            publicKey: raw.LANGFUSE_PUBLIC_KEY,
            secretKey: raw.LANGFUSE_SECRET_KEY,
            baseUrl: raw.LANGFUSE_BASE_URL,
            environment: raw.LANGFUSE_TRACING_ENVIRONMENT ?? raw.NODE_ENV,
          }
        : undefined,
    otlp:
      raw.OTEL_EXPORTER_OTLP_ENDPOINT === undefined
        ? undefined
        : {
            endpoint: raw.OTEL_EXPORTER_OTLP_ENDPOINT,
            headers: parseOtlpHeaders(raw.OTEL_EXPORTER_OTLP_HEADERS),
            axiomDatasets: {
              traces: raw.AXIOM_TRACES_DATASET,
              logs: raw.AXIOM_LOGS_DATASET,
            },
          },
    stickerEmbeddings:
      raw.CLASSIFICATION_URL !== undefined && raw.CLASSIFICATION_API_TOKEN !== undefined
        ? {
            apiToken: raw.CLASSIFICATION_API_TOKEN,
            baseUrl: raw.CLASSIFICATION_URL,
            model: raw.STICKER_EMBEDDING_MODEL,
          }
        : undefined,
  };
}

// Standard OpenTelemetry variables, so any OTLP/HTTP backend works (SigNoz, an
// OpenTelemetry Collector, ...). Headers use the spec format: "key=value,key2=value2".
function parseOtlpHeaders(rawHeaders: string): Record<string, string> {
  return Object.fromEntries(
    rawHeaders.split(",").flatMap((pair) => {
      const separator = pair.indexOf("=");

      if (separator < 1) return [];
      const key = pair.slice(0, separator).trim();
      const value = pair.slice(separator + 1).trim();

      return key.length > 0 && value.length > 0 ? [[key, value] as const] : [];
    }),
  );
}

export type BotEnv = ReturnType<typeof createBotEnv>;
