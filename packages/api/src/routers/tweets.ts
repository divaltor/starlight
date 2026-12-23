import { ORPCError } from "@orpc/client";
import { and, db, or, param } from "@starlight/utils";
import type { User } from "@starlight/utils";
import { z } from "zod";
import { no, publicProcedure } from "..";
import { maybeAuthProcedure, protectedProcedure } from "../middlewares/auth";
import { Cursor, CursorPayloadSchema } from "../utils/cursor";
import type { CursorPayload } from "../utils/cursor";
import { transformTweets } from "../utils/transformations";

const withAvailablePhotos = db.orm.public.Tweet.fragment((tweets) =>
  tweets
    .where((tweet) => tweet.photos.some((photo) => and(photo.deletedAt.isNull(), photo.s3Path.isNotNull())))
    .include("photos", (photos) =>
      photos
        .where((photo) => and(photo.deletedAt.isNull(), photo.s3Path.isNotNull()))
        .orderBy((photo) => photo.createdAt.desc()),
    ),
);

const TweetsQuery = z.object({
  username: z.string().optional(),
  cursor: z.string().optional(),
  limit: z.number().min(1).max(100).default(30),
});

export const listUserTweets = maybeAuthProcedure.input(TweetsQuery).handler(async ({ input, context }) => {
  const { user } = context;

  const { cursor, limit } = input;

  // Determine target user
  let targetUser: Pick<User, "id" | "telegramId" | "username" | "isPublic"> | null = null;

  if (input.username !== undefined && input.username !== "") {
    targetUser = await db.orm.public.User.where({ username: input.username })
      .select("id", "telegramId", "username", "isPublic")
      .first();

    if (!targetUser) {
      throw new ORPCError("NOT_FOUND", {
        message: "User not found",
        status: 404,
      });
    }
  } else if (user) {
    // Own tweets (authenticated, no username provided)
    targetUser = await db.orm.public.User.where({ telegramId: BigInt(user.id) })
      .select("id", "telegramId", "username", "isPublic")
      .first();
  } else {
    // Anonymous cannot request own tweets without specifying a username
    throw new ORPCError("UNAUTHORIZED", {
      message: "Unauthorized",
      status: 401,
    });
  }

  const isSelf = !!user && targetUser?.telegramId === BigInt(user.id);

  // Access control: only self or public profiles
  if (!(isSelf || targetUser?.isPublic === true)) {
    throw new ORPCError("UNAUTHORIZED", {
      message: "Unauthorized",
      status: 401,
    });
  }

  return await retrieveUserTweets({
    // biome-ignore lint/style/noNonNullAssertion: We know targetUser is not null
    userId: targetUser!.id,
    cursor,
    limit,
  });
});

export const retrieveUserTweets = no
  .input(
    TweetsQuery.omit({ username: true }).extend({
      userId: z.string(),
    }),
  )
  .handler(async ({ input }) => {
    const { userId, cursor, limit } = input;

    try {
      let cursorData: CursorPayload | null = null;

      if (cursor !== undefined && cursor !== "") {
        cursorData = Cursor.parse(cursor, CursorPayloadSchema);

        if (!cursorData) {
          return {
            tweets: [],
            nextCursor: null,
          };
        }
      }

      const tweets = await db.orm.public.Tweet.where({ userId })
        .with(withAvailablePhotos)
        .orderBy([(tweet) => tweet.createdAt.desc(), (tweet) => tweet.id.desc()])
        .with(
          (query) =>
            cursorData && query.cursor({ createdAt: new Date(cursorData.createdAt), id: cursorData.lastTweetId }),
        )
        .limit(limit)
        .all();

      const transformedTweets = transformTweets(tweets);

      let nextCursor: string | null = null;

      if (tweets.length === limit) {
        // biome-ignore lint/style/noNonNullAssertion: We know there's at least one tweet
        const lastTweet = tweets.at(-1)!;
        nextCursor = Cursor.create({
          lastTweetId: lastTweet.id,
          createdAt: lastTweet.createdAt.toISOString(),
        });
      }

      return {
        tweets: transformedTweets,
        nextCursor,
      };
    } catch {
      return {
        tweets: [],
        nextCursor: null,
      };
    }
  })
  .callable();

export const listArtistTweets = publicProcedure
  .input(TweetsQuery.omit({ username: true }).extend({ username: z.string().min(1) }))
  .handler(async ({ input }) => {
    const cursorData =
      input.cursor !== undefined && input.cursor !== "" ? Cursor.parse(input.cursor, CursorPayloadSchema) : undefined;

    if (cursorData === null) {
      return { tweets: [], nextCursor: null };
    }

    // The same tweet can be saved by several public users; keep one copy per tweet id.
    const page = await db.query(
      db.raw.sql`
      SELECT id, "userId", "createdAt"
      FROM (
        SELECT DISTINCT ON (t.id) t.id, t.user_id AS "userId", t.created_at AS "createdAt"
        FROM tweets t
        JOIN users u ON u.id = t.user_id AND u.is_public
        WHERE t.username = ${input.username}
          AND EXISTS (
            SELECT 1 FROM photos p
            WHERE p.tweet_id = t.id AND p.user_id = t.user_id AND p.deleted_at IS NULL AND p.s3_path IS NOT NULL
          )
        ORDER BY t.id, t.user_id
      ) artist_tweets
      ${
        cursorData
          ? db.raw
              .sql`WHERE ("createdAt", id) < (${param(new Date(cursorData.createdAt), { codecId: "pg/timestamp-date@1" })}, ${cursorData.lastTweetId})`.returns(
              "pg/bool@1",
            )
          : db.raw.sql``.returns("pg/bool@1")
      }
      ORDER BY "createdAt" DESC, id DESC
      LIMIT ${input.limit}
    `
        .returnsRow({
          id: db.sql.public.tweets.columns.id,
          userId: db.sql.public.tweets.columns.user_id,
          createdAt: db.sql.public.tweets.columns.created_at,
        })
        .build(),
    );

    const tweets = await db.orm.public.Tweet.where((tweet) =>
      or(...page.map((row) => and(tweet.id.eq(row.id), tweet.userId.eq(row.userId)))),
    )
      .with(withAvailablePhotos)
      .orderBy([(tweet) => tweet.createdAt.desc(), (tweet) => tweet.id.desc()])
      .all();

    const lastTweet = page.at(-1);

    return {
      tweets: transformTweets(tweets),
      nextCursor:
        lastTweet && page.length === input.limit
          ? Cursor.create({ lastTweetId: lastTweet.id, createdAt: lastTweet.createdAt.toISOString() })
          : null,
    };
  });

export const deletePhoto = protectedProcedure
  .input(z.object({ photoId: z.string() }))
  .handler(async ({ input, context }) => {
    const photo = await db.orm.public.Photo.where({
      id: input.photoId,
      userId: context.databaseUserId,
      deletedAt: null,
    }).updateFirst({ deletedAt: new Date() });

    if (!photo) {
      throw new ORPCError("NOT_FOUND", {
        message: "Photo not found",
        status: 404,
      });
    }

    return { success: true };
  });
