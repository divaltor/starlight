import { Config, Schema } from "effect";

export namespace EnvConfig {
  /** A URL kept as its original string; `protocol` matches `URL#protocol`, such as `/^rediss?:$/u`. */
  export function url(name: string, protocol?: RegExp) {
    return Config.schema(
      Schema.String.check(
        Schema.makeFilter((value) => {
          const parsed = URL.parse(value);

          return (parsed !== null && (protocol === undefined || protocol.test(parsed.protocol))) || "Expected a URL";
        }),
      ),
      name,
    );
  }

  /** BASE_CDN_URL, or the BASE_FRONTEND_URL origin under a `cdn.` subdomain when only the frontend URL is set. */
  export const cdnUrl = Config.all({
    cdn: Config.String("BASE_CDN_URL").pipe(Config.withDefault("")),
    frontend: Config.String("BASE_FRONTEND_URL").pipe(Config.withDefault("")),
  }).pipe(
    Config.map((urls) => {
      if (urls.cdn !== "" || urls.frontend === "") return urls.cdn;

      const frontend = URL.parse(urls.frontend.startsWith("http") ? urls.frontend : `https://${urls.frontend}`);

      if (frontend === null) return "";

      frontend.hostname = `cdn.${frontend.hostname}`;

      // Callers append `/${path}`, so the origin must not end with a slash.
      return frontend.origin;
    }),
  );

  /**
   * Comma-separated Telegram user IDs; group/supergroup chats are negative, so
   * a leading "-" is admitted only when allowNegative is set. Reports the exact
   * offending item so boot failures name the variable.
   */
  export function telegramIds(name: string, { allowNegative = false } = {}) {
    const pattern = allowNegative ? /^-?\d+$/u : /^\d+$/u;

    const TelegramId = Schema.String.check(
      Schema.makeFilter((item) => {
        const id = item.trim();

        return (
          id === "" ||
          (pattern.test(id) && Number.isSafeInteger(Number(id))) ||
          `${name} contains invalid Telegram ID: ${id}`
        );
      }),
    );

    return Config.Array(TelegramId, name).pipe(
      Config.withDefault([]),
      Config.map((items) => [...new Set(items.map((item) => item.trim()).filter(Boolean))].map(Number)),
    );
  }
}
