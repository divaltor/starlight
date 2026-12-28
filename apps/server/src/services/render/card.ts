import { format } from "date-fns";
import type { Node } from "takumi-js";
import { container, image, text } from "takumi-js/helpers";
import { LAYOUT } from "@/services/render/layout";
import type { ThemeColors } from "@/services/render/themes";
import type { ArticleData, LinkCardData, TweetData } from "@/services/render";

// Takumi derives its style types from react's CSSProperties, which this
// package deliberately does not depend on; a permissive local shape covers
// every property the card uses.
type Style = Record<string, string | number | undefined>;

// Taffy's block-flow mode collapses stacked non-text children during layout,
// so every wrapper must be an explicit flex column (rows override direction).
function box(params: { children?: Node[]; style?: Style }): Node {
  return container({
    children: params.children,
    style: { display: "flex", flexDirection: "column", ...params.style },
  });
}

const QUOTE_AVATAR_SIZE = 20;
const QUOTE_HEADER_GAP = 6;
const QUOTE_FONT_SIZE_NAME = 13;
const QUOTE_FONT_SIZE_TEXT = 14;
const QUOTE_PADDING = 12;

const INNER_QUOTE_AVATAR_SIZE = 18;
const INNER_QUOTE_FONT_SIZE_NAME = 13;
const INNER_QUOTE_FONT_SIZE_TEXT = 13.5;
const INNER_QUOTE_BAR_WIDTH = 2;
const INNER_QUOTE_BAR_INDENT = 4;
const INNER_QUOTE_BAR_GAP = 10;
const INNER_QUOTE_MAX_LINES = 4;
const INNER_QUOTE_MEDIA_MAX_HEIGHT = 260;
const INNER_QUOTE_MEDIA_RADIUS = 10;

const CONT_AVATAR_SIZE = 20;
const CONT_FONT_SIZE = 13;
const PAGE_DOT_SIZE = 6;
const PAGE_DOT_ACTIVE_WIDTH = 18;
const PAGE_DOT_GAP = 5;

const HERO_PREVIEW_HEIGHT = 240;
const HERO_PREVIEW_MAX_CHARS = 1000;
const HERO_FADE_HEIGHT = 76;

const REPLY_FONT_SIZE_NAME = 13;
const REPLY_FONT_SIZE_TEXT = 14;
const REPLY_LINE_WIDTH = 2;

const ARTICLE_PADDING = 12;
const ARTICLE_TITLE_FONT_SIZE = 15;
const ARTICLE_PREVIEW_FONT_SIZE = 14;
const ARTICLE_PREVIEW_MAX_LINES = 3;

const LINK_CARD_TITLE_INSET = 12;
const LINK_CARD_TITLE_FONT_SIZE = 14;
const LINK_CARD_TITLE_MAX_LINES = 2;

const DOTS_INDICATOR_HEIGHT = 32;
const DOT_SIZE = 4;
const DOT_GAP = 6;
const PLAY_BUTTON_HEIGHT = 48;
const PLAY_BUTTON_WIDTH = 38;

// Vertical rhythm carried over from the canvas renderer: blocks after the body
// text keep an 8px gap before whatever follows, and a quote only gets its own
// 12px gap when no media/article block already separates it from the text.
const BLOCK_GAP_BOTTOM = LAYOUT.MEDIA_GAP_BOTTOM;

// One body line: wider than PARAGRAPH_GAP, so the footer reads as its own group, not another paragraph.
const FOOTER_GAP_TOP = Math.round(LAYOUT.FONT_SIZE_TEXT * LAYOUT.LINE_HEIGHT);

// X-style short timestamp: time before date, year only when it differs from the current one.
export function formatShortDate(createdAt: Date): string {
  return format(
    createdAt,
    createdAt.getFullYear() === new Date().getFullYear()
      ? "h:mm\u00A0a · MMM\u00A0d"
      : "h:mm\u00A0a · MMM\u00A0d, yyyy",
  );
}

export function formatTweetTimestamp(createdAt: Date): string {
  return format(createdAt, "h:mm\u00A0a · MMM\u00A0d, yyyy");
}

// Tweets whose video plays inside the card; onSlot receives each one's media box.
export interface VideoEmbed {
  onSlot: (target: TweetData, node: Node) => void;
  targets: ReadonlySet<TweetData>;
}

export interface BuildCardParams {
  colors: ThemeColors;
  failedUrls: Set<string>;
  tweet: TweetData;
  video?: VideoEmbed;
  width?: number;
}

export interface EmbeddableVideo {
  target: TweetData;
  video: NonNullable<NonNullable<TweetData["media"]>["videos"]>[number] & { url: string };
}

// Each extra video adds a download and an ffmpeg decoder, and splits the same size budget.
const MAX_EMBEDDED_VIDEOS = 4;

// Ordered by priority: the main tweet, its quote, then the reply chain with each item's quote.
export function findEmbeddableVideos(tweet: TweetData): EmbeddableVideo[] {
  const chainTweets = (tweet.replyChain ?? []).flatMap((chainTweet) => [chainTweet, chainTweet.quote]);

  return [tweet, tweet.quote, ...chainTweets]
    .flatMap((target) => {
      if (target == null) {
        return [];
      }

      const media = getFirstMedia(target.media);

      if ((media?.type !== "video" && media?.type !== "gif") || media.url === undefined || media.url === "") {
        return [];
      }

      return [{ target, video: { ...media, url: media.url } }];
    })
    .slice(0, MAX_EMBEDDED_VIDEOS);
}

export function findNodePath(root: Node, target: Node): number[] | null {
  if (root === target) {
    return [];
  }

  if (root.type !== "container") {
    return null;
  }

  const children = root.children ?? [];

  for (let index = 0; index < children.length; index += 1) {
    const childPath = findNodePath(children[index]!, target);

    if (childPath !== null) {
      return [index, ...childPath];
    }
  }

  return null;
}

