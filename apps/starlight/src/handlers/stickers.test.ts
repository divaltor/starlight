import { expect, test } from "bun:test";
import { Effect, Layer, ManagedRuntime } from "effect";
import { Bot } from "grammy";
import type { ChatMember, Update } from "grammy/types";
import { z } from "zod";
import { StickersHandler } from "@/handlers/stickers";
import { Stickers } from "@/stickers/stickers";

const getChatMemberBodySchema = z.object({
  chat_id: z.number(),
  user_id: z.number(),
});

const sendMessageBodySchema = z.object({
  chat_id: z.number(),
  ephemeral_message_parameters: z
    .object({
      receiver_user_id: z.number().optional(),
    })
    .optional(),
  reply_parameters: z
    .object({
      ephemeral_message_id: z.number().optional(),
      message_id: z.number().optional(),
    })
    .optional(),
  text: z.string(),
});

type SendMessagePayload = z.infer<typeof sendMessageBodySchema>;

function createHarness(options: {
  readonly addManualSet?: Stickers.Interface["addManualSet"];
  readonly failEphemeralSend?: boolean;
  readonly memberStatus?: ChatMember["status"];
}) {
  const getChatMemberCalls: z.infer<typeof getChatMemberBodySchema>[] = [];
  const sendMessageCalls: SendMessagePayload[] = [];
  const addedCalls: { readonly chatId: number; readonly setName: string }[] = [];
  let fellThrough = false;

  const stickersLayer = Layer.succeed(Stickers.Service)({
    addManualSet: (chatId, setName) => {
      addedCalls.push({ chatId, setName });

      if (options.addManualSet !== undefined) return options.addManualSet(chatId, setName);

      return Effect.succeed({
        setName,
        status: "added",
        stickerCount: 12,
        title: "Test Pack",
      });
    },
    catalog: () => Effect.succeed([]),
    chatSets: () => Effect.succeed([]),
    recordAppearance: () => Effect.void,
    resolve: () => Effect.succeed(null),
    syncNativeSet: () => Effect.void,
  });

  const testRuntime = ManagedRuntime.make(stickersLayer);

  const bot = new Bot("123456:TEST_TOKEN", {
    botInfo: {
      allows_users_to_create_topics: false,
      can_connect_to_business: false,
      can_join_groups: true,
      can_manage_bots: false,
      can_read_all_group_messages: true,
      first_name: "Starlight",
      has_main_web_app: false,
      has_topic_sidebar: false,
      has_topics_enabled: false,
      id: 999,
      is_bot: true,
      needs_inline_query_location: false,
      supports_guest_queries: false,
      supports_inline_queries: false,
      supports_join_request_queries: false,
      username: "starlight_test_bot",
    },
    client: {
      fetch: async (url: string | URL, init?: { readonly body?: unknown }) => {
        const method = String(url).split("/").at(-1);
        const rawBody = typeof init?.body === "string" ? init.body : "{}";

        if (method === "getChatMember") {
          const parsed = getChatMemberBodySchema.parse(JSON.parse(rawBody));
          getChatMemberCalls.push(parsed);

          return await Promise.resolve(
            Response.json({
              ok: true,
              result: {
                status: options.memberStatus ?? "member",
                user: { first_name: "User", id: parsed.user_id, is_bot: false },
              },
            }),
          );
        }

        if (method === "sendMessage") {
          const parsed = sendMessageBodySchema.parse(JSON.parse(rawBody));
          sendMessageCalls.push(parsed);

          if (options.failEphemeralSend === true && parsed.ephemeral_message_parameters !== undefined) {
            return await Promise.resolve(
              Response.json(
                {
                  description: "Bad Request: not enough rights to send ephemeral messages",
                  error_code: 400,
                  ok: false,
                },
                { status: 400 },
              ),
            );
          }

          return await Promise.resolve(
            Response.json({
              ok: true,
              result: {
                chat: { id: parsed.chat_id, title: "Group", type: "supergroup" },
                date: 1_700_000_000,
                message_id: parsed.ephemeral_message_parameters === undefined ? 55 : 0,
                text: parsed.text,
              },
            }),
          );
        }

        throw new Error(`Unexpected Telegram API method: ${method}`);
      },
    },
  });

  bot.use(StickersHandler.create(async (effect) => await testRuntime.runPromise(effect)));
  bot.use(async () => {
    fellThrough = true;
    await Promise.resolve();
  });

  return {
    addedCalls,
    bot,
    dispose: async () => {
      await testRuntime.dispose();
    },
    didFallThrough: () => fellThrough,
    getChatMemberCalls,
    sendMessageCalls,
  };
}

