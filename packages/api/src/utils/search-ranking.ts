import { db, joinSql, param } from "@starlight/utils";
import type { SqlFragment } from "@starlight/utils";
import { Schema } from "effect";
import { redis } from "../services/redis";

// Shared by the mini app search router and the bot inline search handler so both rank identically.
export namespace SearchRanking {
  const FLOAT8_CODEC = "pg/float8@1";
  const COSPLAY_QUERY_REGEX = /\bcosplay(?:ers?)?\b/giu;
  const COSPLAY_WEIGHT = 1.5;
  const RECENCY_HALF_LIFE_SECONDS = 90 * 24 * 3600;
  // Larger than any semantic and recency sum, so every lexical match ranks above semantic-only candidates.
  const LEXICAL_TIER = 100;
  // Trigram indexes cannot narrow LIKE patterns shorter than one trigram.
  const MIN_INDEXED_TOKEN_LENGTH = 3;
  const ASCII_REGEX = /^[\u0020-\u007E]+$/u;
  const REGEX_SPECIAL_CHARACTERS = /[.*+?^${}()|[\]\\]/gu;

  // Names of one character in several scripts. Only for characters PixAI has no tag for: their posts are
  // reachable only through tweet text and hashtags, which artists often write in Japanese.
  const ALIASES = [["forever young", "フォーエバーヤング"]];

  // Benchmarked on production queries: 0.4 rewrites short words ("mike" → `mika`), word_similarity
  // rewrites them to longer tags ("maid" → `ouro kronii (maid)`).
  const CHARACTER_NAME_SIMILARITY = 0.5;
  const CHARACTER_NAMES_CACHE_KEY = "search:character-names";
  const CHARACTER_NAMES_TTL_SECONDS = 3600;
  const CHARACTER_TAG_QUALIFIER_REGEX = / \(.*\)$/u;
  const CharacterNamesFromJson = Schema.fromJsonString(Schema.Array(Schema.String));

  export type Query = Awaited<ReturnType<typeof parseQuery>>;

  export async function parseQuery(query: string) {
    // "miku cosplay" must still match the `hatsune miku` character tag lexically.
    const lexicalQuery = query.replaceAll(COSPLAY_QUERY_REGEX, " ").replaceAll(/\s+/gu, " ").trim();
    const queryLower = lexicalQuery.toLowerCase();
    const compactQuery = queryLower.replaceAll(" ", "");
    const aliases = ALIASES.filter((names) => names.some((name) => compactQuery.includes(name.replaceAll(" ", ""))));

    // Danbooru aliases translate slang and alternate spellings to the tag the tagger emits ("nekomimi" → `cat ears`).
    const [corrections, tagAliases] = await Promise.all([
      queryLower === "" ? [] : closestCharacterNames(queryLower),
      db.orm.public.TagAlias.where({ alias: queryLower }).select("tag").all(),
    ]);

    return {
      cosplayWeight: Number(lexicalQuery !== query) * COSPLAY_WEIGHT,
      patterns:
        queryLower === ""
          ? []
          : [...new Set([queryLower, ...aliases.flat(), ...corrections, ...tagAliases.map((row) => row.tag)])],
      tokens: queryLower.split(" ").filter((token) => token !== ""),
    };
  }

  // Misspelled or reordered names ("ryo amada", "hitori goto") match no character tag, and the semantic
  // models do not know rare names, so the query is extended with the closest tagged character name.
  async function closestCharacterNames(query: string) {
    const names = await characterNames();

    const matches = await db.query(
      db.raw.sql`
      SELECT name
      FROM unnest(${param(names, { codecId: "pg/text@1" })}::text[]) AS name
      WHERE similarity(${query}, name) >= ${CHARACTER_NAME_SIMILARITY}
      ORDER BY similarity(${query}, name) DESC, length(name)
      LIMIT 1`
        .returnsRow({ name: "pg/text@1" })
        .build(),
    );

    return matches.map((match) => match.name);
  }

  async function characterNames() {
    const cached = await redis.get(CHARACTER_NAMES_CACHE_KEY);

    if (cached !== null && cached !== "") {
      return Schema.decodeSync(CharacterNamesFromJson)(cached);
    }

    const rows = await db.query(
      db.raw.sql`
      SELECT DISTINCT lower(c) AS name
      FROM photos p, jsonb_array_elements_text(p.classification->'characters') c
      WHERE p.deleted_at IS NULL`
        .returnsRow({ name: "pg/text@1" })
        .build(),
    );

    const names = [...new Set(rows.map((row) => row.name.replace(CHARACTER_TAG_QUALIFIER_REGEX, "")))];

    await redis.set(CHARACTER_NAMES_CACHE_KEY, JSON.stringify(names), "EX", CHARACTER_NAMES_TTL_SECONDS);

    return names;
  }