// Percent and aspect-ratio sizing resolves unreliably during measure(), so every
// box carries explicit pixel geometry — the same numbers the canvas renderer used.
export function buildTweetCard(params: BuildCardParams): Node {
  const cardWidth = params.width ?? LAYOUT.WIDTH;
  const cardWidthInner = cardWidth - LAYOUT.PADDING * 2;
  const chainContentWidth = cardWidthInner - LAYOUT.AVATAR_SIZE - LAYOUT.AVATAR_GAP;
  const chain = params.tweet.replyChain ?? [];

  const chainNodes = chain.map((chainTweet) =>
    replyChainItem(params.colors, params.failedUrls, chainTweet, chainContentWidth, params.video),
  );

  const dots = chain.length > 0 && params.tweet.hasMoreInChain === true ? [dotsIndicator(params.colors)] : [];

  const tail: Node[] = [
    headerRow(params.colors, params.failedUrls, params.tweet, chainContentWidth),
    box({
      children: buildTextParagraphs(
        params.tweet.text,
        {
          color: params.colors.text,
          fontSize: LAYOUT.FONT_SIZE_TEXT,
          lineHeight: LAYOUT.LINE_HEIGHT,
          width: cardWidthInner,
        },
        params.colors.accent,
      ),
      style: { marginTop: LAYOUT.AVATAR_GAP },
    }),
    ...tweetExtrasNodes(params.colors, cardWidthInner, params.failedUrls, params.tweet, params.video),
    ...(params.tweet.quote
      ? [
          quoteBox(
            params.colors,
            params.failedUrls,
            cardWidthInner,
            params.tweet.quote,
            hasTweetExtras(params.tweet),
            params.video,
          ),
        ]
      : []),
    footerRow(
      params.colors,
      params.tweet,
      cardWidthInner,
      // Media, article, and link blocks already end with their own bottom gap.
      FOOTER_GAP_TOP - (params.tweet.quote == null && hasTweetExtras(params.tweet) ? BLOCK_GAP_BOTTOM : 0),
    ),
  ];

  return wrapCardSurface(params.colors, cardWidth, [...dots, ...chainNodes, ...tail]);
}

export interface BuildPaginatedCardsParams {
  colors: ThemeColors;
  extrasOnOwnPage: boolean;
  failedUrls: Set<string>;
  pages: string[];
  tweet: TweetData;
  width?: number;
}

export function buildPaginatedTweetCards(params: BuildPaginatedCardsParams): Node[] {
  const cardWidth = params.width ?? LAYOUT.WIDTH;
  const cardWidthInner = cardWidth - LAYOUT.PADDING * 2;
  const chainContentWidth = cardWidthInner - LAYOUT.AVATAR_SIZE - LAYOUT.AVATAR_GAP;
  const chain = params.tweet.replyChain ?? [];
  const dots = chain.length > 0 && params.tweet.hasMoreInChain === true ? [dotsIndicator(params.colors)] : [];

  const chainNodes = chain.map((chainTweet) =>
    replyChainItem(params.colors, params.failedUrls, chainTweet, chainContentWidth),
  );

  const totalPages = params.pages.length + (params.extrasOnOwnPage ? 1 : 0);

  const textPageNodes = params.pages.map((pageText, index) => {
    const isFirst = index === 0;
    const isLast = !params.extrasOnOwnPage && index === params.pages.length - 1;
    const badge = `${index + 1} / ${totalPages}`;

    const header = isFirst
      ? [...dots, ...chainNodes, headerRow(params.colors, params.failedUrls, params.tweet, chainContentWidth, badge)]
      : [continuationHeaderRow(params.colors, params.failedUrls, params.tweet, cardWidthInner, badge)];

    const bodyNodes =
      pageText.trim() === ""
        ? []
        : [
            box({
              children: buildTextParagraphs(
                pageText,
                {
                  color: params.colors.text,
                  fontSize: LAYOUT.FONT_SIZE_TEXT,
                  lineHeight: LAYOUT.LINE_HEIGHT,
                  width: cardWidthInner,
                },
                params.colors.accent,
              ),
              style: { marginTop: LAYOUT.AVATAR_GAP },
            }),
          ];

    const trailing = isLast
      ? [
          ...tweetExtrasNodes(params.colors, cardWidthInner, params.failedUrls, params.tweet),
          ...(params.tweet.quote
            ? [
                quoteBox(
                  params.colors,
                  params.failedUrls,
                  cardWidthInner,
                  params.tweet.quote,
                  hasTweetExtras(params.tweet),
                ),
              ]
            : []),
          footerRow(
            params.colors,
            params.tweet,
            cardWidthInner,
            FOOTER_GAP_TOP - (params.tweet.quote == null && hasTweetExtras(params.tweet) ? BLOCK_GAP_BOTTOM : 0),
          ),
        ]
      : [];

    return wrapCardSurface(params.colors, cardWidth, [
      ...header,
      ...bodyNodes,
      ...trailing,
      pageDotsBar(params.colors, cardWidthInner, index, totalPages),
    ]);
  });

  if (!params.extrasOnOwnPage) {
    return textPageNodes;
  }

  const extrasIndex = params.pages.length;

  const extrasPage = wrapCardSurface(params.colors, cardWidth, [
    continuationHeaderRow(
      params.colors,
      params.failedUrls,
      params.tweet,
      cardWidthInner,
      `${extrasIndex + 1} / ${totalPages}`,
    ),
    ...tweetExtrasNodes(params.colors, cardWidthInner, params.failedUrls, params.tweet),
    ...(params.tweet.quote
      ? [quoteBox(params.colors, params.failedUrls, cardWidthInner, params.tweet.quote, hasTweetExtras(params.tweet))]
      : []),
    footerRow(
      params.colors,
      params.tweet,
      cardWidthInner,
      FOOTER_GAP_TOP - (params.tweet.quote == null && hasTweetExtras(params.tweet) ? BLOCK_GAP_BOTTOM : 0),
    ),
    pageDotsBar(params.colors, cardWidthInner, extrasIndex, totalPages),
  ]);

  return [...textPageNodes, extrasPage];
}

export interface BuildHeroPreviewParams {
  charCount: number;
  colors: ThemeColors;
  failedUrls: Set<string>;
  readMinutes: number;
  tweet: TweetData;
}

export function buildHeroPreviewCard(params: BuildHeroPreviewParams): Node {
  const cardWidth = LAYOUT.WIDTH;
  const cardWidthInner = cardWidth - LAYOUT.PADDING * 2;
  const chainContentWidth = cardWidthInner - LAYOUT.AVATAR_SIZE - LAYOUT.AVATAR_GAP;
  const previewSource = cleanTweetText(params.tweet.text).slice(0, HERO_PREVIEW_MAX_CHARS);
  const fadeRgb = hexToRgb(params.colors.cardBackground);

  const previewBlock = box({
    children: [
      ...buildTextParagraphs(
        previewSource,
        {
          color: params.colors.text,
          fontSize: LAYOUT.FONT_SIZE_TEXT,
          lineHeight: LAYOUT.LINE_HEIGHT,
          width: cardWidthInner,
        },
        params.colors.accent,
      ),
      box({
        style: {
          backgroundImage: `linear-gradient(to bottom, rgba(${fadeRgb}, 0), rgba(${fadeRgb}, 1))`,
          bottom: 0,
          height: HERO_FADE_HEIGHT,
          left: 0,
          position: "absolute",
          right: 0,
        },
      }),
    ],
    style: {
      marginTop: LAYOUT.AVATAR_GAP,
      maxHeight: HERO_PREVIEW_HEIGHT,
      overflow: "hidden",
      position: "relative",
      width: cardWidthInner,
    },
  });

  const ctaBar = box({
    children: [
      text(`${params.charCount.toLocaleString("en-US")} chars · ${params.readMinutes} min read`, {
        color: params.colors.secondaryText,
        fontSize: LAYOUT.FONT_SIZE_STATS,
      }),
      text("Read full post →", {
        color: params.colors.accent,
        fontSize: LAYOUT.FONT_SIZE_STATS,
        fontWeight: 700,
        marginLeft: "auto",
      }),
    ],
    style: {
      alignItems: "center",
      borderColor: params.colors.border,
      borderRadius: 8,
      borderStyle: "solid",
      borderWidth: 1,
      flexDirection: "row",
      marginTop: 12,
      paddingBottom: 10,
      paddingLeft: 12,
      paddingRight: 12,
      paddingTop: 10,
      width: cardWidthInner,
    },
  });

  return wrapCardSurface(params.colors, cardWidth, [
    headerRow(params.colors, params.failedUrls, params.tweet, chainContentWidth),
    previewBlock,
    ctaBar,
    footerRow(params.colors, params.tweet, cardWidthInner, 16),
  ]);
}

