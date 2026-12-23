import type { FileFlavor } from "@grammyjs/files";
import type { Chat, ChatMember, User } from "@starlight/utils";
import { Schema } from "effect";
import type { Context as BaseContext } from "grammy";
import type { Logger } from "@/logger";

interface ExtendedContext {
  logger: Logger;
  user?: User;
  userChat?: Chat;
  userChatMember?: ChatMember;
  isSupervisor: boolean;
}

export const Classification = Schema.Struct({
  aesthetic: Schema.Number,
  characters: Schema.Array(Schema.String),
  nsfw: Schema.Struct({
    is_nsfw: Schema.Boolean,
    scores: Schema.Struct({
      neutral: Schema.Number,
      low: Schema.Number,
      medium: Schema.Number,
      high: Schema.Number,
    }),
  }),
  style: Schema.Struct({
    anime: Schema.Number,
    other: Schema.Number,
    third_dimension: Schema.Number,
    real_life: Schema.Number,
    manga_like: Schema.Number,
  }),
  tags: Schema.Array(Schema.String),
  // Absent on photos classified before PixAI.
  tagger: Schema.optional(Schema.String),
});

export type Classification = typeof Classification.Type;

export type Context = FileFlavor<BaseContext & ExtendedContext>;