  // Selects photos `p` whose characters, tags, tweet text or hashtags contain a query pattern, with or
  // without spaces, or contain every query word. A superset of what lexicalScore rewards: only plain
  // LIKE keeps the trigram indexes `photos_search_text_trgm_idx` and `tweets_search_text_trgm_idx` usable,
  // and the expressions must match those indexes verbatim or the planner falls back to a full scan.
  export function lexicalMatch(query: Query): SqlFragment {
    if (query.patterns.length === 0) {
      return db.raw.sql`FALSE`.returns("pg/bool@1");
    }

    const likePatterns = [...new Set(query.patterns.flatMap((pattern) => [pattern, pattern.replaceAll(" ", "")]))].map(
      (pattern) => `%${pattern}%`,
    );

    const likeTokens = (query.tokens.length > 1 ? query.tokens : []).flatMap((token) =>
      token.length >= MIN_INDEXED_TOKEN_LENGTH ? [`%${token}%`] : [],
    );

    const contains = (column: SqlFragment) => {
      const matches = likePatterns.map((pattern) => db.raw.sql`${column} LIKE ${pattern}`.returns("pg/bool@1"));
      const tokenMatches = likeTokens.map((token) => db.raw.sql`${column} LIKE ${token}`.returns("pg/bool@1"));

      if (tokenMatches.length > 0) {
        const everyToken = joinSql(tokenMatches, db.raw.sql`AND`.returns("pg/text@1"));
        matches.push(db.raw.sql`(${everyToken})`.returns("pg/bool@1"));
      }

      return joinSql(matches, db.raw.sql`OR`.returns("pg/text@1"));
    };

    return db.raw.sql`(p.id, p.user_id) IN (
			SELECT lp.id, lp.user_id
			FROM photos lp
			WHERE ${contains(db.raw.sql`lower(COALESCE(lp.classification->>'characters', '') || ' ' || COALESCE(lp.classification->>'tags', ''))`.returns("pg/text@1"))}
			UNION
			SELECT lp.id, lp.user_id
			FROM tweets lt
			JOIN photos lp ON lp.tweet_id = lt.id AND lp.user_id = lt.user_id
			WHERE ${contains(db.raw.sql`lower(COALESCE(lt.tweet_text, '') || ' ' || COALESCE(lt.tweet_data->>'hashtags', ''))`.returns("pg/text@1"))}
		)`.returns("pg/bool@1");
  }

