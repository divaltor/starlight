import { expect, test } from "bun:test";
import { Effect } from "effect";
import { GrammyError } from "grammy";
import type { Sticker as TelegramSticker, StickerSet } from "grammy/types";
import { Stickers } from "@/stickers/stickers";

interface MemorySetRow {
  ignored: boolean;
  senders: Set<number>;
  setName: string;
  source: "manual" | "native" | "observed";
  stickers: Set<string>;
  useCount: number;
}

function createMemoryStore() {
  const captions = new Map<string, string>();
  const chatSets = new Map<number, Map<string, MemorySetRow>>();

  const setsFor = (chatId: number) => {
    const existing = chatSets.get(chatId);

    if (existing !== undefined) return existing;
    const created = new Map<string, MemorySetRow>();
    chatSets.set(chatId, created);

    return created;
  };

  const store: Stickers.Store = {
    addManualSet: (chatId, setName) =>
      Effect.sync(() => {
        const sets = setsFor(chatId);
        const existing = sets.get(setName);

        if (
          existing !== undefined &&
          !existing.ignored &&
          (existing.source === "manual" || existing.source === "native")
        ) {
          return { alreadyActive: true };
        }

        if (existing !== undefined) {
          existing.ignored = false;
          existing.source = "manual";

          return { alreadyActive: false };
        }

        sets.set(setName, {
          ignored: false,
          senders: new Set(),
          setName,
          source: "manual",
          stickers: new Set(),
          useCount: 0,
        });

        return { alreadyActive: false };
      }),
    listChatSets: (chatId) =>
      Effect.sync(() =>
        [...setsFor(chatId).values()].map((row): Stickers.StoredChatSet => ({
          ignored: row.ignored,
          senderCount: row.senders.size,
          setName: row.setName,
          source: row.source,
          stickerCount: row.stickers.size,
          useCount: row.useCount,
        })),
      ),
    readCaptions: (fileUniqueIds) =>
      Effect.sync(() => {
        const result = new Map<string, string>();

        for (const id of fileUniqueIds) {
          const caption = captions.get(id);

          if (caption !== undefined) result.set(id, caption);
        }

        return result;
      }),
    recordAppearance: (input) =>
      Effect.sync(() => {
        const sets = setsFor(input.chatId);
        const existing = sets.get(input.setName);

        if (existing === undefined) {
          sets.set(input.setName, {
            ignored: false,
            senders: new Set(input.senderId === null ? [] : [input.senderId]),
            setName: input.setName,
            source: "observed",
            stickers: new Set([input.fileUniqueId]),
            useCount: 1,
          });

          return;
        }

        if (input.senderId !== null) existing.senders.add(input.senderId);
        existing.stickers.add(input.fileUniqueId);
        existing.useCount += 1;
      }),
    saveCaptions: (entries) =>
      Effect.sync(() => {
        for (const [id, caption] of entries.entries()) {
          if (!captions.has(id)) captions.set(id, caption);
        }
      }),
    syncNativeSet: (chatId, setName) =>
      Effect.sync(() => {
        const sets = setsFor(chatId);

        for (const row of sets.values()) {
          if (row.source !== "native" || row.setName === setName) continue;

          if (row.useCount > 0) row.source = "observed";
          else sets.delete(row.setName);
        }

        if (setName === null) return;
        const existing = sets.get(setName);

        if (existing !== undefined) {
          existing.source = "native";

          return;
        }

        sets.set(setName, {
          ignored: false,
          senders: new Set(),
          setName,
          source: "native",
          stickers: new Set(),
          useCount: 0,
        });
      }),
  };

  return { captions, setsFor, store };
}

function makeSticker(input: {
  readonly emoji: string;
  readonly fileId: string;
  readonly fileUniqueId: string;
  readonly isVideo?: boolean;
  readonly thumbnailFileId?: string;
}): TelegramSticker {
  return {
    emoji: input.emoji,
    file_id: input.fileId,
    file_unique_id: input.fileUniqueId,
    height: 512,
    is_animated: false,
    is_video: input.isVideo ?? false,
    ...(input.thumbnailFileId !== undefined && {
      thumbnail: {
        file_id: input.thumbnailFileId,
        file_unique_id: `${input.fileUniqueId}_thumb`,
        height: 128,
        width: 128,
      },
    }),
    type: "regular",
    width: 512,
  };
}

