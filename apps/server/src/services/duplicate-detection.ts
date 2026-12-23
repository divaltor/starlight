import { and, db, not } from "@starlight/utils";
import { logger } from "@/logger";
import { calculateHashDistance, calculatePerceptualHash } from "@/services/image";

interface SimilarPhoto {
  distance: number;
  id: string;
  originalUrl: string;
  perceptualHash: string;
  s3Path?: string;
  tweetId: string;
  userId: string;
}

export async function findSimilarPhotos(
  targetHash: string,
  maxDistance = 10,
  excludePhotoId?: string,
  excludeUserId?: string,
): Promise<SimilarPhoto[]> {
  const buckets = [
    { len: 12, field: "hashBucket12" as const, maxCandidates: 50 },
    { len: 8, field: "hashBucket8" as const, maxCandidates: 200 },
    { len: 4, field: "hashBucket4" as const, maxCandidates: 1000 },
  ];

  for (const { len, field, maxCandidates } of buckets) {
    const prefix = targetHash.slice(0, len);
    const hasExcludedPhoto = (excludePhotoId ?? "") !== "";
    const hasExcludedUser = (excludeUserId ?? "") !== "";

    logger.debug({ prefix, field, maxCandidates }, "Searching for similar photos");

    const candidates = await db.orm.public.Photo.where((photo) =>
      and(photo[field].eq(prefix), photo.perceptualHash.isNotNull(), photo.deletedAt.isNull()),
    )
      .with(
        (query) =>
          hasExcludedPhoto &&
          hasExcludedUser &&
          query.where((photo) => not(and(photo.id.eq(excludePhotoId!), photo.userId.eq(excludeUserId!)))),
      )
      .select("id", "userId", "perceptualHash", "s3Path", "originalUrl", "tweetId")
      .limit(maxCandidates)
      .all();

    if (candidates.length === 0) {
      continue;
    }

    // If we got results and didn't hit the limit, process them
    if (candidates.length < maxCandidates) {
      const similarPhotos: SimilarPhoto[] = [];

      for (const candidate of candidates) {
        const distance = calculateHashDistance(targetHash, candidate.perceptualHash!);

        if (distance <= maxDistance) {
          similarPhotos.push({
            id: candidate.id,
            userId: candidate.userId,
            perceptualHash: candidate.perceptualHash!,
            distance,
            s3Path: candidate.s3Path === null || candidate.s3Path === "" ? undefined : candidate.s3Path,
            originalUrl: candidate.originalUrl,
            tweetId: candidate.tweetId,
          });
        }
      }

      // Sort by distance (most similar first)
      return similarPhotos.toSorted((a, b) => a.distance - b.distance);
    }
  }

  return [];
}

export async function findDuplicatesByImageContent(
  imageContent: Parameters<typeof calculatePerceptualHash>[0],
  maxDistance = 10,
): Promise<SimilarPhoto[]> {
  const targetHash = await calculatePerceptualHash(imageContent);

  logger.debug({ targetHash }, "Calculated target hash");

  return await findSimilarPhotos(targetHash, maxDistance);
}