  // Scores photo `p` of tweet `t` against the query patterns. Characters, tags and hashtags compare
  // with spaces removed ("fuji masa march" finds `fujimasa march`), tweet text matches the pattern with
  // optional spaces between its letters, and a photo also matches when its characters, tweet text and
  // hashtags contain every query word. General tags stay out of the word match: their unrelated words
  // combine too easily ("school bag" + "uniform").
  export function lexicalScore(query: Query): SqlFragment {
    if (query.patterns.length === 0) {
      return db.raw.sql`0.0`.returns(FLOAT8_CODEC);
    }

    const compactPatterns = param(
      query.patterns.map((pattern) => pattern.replaceAll(" ", "")),
      { codecId: "pg/text@1" },
    );

    const textRegexes = query.patterns.map((pattern) => {
      const body = Array.from(pattern.replaceAll(" ", "").matchAll(/./gu), (match) =>
        match[0].replaceAll(REGEX_SPECIAL_CHARACTERS, String.raw`\$&`),
      ).join(String.raw`\s*`);

      return ASCII_REGEX.test(pattern) ? `(^|[^[:alnum:]_])${body}($|[^[:alnum:]_])` : body;
    });

    const tokenRegexes = query.tokens.map((token) => {
      const body = token.replaceAll(REGEX_SPECIAL_CHARACTERS, String.raw`\$&`);

      return ASCII_REGEX.test(token) ? `(^|[^[:alnum:]_])${body}($|[^[:alnum:]_])` : body;
    });

    return db.raw.sql`GREATEST(
			COALESCE((
				SELECT MAX(CASE
					WHEN character_tag.value = pattern THEN CASE WHEN character_tag.ordinality <= 2 THEN 1.0 ELSE 0.96 END
					WHEN character_tag.value LIKE pattern || '(%' THEN CASE WHEN character_tag.ordinality <= 2 THEN 0.97 ELSE 0.92 END
					WHEN character_tag.value LIKE pattern || '%' THEN CASE WHEN character_tag.ordinality <= 2 THEN 0.92 ELSE 0.86 END
					WHEN character_tag.value LIKE '%' || pattern || '%' THEN CASE WHEN character_tag.ordinality <= 2 THEN 0.82 ELSE 0.76 END
					ELSE 0.0
				END)
				FROM (
					SELECT replace(lower(value), ' ', ''), ordinality
					FROM jsonb_array_elements_text(COALESCE(p.classification->'characters', '[]'::jsonb)) WITH ORDINALITY
				) AS character_tag(value, ordinality)
				CROSS JOIN unnest(${compactPatterns}::text[]) AS pattern
			), 0.0),
			0.8 * COALESCE((
				SELECT MAX(CASE
					WHEN general_tag.value = pattern THEN 0.88
					WHEN general_tag.value LIKE pattern || '%' THEN 0.74
					WHEN general_tag.value LIKE '%' || pattern || '%' THEN 0.58
					ELSE 0.0
				END)
				FROM (
					SELECT replace(lower(value), ' ', '')
					FROM jsonb_array_elements_text(COALESCE(p.classification->'tags', '[]'::jsonb))
				) AS general_tag(value)
				CROSS JOIN unnest(${compactPatterns}::text[]) AS pattern
			), 0.0),
			COALESCE((
				SELECT MAX(CASE
					WHEN hashtag.value = pattern THEN 0.76
					WHEN hashtag.value LIKE pattern || '%' THEN 0.62
					WHEN hashtag.value LIKE '%' || pattern || '%' THEN 0.5
					ELSE 0.0
				END)
				FROM (
					-- chr(12644) is U+3164, an invisible filler some hashtags are padded with.
					SELECT translate(lower(value), ' ' || chr(12644), '')
					FROM jsonb_array_elements_text(COALESCE(t.tweet_data->'hashtags', '[]'::jsonb))
				) AS hashtag(value)
				CROSS JOIN unnest(${compactPatterns}::text[]) AS pattern
			), 0.0),
			CASE WHEN lower(COALESCE(t.tweet_text, '')) ~ ANY (${param(textRegexes, { codecId: "pg/text@1" })}::text[]) THEN 0.75 ELSE 0.0 END,
			CASE WHEN NOT EXISTS (
				SELECT 1
				FROM unnest(${param(tokenRegexes, { codecId: "pg/text@1" })}::text[]) AS token
				WHERE lower(COALESCE(p.classification->>'characters', '') || ' ' || COALESCE(t.tweet_text, '') || ' ' || COALESCE(t.tweet_data->>'hashtags', '')) !~ token
			) THEN 0.6 ELSE 0.0 END
		)`.returns(FLOAT8_CODEC);
  }

  // Reads the scored CTE columns s_image, s_tag_semantic, cosplay_score, s_lexical and tweet_created_at.
  // Semantic scores are z-normalised over the candidate pool so image and tag similarities, which sit on
  // different scales, contribute equally.
  export function finalScore(input: { cosplayWeight: number; queryTime: string }): SqlFragment {
    return db.raw.sql`(
			0.5 * COALESCE((s_image - AVG(s_image) OVER ()) / NULLIF(STDDEV_POP(s_image) OVER (), 0), 0) +
			0.5 * COALESCE((s_tag_semantic - AVG(s_tag_semantic) OVER ()) / NULLIF(STDDEV_POP(s_tag_semantic) OVER (), 0), 0) +
			${input.cosplayWeight} * COALESCE((cosplay_score - AVG(cosplay_score) OVER ()) / NULLIF(STDDEV_POP(cosplay_score) OVER (), 0), 0) +
			4.0 * s_lexical +
			CASE WHEN s_lexical > 0 THEN ${LEXICAL_TIER} ELSE 0 END +
			EXP(LN(0.5::float8) * EXTRACT(EPOCH FROM (${input.queryTime}::timestamptz - tweet_created_at))::float8 / ${RECENCY_HALF_LIFE_SECONDS})
		)`.returns(FLOAT8_CODEC);
  }
}