// Our product must promote shared observed packs once multiple members use distinct stickers
// while excluding single-sticker meme packs, and always include non-ignored native and manual packs.
test("test_chat_sets_combines_native_manual_and_promoted_observed_packs_while_filtering_noise", async () => {
  const memory = createMemoryStore();

  memory.setsFor(-1001).set("manual_pack", {
    ignored: false,
    senders: new Set(),
    setName: "manual_pack",
    source: "manual",
    stickers: new Set(),
    useCount: 0,
  });
  memory.setsFor(-1001).set("blocked_pack", {
    ignored: true,
    senders: new Set([1, 2, 3]),
    setName: "blocked_pack",
    source: "observed",
    stickers: new Set(["b1", "b2", "b3", "b4", "b5", "b6"]),
    useCount: 99,
  });

  const layer = Stickers.layerWithDeps({
    captionBatch: () => Effect.succeed(new Map()),
    downloadThumbnail: () => Effect.succeed(null),
    store: memory.store,
    telegramApi: {
      getChat: async () => await Promise.resolve({ sticker_set_name: "native_pack" }),
      getStickerSet: async (name) =>
        await Promise.resolve({ name, sticker_type: "regular", stickers: [], title: name }),
    },
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const stickers = yield* Stickers.Service;

      // Single-sticker spam pack (10 uses across 3 senders, only 1 unique sticker) must not be promoted.
      for (const senderId of [1, 2, 3, 1, 2, 3]) {
        yield* stickers.recordAppearance({
          chatId: -1001,
          fileUniqueId: "only_one",
          senderId,
          setName: "one_meme_pack",
        });
      }

      // Shared group pack (2 senders, 6 unique stickers) must be promoted automatically.
      for (let index = 0; index < 6; index++) {
        yield* stickers.recordAppearance({
          chatId: -1001,
          fileUniqueId: `shared_${index}`,
          senderId: index % 2 === 0 ? 1 : 2,
          setName: "shared_pack",
        });
      }

      expect(yield* stickers.chatSets(-1001)).toEqual(["manual_pack", "native_pack", "shared_pack"]);
    }).pipe(Effect.provide(layer)),
  );
});

// Our product must reflect live Telegram sticker pack additions, removals, and emoji edits
// immediately without re-captioning unchanged stickers, and degrade to emoji-only on caption error.
test("test_sticker_catalog_reflects_live_pack_edits_reuses_stored_captions_and_degrades_on_caption_failure", async () => {
  const memory = createMemoryStore();
  const captionedBatches: string[][] = [];
  let failCaptioning = false;

  let livePack: TelegramSticker[] = [
    makeSticker({ emoji: "🚬", fileId: "file_1", fileUniqueId: "u1" }),
    makeSticker({ emoji: "🌟", fileId: "file_2", fileUniqueId: "u2", isVideo: true, thumbnailFileId: "thumb_2" }),
  ];

  const layer = Stickers.layerWithDeps({
    captionBatch: (items) => {
      captionedBatches.push(items.map((item) => item.fileUniqueId));

      if (failCaptioning) return Effect.succeed(new Map());

      return Effect.succeed(new Map(items.map((item) => [item.fileUniqueId, `desc_${item.fileUniqueId}`])));
    },
    downloadThumbnail: () => Effect.succeed({ bytes: new Uint8Array([1, 2, 3]), mimeType: "image/webp" }),
    store: memory.store,
    telegramApi: {
      getChat: async () => await Promise.resolve({}),
      getStickerSet: async (name) =>
        await Promise.resolve({ name, sticker_type: "regular", stickers: livePack, title: name }),
    },
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const stickers = yield* Stickers.Service;

      const initial = yield* stickers.catalog(["shared_pack"]);
      expect(initial).toEqual([
        { caption: "desc_u1", emoji: "🚬", id: "u1" },
        { caption: "desc_u2", emoji: "🌟", id: "u2" },
      ]);
      expect(captionedBatches).toEqual([["u1", "u2"]]);

      // Live pack changes take effect immediately (no stale cache): u1 removed, u2 emoji edited, u3 added.
      failCaptioning = true;
      livePack = [
        makeSticker({ emoji: "🔥", fileId: "file_2", fileUniqueId: "u2", isVideo: true, thumbnailFileId: "thumb_2" }),
        makeSticker({ emoji: "🤡", fileId: "file_3", fileUniqueId: "u3" }),
      ];

      const updated = yield* stickers.catalog(["shared_pack"]);
      expect(updated).toEqual([
        { caption: "desc_u2", emoji: "🔥", id: "u2" },
        { caption: "", emoji: "🤡", id: "u3" },
      ]);
      // Only the newly added sticker was sent for captioning; unchanged u2 reused its stored caption.
      expect(captionedBatches).toEqual([["u1", "u2"], ["u3"]]);

      // Removed sticker cannot be resolved at send time; active sticker resolves with its live fileId.
      expect(yield* stickers.resolve(["shared_pack"], "u1")).toBeNull();
      expect(yield* stickers.resolve(["shared_pack"], "u2")).toEqual({
        caption: "desc_u2",
        emoji: "🔥",
        fileId: "file_2",
      });
    }).pipe(Effect.provide(layer)),
  );
});

// Our product must accept Telegram sticker pack links and short names while rejecting emoji packs,
// non-Telegram URLs, and malformed names so manual additions never query bogus identifiers.
test.each([
  ["MyPack_1", "MyPack_1"],
  ["  https://t.me/addstickers/MyPack_1  ", "MyPack_1"],
  // oxlint-disable-next-line sonarjs/no-clear-text-protocols -- verifies legacy http Telegram sticker links are accepted
  ["http://t.me/addstickers/MyPack_1/", "MyPack_1"],
  ["t.me/addstickers/MyPack_1?ref=chat", "MyPack_1"],
  ["https://telegram.me/addstickers/MyPack_1", "MyPack_1"],
  ["https://telegram.dog/addstickers/MyPack_1", "MyPack_1"],
  ["tg://addstickers?set=MyPack_1", "MyPack_1"],
  ["https://t.me/addemoji/CustomEmojiPack", null],
  ["https://example.com/addstickers/MyPack_1", null],
  ["https://t.me/somechannel", null],
  ["123_invalid_start", null],
  ["has spaces", null],
  ["", null],
])("test_parse_set_name_extracts_valid_pack_from_%s", (raw, expected) => {
  expect(Stickers.parseSetName(raw)).toBe(expected);
});