function wrapCardSurface(colors: ThemeColors, cardWidth: number, children: Node[]): Node {
  const card = box({
    children,
    style: {
      backgroundColor: colors.cardBackground,
      borderColor: colors.border,
      borderStyle: "solid",
      borderWidth: 1,
      padding: LAYOUT.PADDING,
      // Inherited by every text block: avoids a lone word on the last line.
      textWrap: "pretty",
      width: cardWidth,
    },
  });

  return box({
    children: [card],
    style: { backgroundColor: colors.background, width: cardWidth },
  });
}

function footerRow(colors: ThemeColors, tweet: TweetData, width: number, marginTop: number): Node {
  return box({
    children: [
      box({
        children: [
          statItem(STAT_ICONS.reply, tweet.replies, colors.secondaryText),
          statItem(STAT_ICONS.repost, tweet.retweets, colors.secondaryText),
          statItem(STAT_ICONS.like, tweet.likes, colors.secondaryText),
        ],
        style: { flexDirection: "row", gap: 16 },
      }),
      ...(tweet.createdAt
        ? [
            text(formatTweetTimestamp(tweet.createdAt), {
              color: colors.secondaryText,
              fontSize: LAYOUT.FONT_SIZE_STATS,
              marginLeft: "auto",
            }),
          ]
        : []),
    ],
    style: {
      alignItems: "center",
      flexDirection: "row",
      marginTop,
      width,
    },
  });
}

function continuationHeaderRow(
  colors: ThemeColors,
  failedUrls: Set<string>,
  tweet: TweetData,
  width: number,
  pageBadge: string,
): Node {
  return box({
    children: [
      avatarOrFallback(tweet.authorAvatarUrl, CONT_AVATAR_SIZE, colors, failedUrls),
      box({
        children: [
          text(tweet.authorName, {
            color: colors.text,
            fontSize: CONT_FONT_SIZE,
            fontWeight: 700,
            ...TRUNCATE,
            flexShrink: 0,
            maxWidth: "60%",
          }),
          text(`@${tweet.authorUsername}`, {
            color: colors.secondaryText,
            fontSize: CONT_FONT_SIZE,
            marginLeft: 4,
            ...TRUNCATE,
          }),
        ],
        style: { alignItems: "baseline", flexDirection: "row", flexShrink: 1, minWidth: 0 },
      }),
      text(pageBadge, {
        color: colors.secondaryText,
        flexShrink: 0,
        fontSize: CONT_FONT_SIZE,
        fontWeight: 700,
        marginLeft: "auto",
        whiteSpace: "nowrap",
      }),
    ],
    style: {
      alignItems: "center",
      borderBottomColor: colors.border,
      borderBottomStyle: "solid",
      borderBottomWidth: 1,
      flexDirection: "row",
      gap: 8,
      paddingBottom: 10,
      width,
    },
  });
}

function pageDotsBar(colors: ThemeColors, width: number, activeIndex: number, total: number): Node {
  return box({
    children: Array.from({ length: total }, (_, index) =>
      box({
        style: {
          backgroundColor: index === activeIndex ? colors.accent : colors.border,
          borderRadius: PAGE_DOT_SIZE,
          height: PAGE_DOT_SIZE,
          width: index === activeIndex ? PAGE_DOT_ACTIVE_WIDTH : PAGE_DOT_SIZE,
        },
      }),
    ),
    style: {
      alignItems: "center",
      borderTopColor: colors.border,
      borderTopStyle: "solid",
      borderTopWidth: 1,
      flexDirection: "row",
      gap: PAGE_DOT_GAP,
      justifyContent: "center",
      marginTop: 14,
      paddingTop: 10,
      width,
    },
  });
}

