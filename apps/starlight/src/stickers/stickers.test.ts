import { expect, test } from "bun:test";
import { Effect } from "effect";
import type { Sticker as TelegramSticker } from "grammy/types";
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
      getStickerSet: async () => await Promise.resolve({ stickers: [] }),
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
      getStickerSet: async () => await Promise.resolve({ stickers: livePack }),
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