// Our product must validate manually added packs via Telegram, persist Telegram's canonical set name
// as an active manual pack (including un-ignoring or promoting existing rows), reject non-regular,
// empty, or missing packs, and surface storage failures instead of reporting success.
test("test_add_manual_set_validates_canonicalizes_promotes_and_surfaces_errors", async () => {
  const memory = createMemoryStore();
  let failSave = false;

  memory.setsFor(-2001).set("PreviouslyIgnored", {
    ignored: true,
    senders: new Set([1]),
    setName: "PreviouslyIgnored",
    source: "observed",
    stickers: new Set(["s1"]),
    useCount: 3,
  });

  const remotePacks = new Map<string, Pick<StickerSet, "name" | "sticker_type" | "stickers" | "title">>([
    [
      "canonicalpack",
      {
        name: "CanonicalPack",
        sticker_type: "regular",
        stickers: [makeSticker({ emoji: "✨", fileId: "f1", fileUniqueId: "u1" })],
        title: "Canonical Pack",
      },
    ],
    [
      "previouslyignored",
      {
        name: "PreviouslyIgnored",
        sticker_type: "regular",
        stickers: [makeSticker({ emoji: "😎", fileId: "f2", fileUniqueId: "u2" })],
        title: "Previously Ignored",
      },
    ],
    [
      "emojipack",
      {
        name: "EmojiPack",
        sticker_type: "custom_emoji",
        stickers: [makeSticker({ emoji: "😀", fileId: "f3", fileUniqueId: "u3" })],
        title: "Emoji Pack",
      },
    ],
    [
      "emptypack",
      {
        name: "EmptyPack",
        sticker_type: "regular",
        stickers: [],
        title: "Empty Pack",
      },
    ],
  ]);

  const layer = Stickers.layerWithDeps({
    captionBatch: () => Effect.succeed(new Map()),
    downloadThumbnail: () => Effect.succeed(null),
    store: {
      ...memory.store,
      addManualSet: (chatId, setName) =>
        failSave
          ? Effect.fail(Stickers.StickersError.fromCause("db down", new Error("db down")))
          : memory.store.addManualSet(chatId, setName),
    },
    telegramApi: {
      getChat: async () => await Promise.resolve({}),
      getStickerSet: async (name) => {
        const pack = remotePacks.get(name.toLowerCase());

        if (pack !== undefined) return await Promise.resolve(pack);

        throw new GrammyError(
          "Bad Request: STICKERSET_INVALID",
          { description: "Bad Request: STICKERSET_INVALID", error_code: 400, ok: false },
          "getStickerSet",
          { name },
        );
      },
    },
  });

  await Effect.runPromise(
    Effect.gen(function* () {
      const stickers = yield* Stickers.Service;

      // Uses Telegram's canonical casing and reports idempotency on re-add.
      expect(yield* stickers.addManualSet(-2001, "canonicalpack")).toEqual({
        setName: "CanonicalPack",
        status: "added",
        stickerCount: 1,
        title: "Canonical Pack",
      });
      expect(yield* stickers.addManualSet(-2001, "CanonicalPack")).toEqual({
        setName: "CanonicalPack",
        status: "already_added",
        stickerCount: 1,
        title: "Canonical Pack",
      });

      // Un-ignores and promotes an existing ignored/observed row.
      expect(yield* stickers.addManualSet(-2001, "PreviouslyIgnored")).toEqual({
        setName: "PreviouslyIgnored",
        status: "added",
        stickerCount: 1,
        title: "Previously Ignored",
      });

      // Rejects custom_emoji, empty, and nonexistent packs without persisting them.
      expect(yield* stickers.addManualSet(-2001, "EmojiPack")).toEqual({
        setName: "EmojiPack",
        status: "unsupported_type",
        title: "Emoji Pack",
      });
      expect(yield* stickers.addManualSet(-2001, "EmptyPack")).toEqual({
        setName: "EmptyPack",
        status: "empty",
        title: "Empty Pack",
      });
      expect(yield* stickers.addManualSet(-2001, "MissingPack")).toEqual({
        setName: "MissingPack",
        status: "not_found",
      });

      expect(yield* stickers.chatSets(-2001)).toEqual(["PreviouslyIgnored", "CanonicalPack"]);

      // Storage failures surface on the error channel rather than returning a false success.
      failSave = true;
      const failure = yield* stickers.addManualSet(-2001, "CanonicalPack").pipe(Effect.flip);
      expect(failure).toBeInstanceOf(Stickers.StickersError);
    }).pipe(Effect.provide(layer)),
  );
});
