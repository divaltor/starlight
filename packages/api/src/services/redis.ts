import { EnvConfig } from "@starlight/utils/env-config";
import { Effect } from "effect";

export const redis = new Bun.RedisClient(Effect.runSync(EnvConfig.url("REDIS_URL", /^rediss?:$/u)));