function makeCommandUpdate(input: {
  readonly chatId?: number;
  readonly ephemeralMessageId?: number;
  readonly fromId?: number;
  readonly fromIsBot?: boolean;
  readonly repliedStickerSetName?: string;
  readonly senderChatId?: number;
  readonly text: string;
}): Update {
  const chatId = input.chatId ?? -100_123_456;
  const commandLength = input.text.split(/\s+/u)[0]!.length;

  return {
    message: {
      chat: { id: chatId, title: "Friends", type: "supergroup" },
      date: 1_700_000_000,
      entities: [{ length: commandLength, offset: 0, type: "bot_command" }],
      ...(input.ephemeralMessageId !== undefined && { ephemeral_message_id: input.ephemeralMessageId }),
      from: {
        first_name: "Vlad",
        id: input.fromId ?? 42,
        is_bot: input.fromIsBot ?? false,
      },
      message_id: input.ephemeralMessageId === undefined ? 10 : 0,
      ...(input.repliedStickerSetName !== undefined && {
        reply_to_message: {
          chat: { id: chatId, title: "Friends", type: "supergroup" },
          date: 1_699_999_900,
          from: { first_name: "Peer", id: 77, is_bot: false },
          message_id: 9,
          // oxlint-disable-next-line sonarjs/no-undefined-assignment -- Telegram ReplyMessage requires an explicitly undefined nested reply
          reply_to_message: undefined,
          sticker: {
            emoji: "✨",
            file_id: "sticker_file_id",
            file_unique_id: "sticker_unique_id",
            height: 512,
            is_animated: false,
            is_video: false,
            set_name: input.repliedStickerSetName,
            type: "regular",
            width: 512,
          },
        },
      }),
      ...(input.senderChatId !== undefined && {
        sender_chat: { id: input.senderChatId, title: "Friends", type: "supergroup" },
      }),
      text: input.text,
    },
    update_id: 1,
  };
}

// Our product must register /addstickers as a Telegram ephemeral command so invocations stay hidden from the group.
test("test_declares_addstickers_as_ephemeral_group_admin_command", () => {
  expect(StickersHandler.GROUP_ADMIN_COMMANDS).toEqual([
    expect.objectContaining({
      command: "addstickers",
      is_ephemeral: true,
    }),
  ]);
});

// Our product must allow only the group chat owner (creator) to add sticker packs, reply ephemerally
// to ephemeral invocations, support both arguments and sticker replies, and stop propagation to chat admission.
test("test_addstickers_allows_group_owner_with_ephemeral_reply_and_supports_reply_to_sticker", async () => {
  const harness = createHarness({ memberStatus: "creator" });

  try {
    await harness.bot.handleUpdate(
      makeCommandUpdate({
        ephemeralMessageId: 777,
        fromId: 42,
        text: "/addstickers https://t.me/addstickers/MyPack",
      }),
    );

    expect(harness.addedCalls).toEqual([{ chatId: -100_123_456, setName: "MyPack" }]);
    expect(harness.didFallThrough()).toBe(false);

    expect(harness.sendMessageCalls[0]).toMatchObject({
      chat_id: -100_123_456,
      ephemeral_message_parameters: { receiver_user_id: 42 },
      reply_parameters: { ephemeral_message_id: 777 },
    });
    expect(harness.sendMessageCalls[0]?.text).toContain("Test Pack");

    // Replying to a sticker with bare /addstickers adds that sticker's pack.
    await harness.bot.handleUpdate(
      makeCommandUpdate({
        ephemeralMessageId: 778,
        fromId: 42,
        repliedStickerSetName: "RepliedPack",
        text: "/addstickers",
      }),
    );

    expect(harness.addedCalls).toEqual([
      { chatId: -100_123_456, setName: "MyPack" },
      { chatId: -100_123_456, setName: "RepliedPack" },
    ]);

    // An explicit invalid argument must not silently fall back to the replied sticker's pack.
    await harness.bot.handleUpdate(
      makeCommandUpdate({
        ephemeralMessageId: 779,
        fromId: 42,
        repliedStickerSetName: "RepliedPack",
        text: "/addstickers https://t.me/addemoji/NotAStickerPack",
      }),
    );

    expect(harness.addedCalls).toHaveLength(2);
  } finally {
    await harness.dispose();
  }
});

