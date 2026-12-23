import { EmbeddingsService } from "@starlight/api/services/embeddings";
import { db, photoUrl } from "@starlight/utils";
import { Queue, Worker } from "bullmq";
import { Schema } from "effect";
import env from "@/env";
import { logger } from "@/logger";
import { PhotoJobData } from "@/queue/photo-job";
import { runtime } from "@/services/runtime";
import { redis } from "@/storage";

const TaggedClassification = Schema.Struct({
  characters: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
  tags: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});

export const embeddingsQueue = new Queue<PhotoJobData>("embeddings", {
  connection: redis,
  defaultJobOptions: {
    attempts: 5,
    backoff: { type: "exponential", delay: 30_000 },
    removeOnComplete: true,
    removeOnFail: true,
  },
});

export const embeddingsWorker = new Worker<PhotoJobData>(
  "embeddings",
  async (job) => {
    if (!env.ENABLE_EMBEDDINGS) {
      logger.warn({ jobId: job.id }, "Embeddings skipped: feature disabled");

      return;
    }

    const { photoId, userId, requestId: incomingRequestId } = Schema.decodeSync(PhotoJobData)(job.data);

    const requestId =
      incomingRequestId === undefined || incomingRequestId === "" ? Bun.randomUUIDv7() : incomingRequestId;

    if (
      env.ML_BASE_URL === undefined ||
      env.ML_BASE_URL === "" ||
      env.ML_API_TOKEN === undefined ||
      env.ML_API_TOKEN === ""
    ) {
      logger.warn({ photoId, userId, requestId }, "Embeddings skipped: service not configured");

      return;
    }

    logger.info({ photoId, userId, requestId }, "Generating photo embeddings");

    const photo = await db.orm.public.Photo.where({ id: photoId, userId })
      .where((row) => row.classification.isNotNull())
      .select("s3Path", "classification")
      .first();

    if (!photo) {
      logger.error({ photoId, userId, requestId }, "Photo not found");

      return;
    }

    const imageUrl = photoUrl(photo);

    if (imageUrl === undefined) {
      logger.warn({ photoId, userId, requestId }, "Photo is missing an S3 URL");
      throw new Error("Photo has no URL for embeddings");
    }

    const classification = Schema.decodeUnknownSync(TaggedClassification)(photo.classification);
    const characters = classification.characters ?? [];
    const tags = classification.tags ?? [];

    const result = await runtime.runPromise(
      EmbeddingsService.Service.use((s) =>
        s.generate(imageUrl, characters.length === 0 ? [...tags] : [...characters, ...tags], requestId),
      ),
    );

    if (!result) {
      logger.error({ photoId, userId, requestId }, "Failed to generate embeddings");
      throw new Error("Embeddings generation failed");
    }

    const textVecStr = `[${result.text.join(",")}]`;
    const imageVecStr = `[${(result.image ?? []).join(",")}]`;

    await db.execute(
      db.raw
        .sql`UPDATE photos SET tag_vec = ${textVecStr}::vector, image_vec = ${imageVecStr}::vector WHERE id = ${photoId} AND user_id = ${userId}::uuid`
        .affectedCount()
        .build(),
    );

    logger.info({ photoId, userId, requestId }, "Photo embeddings generated");
  },
  {
    connection: redis,
    concurrency: 1,
    autorun: false,
    lockDuration: 1000 * 60 * 5,
  },
);

embeddingsWorker.on("failed", (job) => {
  logger.error(
    {
      err: job?.failedReason,
      jobId: job?.id,
      photoId: job?.data.photoId,
      stack: job?.stacktrace,
      userId: job?.data.userId,
    },
    "Embeddings job failed",
  );
});
