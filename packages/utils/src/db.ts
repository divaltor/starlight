import Sqids from "sqids";
import databaseEnv from "./database-env";
import { createDatabaseClient } from "./prisma/client";
import type { Photo, SqlFragment } from "./prisma/client";

const sqids = new Sqids({
  minLength: 12,
});

export const toUniqueId = (id: number) => sqids.encode([Math.abs(id)]);

const connectionUrl = databaseEnv.DATABASE_URL === undefined ? undefined : new URL(databaseEnv.DATABASE_URL);

// supabase/postgres sets extra_float_digits = 0, which rounds float8 output to 15 digits; search cursors
// built from a rounded final_score repeat the last post of each page on the next one.
connectionUrl?.searchParams.set("options", "-c extra_float_digits=1");

export const db = createDatabaseClient(connectionUrl?.toString());

export function joinSql(fragments: readonly SqlFragment[], separator: SqlFragment) {
  let joined: SqlFragment = db.raw.sql``.returns("pg/text@1");

  for (const [index, fragment] of fragments.entries()) {
    joined = index === 0 ? fragment : db.raw.sql`${joined} ${separator} ${fragment}`.returns("pg/text@1");
  }

  return joined;
}

export function photoExternalId(photo: Pick<Photo, "id" | "userId">) {
  // Split Twitter ID into 3 parts to handle large numbers that exceed bigint
  const chunkSize = Math.ceil(photo.id.length / 3);

  const parts = [
    photo.id.slice(0, chunkSize),
    photo.id.slice(chunkSize, chunkSize * 2),
    photo.id.slice(chunkSize * 2),
  ].map((part) => Math.trunc(Number(part || "0")));

  return sqids.encode([...parts, ...Buffer.from(photo.userId.replaceAll("-", ""), "hex")]);
}

export function photoUrl(photo: Pick<Photo, "s3Path">) {
  return photo.s3Path !== null && photo.s3Path !== "" && databaseEnv.BASE_CDN_URL
    ? `${databaseEnv.BASE_CDN_URL}/${photo.s3Path}`
    : undefined;
}
