import { expect, test } from "bun:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { tool } from "ai";
import { z } from "zod";
import { ChatReply } from "@/ai/chat-reply";
import type { TelegramDelivery } from "@/conversation/delivery";
import { Dispatch } from "@/conversation/dispatch";
import { LaneDoc } from "@/conversation/lane-doc";
import { Reply } from "@/conversation/reply";

// Our product must bound all research output per reply, including concurrent tools, because
// independent allowances can otherwise multiply the context budget by the number of calls.
test("test_research_output_stays_within_reply_budget_when_tools_finish_together", async () => {
  const started = Promise.withResolvers<null>();
  const executed: number[] = [];
  const outputs: string[] = [];
  const faux = fauxProvider({ models: [{ id: "faux-1" }], provider: "faux" });
  faux.setResponses([
    fauxAssistantMessage(
      [1, 2, 3, 4].map((id) => fauxToolCall("research", { id }, { id: `research-${id}` })),
      { stopReason: "toolUse" },
    ),
    (context) => {
      outputs.push(
        ...context.messages.flatMap((message) =>
          message.role === "toolResult" && !message.isError
            ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
            : [],
        ),
      );

      return fauxAssistantMessage(fauxToolCall(Reply.FINAL_OUTPUT, { replies: [{ type: "ignore" }] }), {
        stopReason: "toolUse",
      });
    },
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  registry.install(
    Reply.extension({
      delivery: Dispatch.task({
        deliver: async () => await Promise.resolve({ receipt: { telegramMessageId: null } }),
        random: () => 0,
      }),
      findStickers: async () => await Promise.resolve([]),
      flushMemory: async () => {
        await Promise.resolve();
      },
      loadMedia: async () => await Promise.resolve([]),
      research: {
        research: tool({
          inputSchema: z.object({ id: z.number() }),
          execute: async (args) => {
            executed.push(args.id);

            if (executed.length === 3) started.resolve(null);
            await started.promise;

            return 'é"\n'.repeat(20_000);
          },
        }),
      },
      resolveSticker: async () => await Promise.resolve(null),
      summarize: async () => await Promise.resolve(""),
    }),
  );
  const harness = await Harness.open(new MemoryStorage(), { models, registry }, BACKGROUND_CONTEXT);

  try {
    const conversation = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { modelId: "faux-1", provider: "faux" } },
      init: async (tx, conversationId) => {
        const lane = await tx.doc(LaneDoc.token, conversationId);
        lane.key = { assistantId: 1, chatId: 42, threadKey: 0 };
        const run = await tx.doc(Reply.runDoc, conversationId);
        run.marker = "question";
      },
    });

    const submission = await conversation.submit({ content: "question", type: "input" }, BACKGROUND_CONTEXT);
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    expect(settled.status).toBe("done");
    expect(executed.toSorted((left, right) => left - right)).toEqual([1, 2, 3]);
    expect(outputs).toHaveLength(3);
    expect(
      outputs.reduce((bytes, output) => bytes + new TextEncoder().encode(output).byteLength, 0),
    ).toBeLessThanOrEqual(ChatReply.maxToolOutputBytes);
    expect(outputs.join("")).toContain("é");
    expect(outputs.join("")).not.toContain("�");
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});

