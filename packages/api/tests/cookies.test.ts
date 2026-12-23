import { afterEach, expect, test } from "bun:test";
import { call } from "@orpc/server";
import { CookieEncryption } from "@starlight/crypto";
import { db } from "@starlight/utils";
import type { User } from "@starlight/utils";
import { createContext } from "../src/context";
import { getUserProfile } from "../src/routers/profiles";

const encryptionKey = "a".repeat(64);
const encryptionSalt = "cookie-test-salt";

afterEach(() => {
  Reflect.deleteProperty(db.orm.public.User, "where");
});

test.each([
  { state: "missing", cookies: null, hasValidCookies: false },
  { state: "empty", cookies: "", hasValidCookies: false },
  { state: "undecryptable", cookies: "a".repeat(160), hasValidCookies: false },
  {
    state: "decryptable",
    cookies: new CookieEncryption(encryptionKey, encryptionSalt).encrypt("[]", "123"),
    hasValidCookies: true,
  },
])("test_profile_reads_preserve_stored_cookies_when_$state", async (params) => {
  const storedUser: User = {
    id: "user",
    telegramId: 123n,
    firstName: "User",
    lastName: null,
    username: "user",
    isBot: false,
    isPublic: false,
    cookies: params.cookies,
    createdAt: new Date(0),
    updatedAt: new Date(0),
  };

  Reflect.set(db.orm.public.User, "where", () => ({
    select: () => ({ first: async () => await Promise.resolve({ ...storedUser }) }),
    updateFirst: async (data: Partial<User>) => await Promise.resolve(Object.assign(storedUser, data)),
  }));

  const profile = await call(getUserProfile, undefined, {
    context: createContext({
      request: new Request("https://example.com/api/rpc/profiles/get", {
        headers: {
          Authorization: new URLSearchParams({
            auth_date: "1",
            hash: "test",
            signature: "test",
            user: JSON.stringify({ id: 123, first_name: "User" }),
          }).toString(),
        },
      }),
      config: {
        baseCdnUrl: "https://example.com",
        botToken: "123:test",
        cookieEncryptionKey: encryptionKey,
        cookieEncryptionSalt: encryptionSalt,
        embeddingsEnabled: false,
        nodeEnv: "development",
      },
      generateTextEmbedding: async () => await Promise.resolve(null),
    }),
  });

  expect(profile.hasValidCookies).toBe(params.hasValidCookies);
  expect(storedUser.cookies).toBe(params.cookies);
});