// Our product must reject non-owner administrators, regular members, and anonymous senders
// so only the verified group owner can modify a chat's available sticker packs.
test.each([
  { label: "administrator", memberStatus: "administrator" as const },
  { label: "member", memberStatus: "member" as const },
])("test_addstickers_rejects_non_owner_$label_ephemerally", async ({ memberStatus }) => {
  const harness = createHarness({ memberStatus });

  try {
    await harness.bot.handleUpdate(
      makeCommandUpdate({
        ephemeralMessageId: 801,
        fromId: 55,
        text: "/addstickers MyPack",
      }),
    );

    expect(harness.addedCalls).toEqual([]);
    expect(harness.didFallThrough()).toBe(false);

    expect(harness.sendMessageCalls[0]).toMatchObject({
      ephemeral_message_parameters: { receiver_user_id: 55 },
      reply_parameters: { ephemeral_message_id: 801 },
    });
    expect(harness.sendMessageCalls[0]?.text).toContain("владелец");
  } finally {
    await harness.dispose();
  }
});

// Our product must reject anonymous group senders without calling getChatMember or sending ephemeral
// replies to GroupAnonymousBot, because Telegram hides the real user ID behind the group bot.
test("test_addstickers_rejects_anonymous_group_sender_without_ephemeral_bot_target", async () => {
  const harness = createHarness({ memberStatus: "creator" });

  try {
    await harness.bot.handleUpdate(
      makeCommandUpdate({
        chatId: -100_123_456,
        fromId: 1_087_968_824,
        fromIsBot: true,
        senderChatId: -100_123_456,
        text: "/addstickers MyPack",
      }),
    );

    expect(harness.addedCalls).toEqual([]);
    expect(harness.getChatMemberCalls).toEqual([]);

    expect(harness.sendMessageCalls[0]?.ephemeral_message_parameters).toBeUndefined();
    expect(harness.sendMessageCalls[0]?.text).toContain("анонимность");
  } finally {
    await harness.dispose();
  }
});

// Our product must fall back to a regular reply only for non-ephemeral invocations when the bot lacks
// rights to initiate ephemeral messages, and must never leak an ephemeral command's reply publicly.
test("test_addstickers_falls_back_only_for_non_ephemeral_invocations", async () => {
  const harness = createHarness({ failEphemeralSend: true, memberStatus: "creator" });

  try {
    await harness.bot.handleUpdate(
      makeCommandUpdate({
        fromId: 42,
        text: "/addstickers MyPack",
      }),
    );

    expect(harness.sendMessageCalls).toHaveLength(2);
    expect(harness.sendMessageCalls[0]?.ephemeral_message_parameters).toEqual({ receiver_user_id: 42 });
    expect(harness.sendMessageCalls[1]?.ephemeral_message_parameters).toBeUndefined();
    expect(harness.sendMessageCalls[1]?.reply_parameters).toEqual({ message_id: 10 });

    const beforeCount = harness.sendMessageCalls.length;
    let rejection: unknown = null;

    await harness.bot
      .handleUpdate(
        makeCommandUpdate({
          ephemeralMessageId: 900,
          fromId: 42,
          text: "/addstickers MyPack",
        }),
      )
      .catch((cause: unknown) => {
        rejection = cause;
      });

    expect(rejection).toBeInstanceOf(Error);

    const afterSendCalls = harness.sendMessageCalls.slice(beforeCount);
    expect(afterSendCalls).toHaveLength(1);
    expect(afterSendCalls[0]?.ephemeral_message_parameters).toEqual({ receiver_user_id: 42 });
  } finally {
    await harness.dispose();
  }
});
