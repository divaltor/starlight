-- CreateEnum
CREATE TYPE "ChatStickerSetSource" AS ENUM ('native', 'observed', 'manual');

-- CreateTable
CREATE TABLE "stickers" (
    "file_unique_id" TEXT NOT NULL,
    "caption" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "stickers_pkey" PRIMARY KEY ("file_unique_id")
);

-- CreateTable
CREATE TABLE "chat_sticker_sets" (
    "chat_id" BIGINT NOT NULL,
    "set_name" TEXT NOT NULL,
    "source" "ChatStickerSetSource" NOT NULL DEFAULT 'observed',
    "ignored" BOOLEAN NOT NULL DEFAULT false,
    "use_count" INTEGER NOT NULL DEFAULT 0,
    "sender_ids" BIGINT[] DEFAULT ARRAY[]::BIGINT[],
    "sticker_ids" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "last_seen_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "chat_sticker_sets_pkey" PRIMARY KEY ("chat_id","set_name")
);

-- CreateIndex
CREATE INDEX "chat_sticker_sets_chat_id_ignored_use_count_idx" ON "chat_sticker_sets"("chat_id", "ignored", "use_count" DESC);

-- AddForeignKey
ALTER TABLE "chat_sticker_sets" ADD CONSTRAINT "chat_sticker_sets_chat_id_fkey" FOREIGN KEY ("chat_id") REFERENCES "chats"("id") ON DELETE CASCADE ON UPDATE CASCADE;
