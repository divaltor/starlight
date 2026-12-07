import { Effect } from "effect";
import { Composer } from "grammy";
import type { ChatTypeContext, CommandContext, Context, Filter } from "grammy";
import type { BotCommand } from "grammy/types";
import { Stickers } from "@/stickers/stickers";

export namespace StickersHandler {
  export const COMMAND = "addstickers";

  export const GROUP_ADMIN_COMMANDS = [
    {
      command: COMMAND,
      description: "Добавить стикерпак в список стикеров бота",
      is_ephemeral: true,
    },
  ] as const satisfies readonly BotCommand[];

  export type RunStickers = <A, E>(effect: Effect.Effect<A, E, Stickers.Service>) => Promise<A>;

  type GroupCommandContext = CommandContext<Filter<ChatTypeContext<Context, "group" | "supergroup">, "message">>;

  export function create(runPromise: RunStickers): Composer<Context> {
    const composer = new Composer<Context>();
    const command = composer.chatType(["group", "supergroup"]).on("message").command(COMMAND);

    command
      .filter((ctx) => ctx.message.sender_chat?.id === ctx.chat.id)
      .use(async (ctx) => {
        await replyEphemeral(
          ctx,
          "Не могу проверить права владельца при анонимной отправке — отключи анонимность и повтори команду.",
        );
      });

    command
      .filter((ctx) => ctx.message.sender_chat !== undefined && ctx.message.sender_chat.id !== ctx.chat.id)
      .use(async (ctx) => {
        await replyEphemeral(ctx, "Только владелец чата может добавлять стикерпаки.");
      });

    const ownerCommand = new Composer<GroupCommandContext>();

    ownerCommand
      .filter((ctx) => resolveRequestedSetName(ctx) === null)
      .use(async (ctx) => {
        await replyEphemeral(
          ctx,
          `Укажи ссылку или имя стикерпака, либо ответь командой на стикер.\nПример: /${COMMAND} https://t.me/addstickers/pack_name`,
        );
      });

    ownerCommand
      .filter((ctx) => resolveRequestedSetName(ctx) !== null)
      .use(async (ctx) => {
        const setName = resolveRequestedSetName(ctx)!;

        const outcome = await runPromise(
          Effect.gen(function* addPack() {
            const stickers = yield* Stickers.Service;
            const result = yield* stickers.addManualSet(ctx.chat.id, setName);

            if (result.status === "added") {
              yield* Effect.logInfo("Manual sticker set added to chat").pipe(
                Effect.annotateLogs({
                  chatId: ctx.chat.id,
                  setName: result.setName,
                  stickerCount: result.stickerCount,
                  userId: ctx.from.id,
                }),
              );
            }

            return result;
          }).pipe(
            Effect.catch((error) =>
              Effect.logWarning("Failed to add manual sticker set").pipe(
                Effect.annotateLogs({
                  chatId: ctx.chat.id,
                  error: error.message,
                  setName,
                  userId: ctx.from.id,
                }),
                Effect.as<Stickers.AddManualSetResult | null>(null),
              ),
            ),
          ),
        );

        await replyEphemeral(ctx, formatAddOutcome(outcome));
      });

    command
      .filter((ctx) => ctx.message.sender_chat === undefined)
      .branch(
        async (ctx) => await isGroupOwner(ctx, runPromise),
        ownerCommand,
        async (ctx) => {
          await replyEphemeral(ctx, "Только владелец чата может добавлять стикерпаки.");
        },
      );

    return composer;
  }

  function resolveRequestedSetName(ctx: GroupCommandContext): string | null {
    const arg = ctx.match.trim();

    if (arg !== "") return Stickers.parseSetName(arg);

    const repliedSetName = ctx.message.reply_to_message?.sticker?.set_name;

    return repliedSetName === undefined ? null : Stickers.parseSetName(repliedSetName);
  }

  async function isGroupOwner(ctx: GroupCommandContext, runPromise: RunStickers): Promise<boolean> {
    return await ctx.api
      .getChatMember(ctx.chat.id, ctx.from.id)
      .then((member) => member.status === "creator")
      .catch(async (cause: unknown) => {
        await runPromise(
          Effect.logWarning("Failed to verify group chat owner").pipe(
            Effect.annotateLogs({
              chatId: ctx.chat.id,
              error: cause instanceof Error ? cause.message : String(cause),
              userId: ctx.from.id,
            }),
          ),
        );

        return false;
      });
  }

  async function replyEphemeral(ctx: GroupCommandContext, text: string): Promise<void> {
    if (ctx.message.ephemeral_message_id !== undefined) {
      await ctx.reply(text, {
        ephemeral_message_parameters: { receiver_user_id: ctx.from.id },
        reply_parameters: { ephemeral_message_id: ctx.message.ephemeral_message_id },
      });

      return;
    }

    if (ctx.from.is_bot) {
      await ctx.reply(text, { reply_parameters: { message_id: ctx.message.message_id } });

      return;
    }

    await ctx
      .reply(text, {
        ephemeral_message_parameters: { receiver_user_id: ctx.from.id },
        reply_parameters: { message_id: ctx.message.message_id },
      })
      .catch(async () => {
        // Non-admin bots cannot send ephemeral replies to non-ephemeral messages; fall back to a regular reply.
        await ctx.reply(text, { reply_parameters: { message_id: ctx.message.message_id } });
      });
  }

  function formatAddOutcome(outcome: Stickers.AddManualSetResult | null): string {
    if (outcome === null) return "Не удалось добавить стикерпак, попробуй позже.";

    if (outcome.status === "added") {
      return `Стикерпак «${outcome.title}» (${outcome.setName}) добавлен (${outcome.stickerCount} шт.).`;
    }

    if (outcome.status === "already_added") {
      return `Стикерпак «${outcome.title}» (${outcome.setName}) уже в списке доступных стикеров.`;
    }

    if (outcome.status === "not_found") {
      return `Не удалось найти стикерпак «${outcome.setName}». Проверь имя или ссылку.`;
    }

    if (outcome.status === "unsupported_type") {
      return `Стикерпак «${outcome.title}» не подходит: бот может отправлять только обычные стикеры.`;
    }

    return `В стикерпаке «${outcome.title}» нет стикеров.`;
  }
}
