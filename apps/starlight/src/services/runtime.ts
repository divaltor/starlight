import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import { OtelLogger, OtelTracer, Resource } from "@effect/opentelemetry";
import { Layer, Logger, ManagedRuntime, References } from "effect";
import { FetchHttpClient } from "effect/http";
import type { LogLevel } from "effect/LogLevel";
import { ChatTools } from "@/ai/chat-tools";
import { DialogueContinuation } from "@/ai/dialogue-continuation";
import { GuestReply } from "@/ai/guest-reply";
import { Model } from "@/ai/model";
import { TopicMetadata } from "@/ai/topic-metadata";
import { fileApi } from "@/bot";
import { Conversation } from "@/conversation/conversation";
import { TelegramDelivery } from "@/conversation/delivery";
import { createBotEnv } from "@/env";
import { createOtlpLogProcessor } from "@/instrumentation";
import { Hindsight } from "@/memory/hindsight";
import { HindsightRetention } from "@/memory/hindsight-retention";
import { Memory } from "@/memory/memory";
import { Media } from "@/media/media";
import { Database } from "@/services/database";
import { Stickers } from "@/stickers/stickers";
import { Exa } from "@/ai/tools/exa";
import { Twitter } from "@/ai/tools/twitter";
import { Youtube } from "@/ai/tools/youtube";

const env = createBotEnv();

const LOG_LEVELS: Record<string, LogLevel> = {
  debug: "Debug",
  error: "Error",
  fatal: "Fatal",
  info: "Info",
  trace: "Trace",
  warn: "Warn",
};

function parseLogLevel(name: string): LogLevel {
  return LOG_LEVELS[name.toLowerCase()] ?? "Info";
}

const production = env.NODE_ENV === "production";

const resource = Resource.layer({ serviceName: "starlight-bot" });

const loggers = [production ? Logger.consoleJson : Logger.consolePretty(), Logger.tracerLogger];

const logging = Layer.mergeAll(
  env.otlp === undefined
    ? Logger.layer(loggers)
    : Logger.layer([...loggers, OtelLogger.make]).pipe(
        Layer.provide(OtelLogger.layerLoggerProvider(createOtlpLogProcessor(env.otlp))),
        Layer.provide(resource),
      ),
  Layer.succeed(References.MinimumLogLevel)(parseLogLevel(env.LOG_LEVEL ?? (production ? "info" : "debug"))),
);

const chatTools = ChatTools.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(Exa.defaultLayer, Twitter.layer, Youtube.layer(env.REDIS_URL))),
);

const replies = GuestReply.layer.pipe(Layer.provideMerge(Model.defaultLayer(env.OPENROUTER_API_KEY)));

const topicMetadata = TopicMetadata.layer.pipe(
  Layer.provide(
    Model.defaultLayer(env.OPENROUTER_API_KEY, {
      ...TopicMetadata.profile,
      model: env.TOPIC_METADATA_MODEL ?? TopicMetadata.profile.model,
    }),
  ),
);

const decisions = createOpenRouter({
  apiKey: env.OPENROUTER_API_KEY,
  appName: "Starlight",
  compatibility: "strict",
});

const decisionModel = decisions.evaluationModel("liquid/d1.3-ultra");

const dialogueContinuation = DialogueContinuation.layer(decisionModel);

const database = Database.layer(env.DATABASE_URL);

const tracing =
  env.langfuse === undefined && env.otlp === undefined
    ? Layer.empty
    : OtelTracer.layerGlobal.pipe(Layer.provide(resource));

const observability = Layer.mergeAll(logging, tracing);

const infrastructure = Layer.provide(
  Layer.mergeAll(
    chatTools,
    replies,
    topicMetadata,
    dialogueContinuation,
    TelegramDelivery.layer(env.STARLIGHT_BOT_TOKEN),
    Hindsight.layer({ apiKey: env.HINDSIGHT_API_KEY, baseUrl: env.HINDSIGHT_BASE_URL }),
    Media.layer({
      accessKeyId: env.AWS_ACCESS_KEY_ID,
      endpoint: env.AWS_ENDPOINT,
      secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
      telegramApi: fileApi,
    }),
    Stickers.layer({
      captionModel: env.STICKER_CAPTION_MODEL,
      decisionModel,
      embeddings: env.stickerEmbeddings,
      openRouterApiKey: env.OPENROUTER_API_KEY,
      telegramApi: fileApi,
    }),
    Conversation.optionsLayer({
      contextCompactionTriggerTokens: env.CONTEXT_COMPACTION_TRIGGER_TOKENS,
      contextRetainedTokenTarget: env.CONTEXT_RETAINED_TOKEN_TARGET,
      databaseUrl: env.DATABASE_URL,
      maxWaitMs: env.CONVERSATION_BATCH_MAX_WAIT_MS,
      openRouterApiKey: env.OPENROUTER_API_KEY,
      quietMs: env.CONVERSATION_BATCH_QUIET_MS,
      recallMaxQueryTokens: env.HINDSIGHT_RECALL_MAX_QUERY_TOKENS,
    }),
  ).pipe(Layer.provideMerge(database)),
  FetchHttpClient.layer,
);

const hindsightRetention = HindsightRetention.layer.pipe(Layer.provideMerge(infrastructure));
const memory = Memory.layer.pipe(Layer.provideMerge(hindsightRetention), Layer.provideMerge(infrastructure));
const conversation = Conversation.layer.pipe(Layer.provideMerge(memory), Layer.provideMerge(infrastructure));
const domain = Layer.mergeAll(infrastructure, memory, hindsightRetention, conversation);

const background = Layer.mergeAll(
  HindsightRetention.workerLayer({
    idleMs: env.MEMORY_RETENTION_IDLE_MS,
    maxPendingChars: env.MEMORY_RETENTION_MAX_PENDING_CHARS,
  }),
).pipe(Layer.provideMerge(domain), Layer.provideMerge(observability));

export const runtime = ManagedRuntime.make(Layer.mergeAll(observability, background));
