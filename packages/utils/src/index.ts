/** biome-ignore-all lint/performance/noBarrelFile: Barrel file is necessary for the package to work */
export { db, joinSql, photoExternalId, photoUrl, toUniqueId } from "./db";

export { all, and, not, or, param } from "./prisma/client";

export type { Chat, ChatMember, Photo, SqlFragment, Tweet, User, Video } from "./prisma/client";

export * from "./twitter";

export function attachmentLabelFromMimeType(mimeType: string): string {
  if (mimeType.startsWith("image/")) {
    return "photo";
  }

  if (mimeType.startsWith("video/")) {
    return "video";
  }

  if (mimeType.startsWith("audio/")) {
    return "voice message";
  }

  return "file";
}
