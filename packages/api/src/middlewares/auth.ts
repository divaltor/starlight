import { ORPCError } from "@orpc/client";
import { db } from "@starlight/utils";
import { parse, validate } from "@telegram-apps/init-data-node";
import { o, publicProcedure } from "../index";

export interface AuthContextUser {
  first_name: string;
  id: number;
  is_premium?: boolean;
  language_code?: string;
  last_name?: string;
  username?: string;
}

export interface AuthContext {
  databaseUserId?: string;
  queryId?: string;
  user?: AuthContextUser;
}

export const authMiddleware = o.middleware(async ({ next, context }) => {
  const auth = context.request.headers.get("Authorization");

  if (auth === null || auth === "") {
    throw new ORPCError("UNAUTHORIZED", {
      message: "Unauthorized: No init data provided",
    });
  }

  if (context.config.nodeEnv === "production") {
    try {
      validate(auth, context.config.botToken);
    } catch {
      throw new ORPCError("BAD_REQUEST", {
        message: "Invalid init data",
      });
    }
  }

  const parsedData = parse(auth);

  if (!parsedData.user) {
    throw new ORPCError("BAD_REQUEST", {
      message: "Invalid init data: No user found",
    });
  }

  const databaseUser = await db.orm.public.User.where({ telegramId: BigInt(parsedData.user.id) })
    .select("id")
    .first();

  if (!databaseUser) {
    throw new ORPCError("NOT_FOUND", {
      message: "User not found",
    });
  }

  return await next({
    context: {
      ...context,
      user: parsedData.user,
      databaseUserId: databaseUser.id,
      queryId: parsedData.query_id,
    },
  });
});

export const optionalAuthMiddleware = o.middleware(async ({ next, context }) => {
  let user: AuthContextUser | undefined;

  const auth = context.request.headers.get("Authorization");

  if (auth !== null && auth !== "") {
    try {
      if (context.config.nodeEnv === "production") {
        validate(auth, context.config.botToken);
      }

      ({ user } = parse(auth));
    } catch {
      // Invalid init data leaves the request anonymous in optional auth
    }
  }

  return await next({
    context: {
      ...context,
      user,
    },
  });
});

export const protectedProcedure = publicProcedure.use(authMiddleware);
export const maybeAuthProcedure = publicProcedure.use(optionalAuthMiddleware);
