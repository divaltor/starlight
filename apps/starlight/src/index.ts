import { run } from "@grammyjs/runner";
import { Effect, pipe } from "effect";
import { bot } from "@/bot";
import { createBotEnv } from "@/env";
import chatMemberHandler from "@/handlers/chat-member";
import guestMessageHandler from "@/handlers/guest-message";
import messageHandler from "@/handlers/message";
import startHandler from "@/handlers/start";
import { StickersHandler } from "@/handlers/stickers";
import topicCreatedHandler from "@/handlers/topic-created";
import { createUpdateTracer, initTelemetry, shutdownTelemetry } from "@/instrumentation";
import premiumAccess from "@/middlewares/premium-access";
import startChat from "@/middlewares/start-chat";
import { runtime } from "@/services/runtime";

const env = createBotEnv();

initTelemetry({ langfuse: env.langfuse, otlp: env.otlp });

await runtime.runPromise(
  pipe(
    Effect.logInfo("Telemetry established"),
    Effect.annotateLogs({
      langfuse: env.langfuse !== undefined,
      otlp: env.otlp !== undefined,
    }),
  ),
);

bot.use(createUpdateTracer());

const boundary = bot.errorBoundary(async (error) => {
  await runtime.runPromise(
    pipe(
      Effect.logError("Unhandled bot update error"),
      Effect.annotateLogs({
        updateId: error.ctx.update.update_id,
        error: error.error instanceof Error ? (error.error.stack ?? error.error.message) : String(error.error),
      }),
    ),
  );
});

boundary.use(startChat);

boundary.use(chatMemberHandler);

boundary.use(premiumAccess);

boundary.use(startHandler);

boundary.use(StickersHandler.create(async (effect) => await runtime.runPromise(effect)));

boundary.use(guestMessageHandler);

boundary.use(topicCreatedHandler);

await bot.init();

await bot.api
  .setMyCommands(StickersHandler.GROUP_ADMIN_COMMANDS, { scope: { type: "all_chat_administrators" } })
  .catch(async (cause: unknown) => {
    await runtime.runPromise(
      pipe(
        Effect.logWarning("Failed to register group administrator bot commands"),
        Effect.annotateLogs({ error: cause instanceof Error ? cause.message : String(cause) }),
      ),
    );
  });

boundary.use(messageHandler(bot.botInfo.active_usernames ?? [bot.botInfo.username!]));

const POLLING_MAX_RETRY_MS = 1000 * 60 * 5;

// Linear backoff keeps retries within seconds of a Telegram outage ending; the default exponential one grows to hours.
const runner = run(bot, { runner: { retryInterval: "quadratic", maxRetryTime: POLLING_MAX_RETRY_MS } });

await runtime.runPromise(Effect.logInfo("Starlight bot is running"));

const shutdown = async () => {
  await runtime.runPromise(Effect.logInfo("Stopping Starlight bot"));

  if (runner.isRunning()) await runner.stop();
  await runtime.dispose();
  await shutdownTelemetry();
};

// Polling gives up after maxRetryTime or on 401/409; exit with a failure code so the process gets restarted.
runner
  .task()
  ?.catch(async (cause: unknown) => {
    await runtime.runPromise(
      pipe(
        Effect.logError("Update polling stopped"),
        Effect.annotateLogs({ error: cause instanceof Error ? (cause.stack ?? cause.message) : String(cause) }),
      ),
    );
    await shutdown();
    process.exit(1);
  })
  .catch((cause: unknown) => {
    console.error(cause);
    process.exit(1);
  });

process.once("SIGINT", () => {
  shutdown().catch((cause: unknown) => {
    console.error(cause);
  });
});

process.once("SIGTERM", () => {
  shutdown().catch((cause: unknown) => {
    console.error(cause);
  });
});