// Our product must resolve sticker IDs against live packs at final_output time, reject unknown
// or multiple stickers, and keep Telegram file_id out of the persisted transcript.
test("test_sticker_tool_resolves_live_id_redacts_file_id_and_rejects_invalid_sticker_outputs", async () => {
  const delivered: TelegramDelivery.Action[] = [];
  const toolErrors: string[] = [];
  const seenMetadata: string[] = [];
  const faux = fauxProvider({ models: [{ id: "faux-1" }], provider: "faux" });

  faux.setResponses([
    (context) => {
      const metadata = context.messages.find(
        (message) =>
          message.role === "user" &&
          Array.isArray(message.content) &&
          message.content[0]?.type === "text" &&
          message.content[0].text.startsWith("TRUSTED REQUEST METADATA"),
      );

      if (metadata !== undefined && Array.isArray(metadata.content) && metadata.content[0]?.type === "text") {
        seenMetadata.push(metadata.content[0].text);
      }

      return fauxAssistantMessage(fauxToolCall(Reply.FIND_STICKERS, {}), { stopReason: "toolUse" });
    },
    fauxAssistantMessage(
      fauxToolCall(Reply.FINAL_OUTPUT, {
        replies: [
          { stickerId: "fuid_1", type: "sticker" },
          { stickerId: "fuid_2", type: "sticker" },
        ],
      }),
      { stopReason: "toolUse" },
    ),
    (context) => {
      const lastResult = context.messages.findLast((message) => message.role === "toolResult");

      if (lastResult !== undefined && lastResult.content[0]?.type === "text") {
        toolErrors.push(lastResult.content[0].text);
      }

      return fauxAssistantMessage(
        fauxToolCall(Reply.FINAL_OUTPUT, {
          replies: [{ stickerId: "removed_id", type: "sticker" }],
        }),
        { stopReason: "toolUse" },
      );
    },
    (context) => {
      const lastResult = context.messages.findLast((message) => message.role === "toolResult");

      if (lastResult !== undefined && lastResult.content[0]?.type === "text") {
        toolErrors.push(lastResult.content[0].text);
      }

      return fauxAssistantMessage(
        fauxToolCall(Reply.FINAL_OUTPUT, {
          replies: [
            { replyTo: 10, text: "классика", type: "text" },
            { replyTo: null, stickerId: "fuid_1", type: "sticker" },
          ],
        }),
        { stopReason: "toolUse" },
      );
    },
  ]);

  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();

  registry.install(
    Reply.extension({
      delivery: Dispatch.task({
        deliver: async (input) => {
          delivered.push(input.action);

          return await Promise.resolve({ receipt: { telegramMessageId: 200 + delivered.length } });
        },
        random: () => 0,
      }),
      findStickers: async (setNames) => {
        expect(setNames).toEqual(["pack_a"]);

        return await Promise.resolve([{ caption: "горящий дом", emoji: "🌟", id: "fuid_1" }]);
      },
      flushMemory: async () => {
        await Promise.resolve();
      },
      loadMedia: async () => await Promise.resolve([]),
      research: {},
      resolveSticker: async (_setNames, fileUniqueId) =>
        await Promise.resolve(
          fileUniqueId === "fuid_1" ? { caption: "горящий дом", emoji: "🌟", fileId: "SECRET_TELEGRAM_FILE_ID" } : null,
        ),
      summarize: async () => await Promise.resolve(""),
    }),
  );

  const clock = { now: 0 };

  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      now: () => clock.now,
      onWake: (wake) => {
        if (wake.at === undefined || wake.at <= clock.now) return;
        clock.now = wake.at;
        harness.resume();
      },
      registry,
    },
    BACKGROUND_CONTEXT,
  );

  try {
    const conversation = await harness.root(BACKGROUND_CONTEXT, {
      agent: { model: { modelId: "faux-1", provider: "faux" } },
      init: async (tx, conversationId) => {
        const lane = await tx.doc(LaneDoc.token, conversationId);
        lane.key = { assistantId: 1, chatId: -1001, threadKey: 0 };
        const run = await tx.doc(Reply.runDoc, conversationId);
        run.currentDate = "2026-12-07";
        run.isPrivate = false;
        run.marker = "прод упал";
        run.stickerSets = ["pack_a"];
        run.stickerStatus = "available";
      },
    });

    const submission = await conversation.submit(
      { content: [{ text: "прод упал", type: "text" }], type: "input" },
      BACKGROUND_CONTEXT,
    );

    const settled = await submission.wait(BACKGROUND_CONTEXT);
    expect(settled.status).toBe("done");
    expect(seenMetadata[0]).toContain("Group stickers: available");
    expect(toolErrors[0]).toContain("at most one sticker");
    expect(toolErrors[1]).toContain("Unknown or removed stickerId");
    expect(delivered).toEqual([
      { replyTo: 10, text: "классика", type: "text" },
      { caption: "горящий дом", emoji: "🌟", fileId: "SECRET_TELEGRAM_FILE_ID", replyTo: null, type: "sticker" },
    ]);

    const entries = await harness.commit(
      async (tx) => await tx.scanEntries({ conversationId: conversation.id, order: "descending" }, 16),
      BACKGROUND_CONTEXT,
    );

    const transcriptText = entries.items
      .flatMap((entry) => entry.model ?? [])
      .filter(
        (message): message is ToolResultMessage =>
          message.role === "toolResult" && message.toolName === Reply.FINAL_OUTPUT,
      )
      .flatMap((message) => message.content)
      .flatMap((part) => (part.type === "text" ? [part.text] : []))
      .join("\n");

    expect(transcriptText).toContain("горящий дом");
    expect(transcriptText).not.toContain("SECRET_TELEGRAM_FILE_ID");
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
});