function hexToRgb(hex: string): string {
  const clean = hex.replace(/^#/u, "");
  const r = Number.parseInt(clean.slice(0, 2), 16);
  const g = Number.parseInt(clean.slice(2, 4), 16);
  const b = Number.parseInt(clean.slice(4, 6), 16);

  return `${r}, ${g}, ${b}`;
}

export function collectTweetImageUrls(tweet: TweetData, quoteDepth = 0): Set<string> {
  const urls = new Set<string>([tweet.authorAvatarUrl]);
  const media = getFirstMedia(tweet.media);

  if (media) {
    const mediaUrl = getMediaImageUrl(media);

    if (mediaUrl !== "") {
      urls.add(mediaUrl);
    }
  }

  // Level 3 inner quotes render avatar + capped media only (no article/card covers or Level 4).
  if (quoteDepth >= 2) {
    return urls;
  }

  if (tweet.article?.coverMedia) {
    urls.add(tweet.article.coverMedia.url);
  }

  if (tweet.card?.image) {
    urls.add(tweet.card.image.url);
  }

  if (tweet.quote) {
    for (const url of collectTweetImageUrls(tweet.quote, quoteDepth + 1)) {
      urls.add(url);
    }
  }

  for (const chainTweet of tweet.replyChain ?? []) {
    for (const url of collectTweetImageUrls(chainTweet, 0)) {
      urls.add(url);
    }
  }

  return urls;
}

/** Drops remote-image nodes whose fetch failed (such as an article cover), so the render does not fetch them again. */
export function stripUnavailableImages(node: Node, fetchedBytes: Map<string, Uint8Array>): void {
  if (node.type !== "container") {
    return;
  }

  node.children = (node.children ?? []).filter((child) => {
    if (child.type === "image" && typeof child.src === "string" && child.src.startsWith("http")) {
      return fetchedBytes.has(child.src);
    }

    stripUnavailableImages(child, fetchedBytes);

    return true;
  });
}

export type TextRunKind = "link" | "mention" | "hashtag" | "plain";

export interface TextRun {
  kind: TextRunKind;
  value: string;
}

const TOKEN_RE =
  /(?<token>https?:\/\/\S+|(?<![\p{L}\p{N}_.%+-])@\w{1,15}|(?<![\p{L}\p{N}_])#[\p{L}\p{N}_][\p{L}\p{N}_\p{M}]*)/gu;

// Sentence punctuation hugging a URL belongs to the sentence, not the address.
const TRAILING_URL_PUNCT_RE =
  /(?<![.,;:!?"'“”‘’«»‹›「」『』（）【】。、，！？；：…])[.,;:!?"'“”‘’«»‹›「」『』（）【】。、，！？；：…]+$/u;

export function splitTextRuns(line: string): TextRun[] {
  const runs: TextRun[] = [];
  let last = 0;

  for (const match of line.matchAll(TOKEN_RE)) {
    const token = match.groups?.token ?? match[0];
    const index = match.index ?? 0;

    if (index > last) {
      runs.push({ kind: "plain", value: line.slice(last, index) });
    }

    if (token.startsWith("http")) {
      const { url, tail } = splitUrlTail(token);
      runs.push({ kind: "link", value: url });

      if (tail !== "") {
        runs.push({ kind: "plain", value: tail });
      }
    } else {
      runs.push({ kind: token.startsWith("@") ? "mention" : "hashtag", value: token });
    }

    last = index + token.length;
  }

  if (last < line.length) {
    runs.push({ kind: "plain", value: line.slice(last) });
  }

  // URL-tail peeling can leave adjacent plain runs ("peel" + "suffix").
  const merged: TextRun[] = [];

  for (const run of runs) {
    const prev = merged.at(-1);

    if (prev?.kind === "plain" && run.kind === "plain") {
      prev.value += run.value;
    } else {
      merged.push(run);
    }
  }

  return merged;
}

// Peels sentence punctuation off a URL tail, unwinding to the last balanced
// bracket: "(https://x/y))" keeps one ")" inside the link, the outer lands
// back in plain text.
const CLOSING_TO_OPENING: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

function splitUrlTail(token: string): { url: string; tail: string } {
  let url = token;
  let tail = "";

  for (;;) {
    const punct = TRAILING_URL_PUNCT_RE.exec(url)?.[0] ?? "";

    if (punct !== "") {
      tail = punct + tail;
      url = url.slice(0, -punct.length);
      continue;
    }

    const closer = /[)\]}]$/u.exec(url)?.[0];

    if (closer === undefined || closer === "") {
      return { url, tail };
    }

    const opener = CLOSING_TO_OPENING[closer] ?? "";

    if (url.split(closer).length <= url.split(opener).length) {
      return { url, tail };
    }

    tail = closer + tail;
    url = url.slice(0, -closer.length);
  }
}

export function cleanTweetText(rawText: string): string {
  return (
    rawText
      // Strip leading "@mention " prefixes before paragraph processing.
      .replace(/^(?:@\w+\s*)+/u, "")
      .trimStart()
      .replace(HASHTAG_BLOCK_RE, "\n\n$<hashtagBlock>")
  );
}

export interface SplitTextOptions {
  firstPageChars: number;
  nextPageChars: number;
}

const SENTENCE_SPLIT_RE = /(?<=[.!?。！？])\s+/u;

/** Splits long tweet text into balanced pages at paragraph, line, sentence, or word boundaries. */
export function splitTextIntoPages(rawText: string, options: SplitTextOptions): string[] {
  const cleaned = cleanTweetText(rawText).trim();

  if (cleaned === "") {
    return [""];
  }

  const paragraphs = cleaned
    .split(/\n\n+/u)
    .map((paragraph) => paragraph.trim())
    .filter((paragraph) => paragraph !== "");

  const state: PageSplitState = { current: "", options, pages: [] };

  for (const paragraph of paragraphs) {
    appendParagraphToPages(state, paragraph);
  }

  flushSplitPage(state);

  return state.pages.length > 0 ? state.pages : [cleaned];
}

interface PageSplitState {
  current: string;
  options: SplitTextOptions;
  pages: string[];
}

function flushSplitPage(state: PageSplitState): void {
  if (state.current !== "") {
    state.pages.push(state.current);
    state.current = "";
  }
}

function appendSplitUnit(state: PageSplitState, unit: string, separator: string): void {
  const budget = state.pages.length === 0 ? state.options.firstPageChars : state.options.nextPageChars;

  if (state.current === "") {
    if (unit.length <= budget) {
      state.current = unit;

      return;
    }

    for (const piece of splitOversizedUnit(unit, budget)) {
      appendSplitUnit(state, piece, " ");
    }

    return;
  }

  if (state.current.length + separator.length + unit.length <= budget) {
    state.current = `${state.current}${separator}${unit}`;

    return;
  }

  flushSplitPage(state);
  appendSplitUnit(state, unit, separator);
}

function appendParagraphToPages(state: PageSplitState, paragraph: string): void {
  const budget = state.pages.length === 0 ? state.options.firstPageChars : state.options.nextPageChars;

  if (state.current === "" && paragraph.length <= budget) {
    state.current = paragraph;

    return;
  }

  if (state.current !== "" && state.current.length + 2 + paragraph.length <= budget) {
    state.current = `${state.current}\n\n${paragraph}`;

    return;
  }

  if (state.current !== "" && paragraph.length <= state.options.nextPageChars) {
    flushSplitPage(state);
    state.current = paragraph;

    return;
  }

  const lines = paragraph
    .split(/\n/u)
    .map((line) => line.trim())
    .filter((line) => line !== "");

  for (const [lineIndex, line] of lines.entries()) {
    const sep = lineIndex === 0 ? "\n\n" : "\n";

    if (line.length <= state.options.nextPageChars) {
      appendSplitUnit(state, line, sep);
      continue;
    }

    const sentences = line
      .split(SENTENCE_SPLIT_RE)
      .map((sentence) => sentence.trim())
      .filter((sentence) => sentence !== "");

    for (const [sentIndex, sentence] of sentences.entries()) {
      appendSplitUnit(state, sentence, sentIndex === 0 ? sep : " ");
    }
  }
}

function splitOversizedUnit(unit: string, budget: number): string[] {
  const words = unit.split(/\s+/u).filter((word) => word !== "");

  if (words.length <= 1) {
    const slices: string[] = [];

    for (let offset = 0; offset < unit.length; offset += budget) {
      slices.push(unit.slice(offset, offset + budget));
    }

    return slices;
  }

  return words;
}

// Mirrors the old wrapText preprocessing: leading mentions stripped, a blank
// line forced before a trailing hashtag block, "\n\n" starts a spaced paragraph,
// single "\n" a plain line break. Like X, links, mentions, and hashtags render
// in the theme accent color at regular weight: one block host per paragraph
// carries the runs as inline text, so wrapping flows like normal text.
export function buildTextParagraphs(rawText: string, style: Style, accent: string): Node[] {
  const cleaned = cleanTweetText(rawText);

  const paragraphs = cleaned.split(/\n\n+/u);

  return paragraphs.flatMap((paragraph, pIndex) => {
    const lines = paragraph
      .split(/\n/u)
      .map((line) => line.trim())
      .filter((line) => line !== "");

    if (lines.length === 0) {
      return [];
    }

    const isLastParagraph = pIndex === paragraphs.length - 1;
    const marginBottom = isLastParagraph ? 0 : LAYOUT.PARAGRAPH_GAP;
    // Breaks over-long tokens (URLs) instead of overflowing the card,
    // matching the old breakLongWord behavior. Clamping belongs to the block
    // that lays out the runs, not to the runs themselves.
    const { width, lineClamp, ...textStyle } = style;

    const runs = lines.flatMap((line, lIndex) => [
      ...(lIndex === 0 ? [] : [{ kind: "plain", value: "\n" } satisfies TextRun]),
      ...splitTextRuns(line),
    ]);

    return [
      box({
        children: [
          container({
            children: runs.map((run) => {
              const runStyle: Style = {
                display: "inline",
                whiteSpace: "pre-line",
                overflowWrap: "anywhere",
                ...textStyle,
              };

              if (run.kind !== "plain") {
                runStyle.color = accent;
                runStyle.fontWeight = 400;
              }

              return text(run.value, runStyle);
            }),
            style: { display: "block", lineClamp, width },
          }),
        ],
        style: { marginBottom, width },
      }),
    ];
  });
}

function headerRow(
  colors: ThemeColors,
  failedUrls: Set<string>,
  tweet: TweetData,
  contentWidth: number,
  pageBadge?: string,
): Node {
  const language = getTranslationLanguage(tweet);

  return box({
    children: [
      avatarOrFallback(tweet.authorAvatarUrl, LAYOUT.AVATAR_SIZE, colors, failedUrls),
      box({
        children: [
          box({
            children: [
              text(tweet.authorName, {
                color: colors.text,
                fontSize: LAYOUT.FONT_SIZE_NAME,
                fontWeight: 700,
                ...TRUNCATE,
              }),
              ...(pageBadge === undefined
                ? []
                : [
                    text(pageBadge, {
                      color: colors.secondaryText,
                      flexShrink: 0,
                      fontSize: CONT_FONT_SIZE,
                      fontWeight: 700,
                      marginLeft: "auto",
                      whiteSpace: "nowrap",
                    }),
                  ]),
            ],
            style: { alignItems: "baseline", flexDirection: "row", gap: 8, width: contentWidth },
          }),
          box({
            children: [
              text(`@${tweet.authorUsername}`, {
                color: colors.secondaryText,
                fontSize: LAYOUT.FONT_SIZE_USERNAME,
              }),
              ...(language !== null && language !== ""
                ? translationBadge(language, colors, LAYOUT.FONT_SIZE_USERNAME)
                : []),
            ],
            style: {
              display: "flex",
              flexDirection: "row",
              flexWrap: "wrap",
              marginTop: 2,
              width: contentWidth,
            },
          }),
        ],
      }),
    ],
    style: { display: "flex", flexDirection: "row", gap: LAYOUT.AVATAR_GAP },
  });
}

function nameRowNodes(colors: ThemeColors, fontSize: number, tweet: TweetData): Node[] {
  const language = getTranslationLanguage(tweet);

  // Like X, name, handle, and date stay on one line: the handle truncates
  // first, then the name, and the date never does.
  return [
    box({
      children: [
        box({
          children: [
            // Keeps its full width until it alone overflows the space before the date.
            text(tweet.authorName, {
              color: colors.text,
              fontSize,
              fontWeight: 700,
              ...TRUNCATE,
              flexShrink: 0,
              maxWidth: "100%",
            }),
            // Takumi trims leading spaces in text nodes, so separators need explicit margins.
            text(`@${tweet.authorUsername}`, { color: colors.secondaryText, fontSize, marginLeft: 4, ...TRUNCATE }),
          ],
          style: { alignItems: "baseline", flexDirection: "row", ...TRUNCATE },
        }),
        ...(tweet.createdAt
          ? [
              text(`· ${formatShortDate(tweet.createdAt)}`, {
                color: colors.secondaryText,
                flexShrink: 0,
                fontSize,
                marginLeft: 4,
                whiteSpace: "nowrap",
              }),
            ]
          : []),
      ],
      style: { alignItems: "baseline", flexDirection: "row", flexShrink: 1, minWidth: 0 },
    }),
    ...(language !== null && language !== "" ? translationBadge(language, colors, fontSize) : []),
  ];
}

const TRUNCATE: Style = {
  flexShrink: 1,
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
};

function translationBadge(language: string, colors: ThemeColors, fontSize: number): Node[] {
  return [
    text("·", { color: colors.secondaryText, fontSize, marginInline: 3 }),
    text(`Translated from ${language}`, { color: colors.text, fontSize }),
  ];
}

function replyChainItem(
  colors: ThemeColors,
  failedUrls: Set<string>,
  tweet: TweetData,
  chainContentWidth: number,
  video?: VideoEmbed,
): Node {
  const avatar = avatarOrFallback(tweet.authorAvatarUrl, LAYOUT.AVATAR_SIZE, colors, failedUrls);

  // Reply avatars must not take space in the flex column and push the chain down.
  if (avatar.type !== "text") {
    avatar.style = { ...avatar.style, left: 0, top: 0, position: "absolute" };
  }

  return box({
    style: {
      marginBottom: LAYOUT.AVATAR_GAP,
      minHeight: LAYOUT.AVATAR_SIZE + LAYOUT.AVATAR_GAP,
      paddingLeft: LAYOUT.AVATAR_SIZE + LAYOUT.AVATAR_GAP,
      position: "relative",
    },
    children: [
      avatar,
      box({
        style: {
          backgroundColor: colors.border,
          bottom: -LAYOUT.AVATAR_GAP / 2,
          left: (LAYOUT.AVATAR_SIZE - REPLY_LINE_WIDTH) / 2,
          position: "absolute",
          top: LAYOUT.AVATAR_SIZE + 4,
          width: REPLY_LINE_WIDTH,
        },
      }),
      box({
        children: [
          box({
            children: nameRowNodes(colors, REPLY_FONT_SIZE_NAME, tweet),
            style: {
              alignItems: "baseline",
              display: "flex",
              flexDirection: "row",
              flexWrap: "wrap",
              width: chainContentWidth,
            },
          }),
          box({
            children: buildTextParagraphs(
              tweet.text,
              {
                color: colors.text,
                fontSize: REPLY_FONT_SIZE_TEXT,
                lineHeight: LAYOUT.LINE_HEIGHT,
                width: chainContentWidth,
              },
              colors.accent,
            ),
            style: { marginTop: LAYOUT.TEXT_GAP },
          }),
          ...tweetExtrasNodes(colors, chainContentWidth, failedUrls, tweet, video),
          ...(tweet.quote
            ? [quoteBox(colors, failedUrls, chainContentWidth, tweet.quote, hasTweetExtras(tweet), video)]
            : []),
        ],
        style: { width: chainContentWidth },
      }),
    ],
  });
}

function dotsIndicator(colors: ThemeColors): Node {
  return box({
    children: [
      box({
        children: [0, 1, 2].map(() =>
          box({
            style: {
              backgroundColor: colors.border,
              borderRadius: DOT_SIZE,
              height: DOT_SIZE,
              width: DOT_SIZE,
            },
          }),
        ),
        style: {
          display: "flex",
          flexDirection: "column",
          gap: DOT_GAP,
          left: (LAYOUT.AVATAR_SIZE - DOT_SIZE) / 2,
          position: "absolute",
          top: (DOTS_INDICATOR_HEIGHT - (DOT_SIZE * 3 + DOT_GAP * 2)) / 2,
        },
      }),
    ],
    style: { height: DOTS_INDICATOR_HEIGHT, position: "relative" },
  });
}

// Media and article blocks shared by the main tweet, quotes, and reply items.
function tweetExtrasNodes(
  colors: ThemeColors,
  contentWidth: number,
  failedUrls: Set<string>,
  tweet: TweetData,
  video?: VideoEmbed,
): Node[] {
  const media = getFirstMedia(tweet.media);

  const onVideoSlot =
    video?.targets.has(tweet) === true
      ? (node: Node) => {
          video.onSlot(tweet, node);
        }
      : undefined;

  return [
    ...(media ? [mediaBlock(colors, contentWidth, media, failedUrls, onVideoSlot)] : []),
    ...(tweet.article ? [articleBlock(colors, contentWidth, tweet.article)] : []),
    ...(tweet.card ? [linkCardBlock(colors, contentWidth, tweet.card, failedUrls)] : []),
  ];
}

function hasTweetExtras(tweet: TweetData): boolean {
  return getFirstMedia(tweet.media) !== null || tweet.article != null || tweet.card != null;
}

// Matches X's quote card: inline 20px avatar on the header row so quote text spans
// the full inner width, and a 2px vertical left bar for Level 3 nested quotes.
function quoteBox(
  colors: ThemeColors,
  failedUrls: Set<string>,
  outerWidth: number,
  quote: TweetData,
  hasPrecedingExtra: boolean,
  video?: VideoEmbed,
): Node {
  const innerWidth = outerWidth - QUOTE_PADDING * 2;
  const headerNameWidth = innerWidth - QUOTE_AVATAR_SIZE - QUOTE_HEADER_GAP;

  const children: Node[] = [
    box({
      children: [
        avatarOrFallback(quote.authorAvatarUrl, QUOTE_AVATAR_SIZE, colors, failedUrls),
        box({
          children: nameRowNodes(colors, QUOTE_FONT_SIZE_NAME, quote),
          style: {
            alignItems: "baseline",
            display: "flex",
            flexDirection: "row",
            flexWrap: "wrap",
            width: headerNameWidth,
          },
        }),
      ],
      style: {
        alignItems: "center",
        display: "flex",
        flexDirection: "row",
        gap: QUOTE_HEADER_GAP,
        width: innerWidth,
      },
    }),
    ...(quote.text.trim() === ""
      ? []
      : [
          box({
            children: buildTextParagraphs(
              quote.text,
              {
                color: colors.text,
                fontSize: QUOTE_FONT_SIZE_TEXT,
                lineHeight: LAYOUT.LINE_HEIGHT,
                width: innerWidth,
              },
              colors.accent,
            ),
            style: { marginTop: 6 },
          }),
        ]),
  ];

  children.push(...tweetExtrasNodes(colors, innerWidth, failedUrls, quote, video));

  if (quote.quote) {
    children.push(innerQuoteBox(colors, failedUrls, innerWidth, quote.quote));
  }

  return box({
    style: {
      borderColor: colors.border,
      borderRadius: LAYOUT.MEDIA_BORDER_RADIUS,
      borderStyle: "solid",
      borderWidth: 1,
      marginTop: hasPrecedingExtra ? 0 : LAYOUT.AVATAR_GAP,
      padding: QUOTE_PADDING,
      width: outerWidth,
    },
    children,
  });
}

function innerQuoteBox(colors: ThemeColors, failedUrls: Set<string>, outerWidth: number, innerQuote: TweetData): Node {
  const rowWidth = outerWidth - INNER_QUOTE_BAR_INDENT;
  const contentWidth = rowWidth - INNER_QUOTE_BAR_WIDTH - INNER_QUOTE_BAR_GAP;
  const headerNameWidth = contentWidth - INNER_QUOTE_AVATAR_SIZE - QUOTE_HEADER_GAP;
  // Collapse paragraph breaks into single line breaks so one block owns the 4-line clamp.
  const collapsedText = cleanTweetText(innerQuote.text).replaceAll(/\n\n+/gu, "\n").trim();
  const attachment = innerQuoteAttachmentNode(colors, failedUrls, contentWidth, innerQuote);

  const contentChildren: Node[] = [
    box({
      children: [
        avatarOrFallback(innerQuote.authorAvatarUrl, INNER_QUOTE_AVATAR_SIZE, colors, failedUrls),
        box({
          children: nameRowNodes(colors, INNER_QUOTE_FONT_SIZE_NAME, innerQuote),
          style: {
            alignItems: "baseline",
            display: "flex",
            flexDirection: "row",
            flexWrap: "wrap",
            width: headerNameWidth,
          },
        }),
      ],
      style: {
        alignItems: "center",
        display: "flex",
        flexDirection: "row",
        gap: QUOTE_HEADER_GAP,
        width: contentWidth,
      },
    }),
    ...(collapsedText === ""
      ? []
      : [
          box({
            children: buildTextParagraphs(
              collapsedText,
              {
                color: colors.text,
                fontSize: INNER_QUOTE_FONT_SIZE_TEXT,
                lineClamp: INNER_QUOTE_MAX_LINES,
                lineHeight: LAYOUT.LINE_HEIGHT,
                width: contentWidth,
              },
              colors.accent,
            ),
            style: { marginTop: LAYOUT.TEXT_GAP },
          }),
        ]),
    ...(attachment === null ? [] : [attachment]),
  ];

  return box({
    children: [
      box({
        style: {
          backgroundColor: colors.border,
          borderRadius: 1,
          flexShrink: 0,
          width: INNER_QUOTE_BAR_WIDTH,
        },
      }),
      box({
        children: contentChildren,
        style: { marginLeft: INNER_QUOTE_BAR_GAP, width: contentWidth },
      }),
    ],
    style: {
      alignItems: "stretch",
      flexDirection: "row",
      marginLeft: INNER_QUOTE_BAR_INDENT,
      marginTop: 10,
      width: rowWidth,
    },
  });
}

function innerQuoteAttachmentNode(
  colors: ThemeColors,
  failedUrls: Set<string>,
  contentWidth: number,
  tweet: TweetData,
): Node | null {
  const media = getFirstMedia(tweet.media);

  if (media) {
    const mediaUrl = getMediaImageUrl(media);

    if (mediaUrl !== "" && !failedUrls.has(mediaUrl)) {
      const naturalHeight = scaledHeight(media.width, media.height, contentWidth);
      const renderHeight = Math.min(naturalHeight, INNER_QUOTE_MEDIA_MAX_HEIGHT);

      // Keep tall/portrait media uncropped by scaling width proportionally when height hits the cap.
      const renderWidth =
        naturalHeight > INNER_QUOTE_MEDIA_MAX_HEIGHT
          ? Math.round((media.width / media.height) * renderHeight)
          : contentWidth;

      const isVideo = media.type === "video" || media.type === "gif";

      return box({
        children: [
          image({
            src: mediaUrl,
            style: { height: renderHeight, objectFit: "cover", width: renderWidth },
          }),
          ...(isVideo ? [playButtonOverlay(renderWidth, renderHeight)] : []),
        ],
        style: {
          backgroundColor: colors.background,
          borderRadius: INNER_QUOTE_MEDIA_RADIUS,
          height: renderHeight,
          marginTop: 8,
          overflow: "hidden",
          position: "relative",
          width: renderWidth,
        },
      });
    }
  }

  const label = getInnerQuoteAttachmentLabel(tweet);

  if (label === null) {
    return null;
  }

  return box({
    children: [
      text(label, {
        color: colors.secondaryText,
        fontSize: LAYOUT.FONT_SIZE_STATS,
      }),
    ],
    style: {
      alignSelf: "flex-start",
      borderColor: colors.border,
      borderRadius: 6,
      borderStyle: "solid",
      borderWidth: 1,
      marginTop: 6,
      paddingBottom: 2,
      paddingLeft: 8,
      paddingRight: 8,
      paddingTop: 2,
    },
  });
}

function getInnerQuoteAttachmentLabel(tweet: TweetData): string | null {
  const media = getFirstMedia(tweet.media);

  if (media?.type === "video") {
    return "Video attached";
  }

  if (media?.type === "gif") {
    return "GIF attached";
  }

  if (media) {
    return "Photo attached";
  }

  if (tweet.article) {
    return `Article: ${tweet.article.title}`;
  }

  return null;
}

function articleBlock(colors: ThemeColors, contentWidth: number, article: ArticleData): Node {
  const innerWidth = contentWidth - ARTICLE_PADDING * 2;
  const cover = article.coverMedia;
  const children: Node[] = [];

  if (cover) {
    children.push(
      image({
        src: cover.url,
        style: {
          height: scaledHeight(cover.width, cover.height, contentWidth),
          objectFit: "cover",
          width: contentWidth,
        },
      }),
    );
  }

  children.push(
    box({
      children: [
        box({
          children: buildTextParagraphs(
            article.title,
            {
              color: colors.text,
              fontSize: ARTICLE_TITLE_FONT_SIZE,
              fontWeight: 700,
              lineHeight: LAYOUT.LINE_HEIGHT,
              width: innerWidth,
            },
            colors.accent,
          ),
          style: { textWrap: "balance" },
        }),
        box({
          // One collapsed paragraph so the clamp bounds the whole preview, as X does.
          children: buildTextParagraphs(
            article.previewText.replaceAll(/\s+/gu, " "),
            {
              color: colors.secondaryText,
              fontSize: ARTICLE_PREVIEW_FONT_SIZE,
              lineClamp: ARTICLE_PREVIEW_MAX_LINES,
              lineHeight: LAYOUT.LINE_HEIGHT,
              width: innerWidth,
            },
            colors.accent,
          ),
          style: { marginTop: LAYOUT.TEXT_GAP },
        }),
      ],
      style: { padding: ARTICLE_PADDING },
    }),
  );

  return box({
    style: {
      borderColor: colors.border,
      borderRadius: LAYOUT.MEDIA_BORDER_RADIUS,
      borderStyle: "solid",
      borderWidth: 1,
      marginBottom: BLOCK_GAP_BOTTOM,
      marginTop: LAYOUT.AVATAR_GAP,
      overflow: "hidden",
      width: contentWidth,
    },
    children,
  });
}

// X's large link preview: image with the title overlaid, domain underneath.
// Without a usable image the title and domain sit in a bordered box instead.
function linkCardBlock(colors: ThemeColors, contentWidth: number, card: LinkCardData, failedUrls: Set<string>): Node {
  const cover = card.image && !failedUrls.has(card.image.url) ? card.image : null;

  const domainText = text(`From ${card.domain}`, {
    color: colors.secondaryText,
    fontSize: LAYOUT.FONT_SIZE_STATS,
  });

  if (!cover) {
    return box({
      children: [
        domainText,
        text(card.title, {
          color: colors.text,
          fontSize: LINK_CARD_TITLE_FONT_SIZE,
          lineClamp: LINK_CARD_TITLE_MAX_LINES,
          lineHeight: LAYOUT.LINE_HEIGHT,
          marginTop: LAYOUT.TEXT_GAP,
        }),
      ],
      style: {
        borderColor: colors.border,
        borderRadius: LAYOUT.MEDIA_BORDER_RADIUS,
        borderStyle: "solid",
        borderWidth: 1,
        marginBottom: BLOCK_GAP_BOTTOM,
        marginTop: LAYOUT.AVATAR_GAP,
        padding: ARTICLE_PADDING,
        width: contentWidth,
      },
    });
  }

  const height = scaledHeight(cover.width, cover.height, contentWidth);

  return box({
    children: [
      box({
        children: [
          image({ src: cover.url, style: { height, objectFit: "cover", width: contentWidth } }),
          box({
            // X keeps the overlay to one line so the title never hides the image.
            children: [text(card.title, { color: "#ffffff", fontSize: LINK_CARD_TITLE_FONT_SIZE, lineClamp: 1 })],
            style: {
              backgroundColor: "rgba(0, 0, 0, 0.75)",
              borderRadius: 4,
              bottom: LINK_CARD_TITLE_INSET,
              left: LINK_CARD_TITLE_INSET,
              maxWidth: contentWidth - LINK_CARD_TITLE_INSET * 2,
              paddingBottom: 2,
              paddingLeft: 6,
              paddingRight: 6,
              paddingTop: 2,
              position: "absolute",
            },
          }),
        ],
        style: {
          borderColor: colors.border,
          borderRadius: LAYOUT.MEDIA_BORDER_RADIUS,
          borderStyle: "solid",
          borderWidth: 1,
          height,
          overflow: "hidden",
          position: "relative",
          width: contentWidth,
        },
      }),
      box({ children: [domainText], style: { marginTop: LAYOUT.TEXT_GAP } }),
    ],
    style: { marginBottom: BLOCK_GAP_BOTTOM, marginTop: LAYOUT.AVATAR_GAP, width: contentWidth },
  });
}

function mediaBlock(
  colors: ThemeColors,
  contentWidth: number,
  media: MediaItem,
  failedUrls: Set<string>,
  onVideoSlot?: (node: Node) => void,
): Node {
  const unavailable = failedUrls.has(getMediaImageUrl(media));
  const height = scaledHeight(media.width, media.height, contentWidth);
  const isVideo = media.type === "video" || media.type === "gif";

  const node = box({
    style: {
      backgroundColor: colors.background,
      borderRadius: LAYOUT.MEDIA_BORDER_RADIUS,
      height,
      marginBottom: BLOCK_GAP_BOTTOM,
      marginTop: LAYOUT.AVATAR_GAP,
      overflow: "hidden",
      position: "relative",
      width: contentWidth,
    },
    children: [
      ...(unavailable
        ? []
        : [
            image({
              src: getMediaImageUrl(media),
              style: { height, objectFit: "cover", width: contentWidth },
            }),
          ]),
      ...(isVideo && onVideoSlot === undefined && !unavailable ? [playButtonOverlay(contentWidth, height)] : []),
    ],
  });

  onVideoSlot?.(node);

  return node;
}

// Lucide icons (ISC): message-circle, repeat-2, heart.
const STAT_ICONS = {
  reply:
    '<path d="M2.992 16.342a2 2 0 0 1 .094 1.167l-1.065 3.29a1 1 0 0 0 1.236 1.168l3.413-.998a2 2 0 0 1 1.099.092a10 10 0 1 0-4.777-4.719"/>',
  repost:
    '<path d="m2 9l3-3l3 3"/><path d="M13 18H7a2 2 0 0 1-2-2V6m17 9l-3 3l-3-3"/><path d="M11 6h6a2 2 0 0 1 2 2v10"/>',
  like: '<path d="M2 9.5a5.5 5.5 0 0 1 9.591-3.676a.56.56 0 0 0 .818 0A5.49 5.49 0 0 1 22 9.5c0 2.29-1.5 4-3 5.5l-5.492 5.313a2 2 0 0 1-3 .019L5 15c-1.5-1.5-3-3.2-3-5.5"/>',
};

const STAT_ICON_SIZE = 16;

function statItem(iconPaths: string, count: number | null | undefined, color: string): Node {
  return box({
    children: [
      image({
        src: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${iconPaths}</svg>`,
        style: { height: STAT_ICON_SIZE, width: STAT_ICON_SIZE },
      }),
      text(formatNumber(count), { color, fontSize: LAYOUT.FONT_SIZE_STATS }),
    ],
    style: { alignItems: "center", flexDirection: "row", gap: 6 },
  });
}

function playButtonOverlay(boxWidth: number, boxHeight: number): Node {
  return box({
    children: [
      box({
        style: {
          backgroundColor: "rgba(255, 255, 255, 0.85)",
          clipPath: "polygon(0% 0%, 100% 50%, 0% 100%)",
          height: PLAY_BUTTON_HEIGHT,
          marginLeft: 4,
          width: PLAY_BUTTON_WIDTH,
        },
      }),
    ],
    style: {
      alignItems: "center",
      display: "flex",
      height: boxHeight,
      justifyContent: "center",
      left: 0,
      position: "absolute",
      top: 0,
      width: boxWidth,
    },
  });
}

function avatarOrFallback(url: string, size: number, colors: ThemeColors, failedUrls?: Set<string>): Node {
  // Missing/blocked avatar URLs render as a plain circular placeholder.
  if (failedUrls?.has(url) === true) {
    return box({
      style: {
        backgroundColor: colors.secondaryText,
        borderRadius: size / 2,
        height: size,
        width: size,
      },
    });
  }

  return image({
    src: url,
    style: { borderRadius: size / 2, height: size, width: size },
  });
}

type MediaItem =
  | {
      formats: { jpeg: string; webp: string };
      height: number;
      type: "mosaic_photo";
      url: string;
      width: number;
    }
  | { type: "photo"; url: string; width: number; height: number }
  | {
      height: number;
      thumbnailUrl: string;
      type: "video" | "gif";
      url?: string;
      width: number;
    };

function scaledHeight(sourceWidth: number, sourceHeight: number, boxWidth: number): number {
  return Math.round((sourceHeight / sourceWidth) * boxWidth);
}

function getFirstMedia(media: TweetData["media"]): MediaItem | null {
  if (!media) {
    return null;
  }

  if (media.mosaic) {
    return { type: "mosaic_photo", ...media.mosaic };
  }

  const firstPhoto = media.photos?.at(0);

  if (firstPhoto) {
    return { type: "photo", ...firstPhoto };
  }

  const firstVideo = media.videos?.at(0);

  if (firstVideo) {
    return firstVideo;
  }

  return null;
}

function getMediaImageUrl(media: MediaItem): string {
  if (media.type === "mosaic_photo") {
    return media.formats.jpeg;
  }

  if (media.type === "photo") {
    return media.url;
  }

  return media.thumbnailUrl;
}

const ONE_MILLION = 1_000_000;
const ONE_THOUSAND = 1000;

function formatNumber(num: number | null | undefined): string {
  if (num == null) {
    return "0";
  }

  if (num >= ONE_MILLION) {
    return `${(num / ONE_MILLION).toFixed(1)}M`;
  }

  if (num >= ONE_THOUSAND) {
    return `${(num / ONE_THOUSAND).toFixed(1)}K`;
  }

  return num.toString();
}

const languageDisplayNames = new Intl.DisplayNames(["en"], { type: "language" });

// BCP47-ish language tag: 2-3 letter code with optional script and region.
const LANGUAGE_CODE_RE = /^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|\d{3}))?$/iu;

// Codes with no meaningful display name; never shown in the badge.
const UNTRANSLATABLE = new Set(["und", "mul", "zxx", "auto"]);

export function getTranslationLanguage(tweet: Pick<TweetData, "translation">): string | null {
  const raw = tweet.translation?.sourceLanguage?.trim();

  if (raw === undefined || raw === "") {
    return null;
  }

  // Upstream leaks its missing-i18n-key fallback ("language_zh", "language-ZH").
  const candidate = raw.replace(/^language[_-]+/iu, "").replaceAll("_", "-");
  const language = candidate === "" ? raw : candidate;

  // Already an English name ("Chinese") rather than a code: DisplayNames would
  // lowercase it, so only normalize the capitalization.
  if (!LANGUAGE_CODE_RE.test(language)) {
    if (UNTRANSLATABLE.has(language.toLowerCase())) {
      return null;
    }

    return language.charAt(0).toUpperCase() + language.slice(1);
  }

  if (UNTRANSLATABLE.has(language.toLowerCase())) {
    return null;
  }

  try {
    const display = languageDisplayNames.of(language);

    // Unknown codes round-trip unchanged; fall back to a capitalized code.
    if (display === undefined || display === "" || display.toLowerCase() === language.toLowerCase()) {
      return language.charAt(0).toUpperCase() + language.slice(1);
    }

    // ICU 78.1 (Bun 1.4.4) names region CN "China mainland"; cards say "China".
    return display.replace("China mainland", "China");
  } catch {
    return language.charAt(0).toUpperCase() + language.slice(1);
  }
}

const HASHTAG_BLOCK_RE = /\n(?<hashtagBlock>#\S+(?:\s+#\S+)*\s*)$/u;
