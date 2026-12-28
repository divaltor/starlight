import { logger } from "@/logger";
import path from "node:path";
import sharp from "sharp";
import type { Node } from "takumi-js";
import { Renderer, defaultFallbacks } from "takumi-js/node";
import type { MeasuredNode } from "takumi-js/node";
import {
  buildHeroPreviewCard,
  buildPaginatedTweetCards,
  buildTweetCard,
  cleanTweetText,
  collectTweetImageUrls,
  findNodePath,
  splitTextIntoPages,
  stripUnavailableImages,
} from "@/services/render/card";
import type { EmbeddableVideo } from "@/services/render/card";
import { LAYOUT } from "@/services/render/layout";
import { themes } from "@/services/render/themes";
import type { Theme } from "@/services/render/themes";
import { compositeTweetVideos } from "@/services/render/video";
import type { RenderVideoResult } from "@/services/render/video";

export interface ArticleCoverMedia {
  height: number;
  url: string;
  width: number;
}

export interface ArticleData {
  coverMedia?: ArticleCoverMedia | null;
  previewText: string;
  title: string;
}

export interface LinkCardData {
  domain: string;
  image: ArticleCoverMedia | null;
  title: string;
}

export interface TweetData {
  article?: ArticleData | null;
  authorAvatarUrl: string;
  authorName: string;
  authorUsername: string;
  card?: LinkCardData | null;
  createdAt?: Date | null;
  hasMoreInChain?: boolean;
  likes?: number | null;
  media?: {
    mosaic?: {
      formats: {
        jpeg: string;
        webp: string;
      };
      height: number;
      url: string;
      width: number;
    };
    photos?: { url: string; width: number; height: number }[];
    videos?: {
      height: number;
      thumbnailUrl: string;
      type: "video" | "gif";
      url?: string;
      width: number;
    }[];
  } | null;
  quote?: TweetData | null;
  replies?: number | null;
  replyChain?: TweetData[];
  retweets?: number | null;
  text: string;
  translation?: {
    sourceLanguage: string;
  } | null;
}

export interface RenderResult {
  buffer: Buffer;
  failedUrls: string[];
  height: number;
  width: number;
}

export type RenderedTweetOutput =
  | {
      card: RenderResult;
      kind: "single";
      tier: 1 | 2;
    }
  | {
      kind: "paginated";
      pages: RenderResult[];
      tier: 3;
    }
  | {
      card: RenderResult;
      charCount: number;
      kind: "hero";
      readMinutes: number;
      tier: 4;
    };

export interface VideoSlotBox {
  height: number;
  width: number;
  x: number;
  y: number;
}

export interface RenderedCardSurface {
  failedUrls: string[];
  height: number;
  png: Buffer;
  videoSlots: Map<TweetData, VideoSlotBox>;
  width: number;
}

export interface VideoSource extends EmbeddableVideo {
  path: string;
}

export { findEmbeddableVideos } from "@/services/render/card";

export type { EmbeddableVideo } from "@/services/render/card";

export type { Theme } from "@/services/render/themes";

export type { RenderVideoResult } from "@/services/render/video";

// Takumi never reads system fonts, so every script a tweet can contain needs its own font here.
const SCRIPT_FONTS = [
  "Arabic",
  "Hebrew",
  "Devanagari",
  "Bengali",
  "Tamil",
  "Telugu",
  "Kannada",
  "Malayalam",
  "Gujarati",
  "Gurmukhi",
  "Sinhala",
  "Thai",
  "Lao",
  "Khmer",
  "Myanmar",
  "Georgian",
  "Armenian",
  "Ethiopic",
].map((script) => ({ name: `Noto Sans ${script}`, file: `NotoSans${script}-Regular.ttf` }));

const FONTS: { name: string; weight?: number; file: string }[] = [
  { name: "Inter", weight: 400, file: "Inter-Regular.ttf" },
  { name: "Inter", weight: 700, file: "Inter-Bold.ttf" },
  { name: "Noto Sans", file: "NotoSans-Regular.ttf" },
  { name: "Noto Sans CJK", file: "NotoSansCJKsc-Regular.otf" },
  ...SCRIPT_FONTS,
  { name: "Noto Sans Math", file: "NotoSansMath-Regular.ttf" },
];

const FONT_FAMILIES = [...new Set(FONTS.map((font) => font.name))];

// Takumi draws a grapheme with any font that has its glyph, even after U+FE0F, so Inter's black heart replaced ❤️
// and a Noto Sans CJK glyph replaced ⚽. Fonts keep only the pictographs tweets use as plain symbols; every other
// emoji has no font and falls back to Twemoji.
const TEXT_SYMBOLS = new Set("©®™‼⁉ℹⓂ↔↕↖↗↘↙↩↪⤴⤵➡⬅⬆⬇▪▫◻▶◀⏏♠♣♥♦♀♂〰〽");

const EMOJI_CODE_POINTS = Array.from({ length: 0x2_00_00 }, (_, codePoint) => codePoint).filter((codePoint) => {
  const char = String.fromCodePoint(codePoint);

  return /^\p{Extended_Pictographic}$/u.test(char) && !TEXT_SYMBOLS.has(char);
});

const TEXT_UNICODE_RANGE = [-1, ...EMOJI_CODE_POINTS].flatMap((codePoint, index, all): [number, number][] => {
  const end = (all[index + 1] ?? 0x11_00_00) - 1;

  return codePoint + 1 <= end ? [[codePoint + 1, end]] : [];
});

const IMAGE_FETCH_TIMEOUT_MS = 5000;
const IMAGE_FETCH_ATTEMPTS = 2;

// The napi build ignores `devicePixelRatio` when both width and height are
// given, so the 2x output scale is applied to the tree itself instead.
export const SCALE_FACTOR = 2;

// Scaling unitless values made lineHeight 2.8 and expanded every text block.
const UNITLESS_STYLE_PROPERTIES = new Set(["flexGrow", "flexShrink", "fontWeight", "lineClamp", "lineHeight"]);

function scaleNode(node: Node, factor: number): Node {
  if (node.style) {
    for (const [prop, value] of Object.entries(node.style)) {
      if (typeof value === "number" && !UNITLESS_STYLE_PROPERTIES.has(prop)) {
        Object.assign(node.style, { [prop]: value * factor });
      }
    }
  }

  if (node.type === "container") {
    node.children = (node.children ?? []).map((child) => scaleNode(child, factor));
  }

  return node;
}

let rendererPromise: Promise<Renderer> | null = null;

async function getRenderer(): Promise<Renderer> {
  rendererPromise ??= (async () => {
    const renderer = new Renderer();
    // Fonts live next to the process working directory (see apps/server README).
    const fontPath = path.join(process.cwd(), "assets", "fonts");
    await Promise.all(
      FONTS.map(async (font) => {
        try {
          const data = await Bun.file(path.join(fontPath, font.file)).arrayBuffer();
          await renderer.registerFont({
            name: font.name,
            weight: font.weight,
            data,
            unicodeRange: TEXT_UNICODE_RANGE,
          });
        } catch (error) {
          logger.warn({ error, name: font.name }, "Failed to register font");
        }
      }),
    );

    return renderer;
  })();

  return await rendererPromise;
}

async function prefetchImages(urls: Iterable<string>): Promise<Map<string, Uint8Array>> {
  const entries = await Promise.all([...urls].map(prefetchImage));

  return new Map(entries.filter((entry) => entry !== null));
}

async function prefetchImage(url: string, attempt = 1): Promise<readonly [string, Uint8Array] | null> {
  try {
    // The abort signal also bounds the body, so arrayBuffer() cannot hang on a stalled stream.
    const response = await fetch(url, {
      signal: AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const data = new Uint8Array(await response.arrayBuffer());
    // A successful response can contain an HTML error page, which makes Takumi abort the card.
    await sharp(data).metadata();

    return [url, data] as const;
  } catch (error) {
    // One retry recovers a transient CDN timeout or error page; without it the
    // degraded card is written to the S3 cache and served on every later request.
    if (attempt < IMAGE_FETCH_ATTEMPTS) {
      return await prefetchImage(url, attempt + 1);
    }

    logger.warn({ err: error, url }, "Failed to load image for tweet card");

    return null;
  }
}

function resolveMeasuredSlot(measured: MeasuredNode, slotPath: number[]): VideoSlotBox | null {
  let current: MeasuredNode | undefined = measured;

  for (const childIndex of slotPath) {
    current = current?.children[childIndex];
  }

  if (!current) {
    return null;
  }

  return {
    x: Math.round(current.transform[4]),
    y: Math.round(current.transform[5]),
    width: Math.round(current.width),
    height: Math.round(current.height),
  };
}

async function prefetchTweetMedia(tweet: TweetData) {
  const mediaUrls = collectTweetImageUrls(tweet);
  const mediaBytes = await prefetchImages(mediaUrls);
  const failedUrls = new Set([...mediaUrls].filter((url) => !mediaBytes.has(url)));

  return { failedUrls, mediaBytes };
}

export async function renderCardSurface(params: {
  evenHeight?: boolean;
  prefetchedMedia?: { failedUrls: Set<string>; mediaBytes: Map<string, Uint8Array> };
  theme: Theme;
  tweet: TweetData;
  videoTargets?: ReadonlySet<TweetData>;
  width?: number;
}): Promise<RenderedCardSurface> {
  const renderer = await getRenderer();
  const colors = themes[params.theme];
  const cardWidth = params.width ?? LAYOUT.WIDTH;
  const { failedUrls, mediaBytes } = params.prefetchedMedia ?? (await prefetchTweetMedia(params.tweet));
  const slotNodes = new Map<TweetData, Node>();

  const node = buildTweetCard({
    colors,
    failedUrls,
    tweet: params.tweet,
    video: params.videoTargets
      ? {
          onSlot: (target, slot) => {
            slotNodes.set(target, slot);
          },
          targets: params.videoTargets,
        }
      : undefined,
    width: cardWidth,
  });

  const slotPaths = [...slotNodes].map(([target, slotNode]) => [target, findNodePath(node, slotNode)] as const);

  return await renderNodeSurface({
    evenHeight: params.evenHeight,
    failedUrls,
    mediaBytes,
    node,
    renderer,
    slotPaths,
    width: cardWidth,
  });
}

async function measureNodeHeight(params: {
  mediaBytes: Map<string, Uint8Array>;
  node: Node;
  renderer: Renderer;
  width: number;
}): Promise<{ heightPx: number; logicalHeight: number; measured: MeasuredNode; scaledNode: Node }> {
  stripUnavailableImages(params.node, params.mediaBytes);
  const scaledNode = scaleNode(params.node, SCALE_FACTOR);

  // Without explicit families, measure() falls back to whichever font registered
  // first (parallel, so random); a taller fallback left blank space under the card.
  // Preparing downloads the Twemoji images for emoji no font draws; Takumi caches them across renders and leaves
  // out the ones that fail.
  const layout = {
    fontFamilies: FONT_FAMILIES,
    images: {
      sources: [...params.mediaBytes].map(([src, data]) => ({ data, src })),
      timeout: IMAGE_FETCH_TIMEOUT_MS * IMAGE_FETCH_ATTEMPTS,
    },
    loadFallbacks: defaultFallbacks({ emoji: "twemoji" }),
    width: params.width * SCALE_FACTOR,
  };

  const measured = await params.renderer.measure(await params.renderer.prepare(scaledNode, layout));
  const heightPx = Math.ceil(measured.height);

  return {
    heightPx,
    logicalHeight: Math.ceil(heightPx / SCALE_FACTOR),
    measured,
    scaledNode,
  };
}

async function paintScaledNode(params: {
  background: string;
  evenHeight?: boolean;
  failedUrls: Set<string>;
  heightPx: number;
  mediaBytes: Map<string, Uint8Array>;
  renderer: Renderer;
  scaledNode: Node;
  width: number;
}): Promise<{ png: Buffer; height: number; width: number }> {
  const height = params.evenHeight === true ? params.heightPx + (params.heightPx % 2) : params.heightPx;
  const width = params.width * SCALE_FACTOR;

  const layout = {
    fontFamilies: FONT_FAMILIES,
    height,
    images: {
      sources: [...params.mediaBytes].map(([src, data]) => ({ data, src })),
      timeout: IMAGE_FETCH_TIMEOUT_MS * IMAGE_FETCH_ATTEMPTS,
    },
    loadFallbacks: defaultFallbacks({ emoji: "twemoji" }),
    width,
  };

  const png = await params.renderer.render(await params.renderer.prepare(params.scaledNode, layout), { format: "png" });

  return { height, png, width };
}

async function renderNodeSurface(params: {
  evenHeight?: boolean;
  failedUrls: Set<string>;
  mediaBytes: Map<string, Uint8Array>;
  node: Node;
  renderer: Renderer;
  slotPaths: readonly (readonly [TweetData, number[] | null])[];
  width: number;
}): Promise<RenderedCardSurface> {
  const { heightPx, measured, scaledNode } = await measureNodeHeight({
    mediaBytes: params.mediaBytes,
    node: params.node,
    renderer: params.renderer,
    width: params.width,
  });

  const videoSlots = new Map(
    params.slotPaths.flatMap(([target, slotPath]) => {
      const slot = slotPath === null ? null : resolveMeasuredSlot(measured, slotPath);

      return slot === null ? [] : [[target, slot] as const];
    }),
  );

  const painted = await paintScaledNode({
    background: "#ffffff",
    evenHeight: params.evenHeight,
    failedUrls: params.failedUrls,
    heightPx,
    mediaBytes: params.mediaBytes,
    renderer: params.renderer,
    scaledNode,
    width: params.width,
  });

  return {
    failedUrls: [...params.failedUrls],
    height: painted.height,
    png: painted.png,
    videoSlots,
    width: painted.width,
  };
}

async function encodeJpegResult(params: {
  background: string;
  failedUrls: Set<string>;
  height: number;
  png: Buffer;
  width: number;
}): Promise<RenderResult> {
  const buffer = await sharp(params.png).flatten({ background: params.background }).jpeg({ quality: 100 }).toBuffer();

  return {
    buffer,
    failedUrls: [...params.failedUrls],
    height: params.height,
    width: params.width,
  };
}

function estimateReadingMetrics(tweet: TweetData): { charCount: number; readMinutes: number } {
  const cleaned = cleanTweetText(tweet.text);
  const charCount = cleaned.length;
  const words = cleaned.split(/\s+/u).filter((word) => word !== "").length;
  const readMinutes = Math.max(1, Math.round(Math.max(words / 220, charCount / 1100)));

  return { charCount, readMinutes };
}

async function renderHeroOutput(params: {
  failedUrls: Set<string>;
  mediaBytes: Map<string, Uint8Array>;
  renderer: Renderer;
  theme: Theme;
  tweet: TweetData;
}): Promise<Extract<RenderedTweetOutput, { kind: "hero" }>> {
  const colors = themes[params.theme];
  const { charCount, readMinutes } = estimateReadingMetrics(params.tweet);

  const heroNode = buildHeroPreviewCard({
    charCount,
    colors,
    failedUrls: params.failedUrls,
    readMinutes,
    tweet: params.tweet,
  });

  const measured = await measureNodeHeight({
    mediaBytes: params.mediaBytes,
    node: heroNode,
    renderer: params.renderer,
    width: LAYOUT.WIDTH,
  });

  const painted = await paintScaledNode({
    background: colors.background,
    failedUrls: params.failedUrls,
    heightPx: measured.heightPx,
    mediaBytes: params.mediaBytes,
    renderer: params.renderer,
    scaledNode: measured.scaledNode,
    width: LAYOUT.WIDTH,
  });

  const card = await encodeJpegResult({
    background: colors.background,
    failedUrls: params.failedUrls,
    height: painted.height,
    png: painted.png,
    width: painted.width,
  });

  return {
    card,
    charCount,
    kind: "hero",
    readMinutes,
    tier: 4,
  };
}

const INITIAL_FIRST_PAGE_CHARS = 1050;
const INITIAL_FIRST_PAGE_CHARS_WITH_CHAIN = 700;
const INITIAL_NEXT_PAGE_CHARS = 1150;
const MIN_PAGE_CHARS = 240;
const EXTRAS_SPLIT_THRESHOLD_LOGICAL = 960;

async function buildAndMeasurePaginatedNodes(params: {
  colors: (typeof themes)[Theme];
  extrasOnOwnPage: boolean;
  failedUrls: Set<string>;
  mediaBytes: Map<string, Uint8Array>;
  pages: string[];
  renderer: Renderer;
  tweet: TweetData;
}) {
  const pageNodes = buildPaginatedTweetCards({
    colors: params.colors,
    extrasOnOwnPage: params.extrasOnOwnPage,
    failedUrls: params.failedUrls,
    pages: params.pages,
    tweet: params.tweet,
    width: LAYOUT.WIDTH,
  });

  return await Promise.all(
    pageNodes.map(
      async (node) =>
        await measureNodeHeight({
          mediaBytes: params.mediaBytes,
          node,
          renderer: params.renderer,
          width: LAYOUT.WIDTH,
        }),
    ),
  );
}

function hasTrailingExtras(tweet: TweetData): boolean {
  if (tweet.quote != null || tweet.article != null || tweet.card != null) {
    return true;
  }

  if (tweet.media == null) {
    return false;
  }

  if (tweet.media.mosaic != null) {
    return true;
  }

  const photoCount = tweet.media.photos?.length ?? 0;
  const videoCount = tweet.media.videos?.length ?? 0;

  return photoCount > 0 || videoCount > 0;
}

async function paintAndEncodeMeasured(params: {
  background: string;
  failedUrls: Set<string>;
  measured: Awaited<ReturnType<typeof measureNodeHeight>>;
  mediaBytes: Map<string, Uint8Array>;
  renderer: Renderer;
  width: number;
}): Promise<RenderResult> {
  const painted = await paintScaledNode({
    background: params.background,
    failedUrls: params.failedUrls,
    heightPx: params.measured.heightPx,
    mediaBytes: params.mediaBytes,
    renderer: params.renderer,
    scaledNode: params.measured.scaledNode,
    width: params.width,
  });

  return await encodeJpegResult({
    background: params.background,
    failedUrls: params.failedUrls,
    height: painted.height,
    png: painted.png,
    width: painted.width,
  });
}

async function tryRenderPaginated(params: {
  colors: (typeof themes)[Theme];
  failedUrls: Set<string>;
  mediaBytes: Map<string, Uint8Array>;
  renderer: Renderer;
  theme: Theme;
  tweet: TweetData;
}): Promise<RenderedTweetOutput | null> {
  let firstBudget =
    (params.tweet.replyChain?.length ?? 0) > 0 ? INITIAL_FIRST_PAGE_CHARS_WITH_CHAIN : INITIAL_FIRST_PAGE_CHARS;

  let nextBudget = INITIAL_NEXT_PAGE_CHARS;
  let textPages = splitTextIntoPages(params.tweet.text, { firstPageChars: firstBudget, nextPageChars: nextBudget });
  let extrasOnOwnPage = false;

  if (textPages.length > LAYOUT.MAX_PAGINATED_PAGES) {
    return await renderHeroOutput(params);
  }

  let measuredPages = await buildAndMeasurePaginatedNodes({ ...params, extrasOnOwnPage, pages: textPages });

  // If the last page overflows because of media/quote, move extras onto their own trailing page.
  const lastPageHeight = measuredPages.at(-1)?.logicalHeight ?? 0;

  if (
    hasTrailingExtras(params.tweet) &&
    lastPageHeight > EXTRAS_SPLIT_THRESHOLD_LOGICAL &&
    textPages.at(-1)?.trim() !== ""
  ) {
    extrasOnOwnPage = true;

    if (textPages.length + 1 > LAYOUT.MAX_PAGINATED_PAGES) {
      return await renderHeroOutput(params);
    }

    measuredPages = await buildAndMeasurePaginatedNodes({ ...params, extrasOnOwnPage, pages: textPages });
  }

  // Re-split once if dense line breaks pushed any text page above Telegram's 2560 px ceiling.
  const maxTextPageHeight = Math.max(...measuredPages.slice(0, textPages.length).map((page) => page.logicalHeight), 0);

  if (maxTextPageHeight > LAYOUT.TIER1_MAX_HEIGHT) {
    const scale = LAYOUT.PAGE_TARGET_HEIGHT / maxTextPageHeight;
    firstBudget = Math.max(MIN_PAGE_CHARS, Math.floor(firstBudget * scale));
    nextBudget = Math.max(MIN_PAGE_CHARS, Math.floor(nextBudget * scale));
    textPages = splitTextIntoPages(params.tweet.text, { firstPageChars: firstBudget, nextPageChars: nextBudget });

    if (textPages.length + (extrasOnOwnPage ? 1 : 0) > LAYOUT.MAX_PAGINATED_PAGES) {
      return await renderHeroOutput(params);
    }

    measuredPages = await buildAndMeasurePaginatedNodes({ ...params, extrasOnOwnPage, pages: textPages });
  }

  if (measuredPages.length < 2 || measuredPages.length > LAYOUT.MAX_PAGINATED_PAGES) {
    return null;
  }

  const pages = await Promise.all(
    measuredPages.map(
      async (measured) =>
        await paintAndEncodeMeasured({
          background: params.colors.background,
          failedUrls: params.failedUrls,
          measured,
          mediaBytes: params.mediaBytes,
          renderer: params.renderer,
          width: LAYOUT.WIDTH,
        }),
    ),
  );

  logger.debug({ pageCount: pages.length, tier: 3 }, "Rendered paginated tweet cards");

  return { kind: "paginated", pages, tier: 3 };
}

/**
 * Routes a tweet through the 4-tier height pipeline based on measured Takumi height:
 * - Tier 1 (<= 1280 logical / 2560 px): standard 550 px card
 * - Tier 2 (1280..2100 logical, <= 1600 at 680 px): adaptive 680 px wide card
 * - Tier 3 (2..6 paginated 4:5 cards): crisp 550 px pages
 * - Tier 4 (> 6 pages): 1:1 hero preview card paired with a native reader
 */
export async function renderTweetCards(tweet: TweetData, theme: Theme): Promise<RenderedTweetOutput> {
  const renderer = await getRenderer();
  const colors = themes[theme];
  const { failedUrls, mediaBytes } = await prefetchTweetMedia(tweet);

  const tier1Node = buildTweetCard({ colors, failedUrls, tweet, width: LAYOUT.WIDTH });

  const tier1Measured = await measureNodeHeight({
    mediaBytes,
    node: tier1Node,
    renderer,
    width: LAYOUT.WIDTH,
  });

  if (tier1Measured.logicalHeight <= LAYOUT.TIER1_MAX_HEIGHT) {
    const card = await paintAndEncodeMeasured({
      background: colors.background,
      failedUrls,
      measured: tier1Measured,
      mediaBytes,
      renderer,
      width: LAYOUT.WIDTH,
    });

    logger.debug({ height: card.height, size: card.buffer.length, tier: 1, width: card.width }, "Rendered tweet card");

    return { card, kind: "single", tier: 1 };
  }

  // Tier 2: try a wider 680 px single card for medium-long tweets before splitting into pages.
  if (tier1Measured.logicalHeight <= LAYOUT.TIER2_TRIGGER_MAX_HEIGHT) {
    const tier2Node = buildTweetCard({ colors, failedUrls, tweet, width: LAYOUT.WIDE_WIDTH });

    const tier2Measured = await measureNodeHeight({
      mediaBytes,
      node: tier2Node,
      renderer,
      width: LAYOUT.WIDE_WIDTH,
    });

    if (tier2Measured.logicalHeight <= LAYOUT.TIER2_MAX_HEIGHT) {
      const card = await paintAndEncodeMeasured({
        background: colors.background,
        failedUrls,
        measured: tier2Measured,
        mediaBytes,
        renderer,
        width: LAYOUT.WIDE_WIDTH,
      });

      logger.debug(
        { height: card.height, size: card.buffer.length, tier: 2, width: card.width },
        "Rendered wide tweet card",
      );

      return { card, kind: "single", tier: 2 };
    }
  }

  // Tier 3 (2..6 pages) or Tier 4 (> 6 pages hero).
  const paginatedOrHero = await tryRenderPaginated({ colors, failedUrls, mediaBytes, renderer, theme, tweet });

  if (paginatedOrHero !== null) {
    return paginatedOrHero;
  }

  // Fallback for non-text height spikes (e.g. tall media): try Tier 2 wide if within Telegram's hard 10k limit, else Hero.
  const wideFallbackNode = buildTweetCard({ colors, failedUrls, tweet, width: LAYOUT.WIDE_WIDTH });

  const wideFallbackMeasured = await measureNodeHeight({
    mediaBytes,
    node: wideFallbackNode,
    renderer,
    width: LAYOUT.WIDE_WIDTH,
  });

  if (LAYOUT.WIDE_WIDTH * SCALE_FACTOR + wideFallbackMeasured.heightPx <= 9600) {
    const card = await paintAndEncodeMeasured({
      background: colors.background,
      failedUrls,
      measured: wideFallbackMeasured,
      mediaBytes,
      renderer,
      width: LAYOUT.WIDE_WIDTH,
    });

    return { card, kind: "single", tier: 2 };
  }

  return await renderHeroOutput({ failedUrls, mediaBytes, renderer, theme, tweet });
}

export async function renderTweetImage(tweet: TweetData, theme: Theme): Promise<RenderResult> {
  const output = await renderTweetCards(tweet, theme);

  if (output.kind === "paginated") {
    return output.pages[0]!;
  }

  return output.card;
}

export async function renderTweetVideoThemes(
  tweet: TweetData,
  sources: readonly VideoSource[],
  requestedThemes: readonly Theme[] = ["light", "dark"],
): Promise<Map<Theme, RenderVideoResult>> {
  if (sources.length === 0) {
    throw new Error("Tweet has no embeddable video");
  }

  const mediaUrls = collectTweetImageUrls(tweet);
  const mediaBytes = await prefetchImages(mediaUrls);
  const failedUrls = new Set([...mediaUrls].filter((url) => !mediaBytes.has(url)));
  const videoTargets = new Set(sources.map((source) => source.target));
  const thumbnailUrls = new Set(sources.map((source) => source.video.thumbnailUrl));

  const surfaces = await Promise.all(
    requestedThemes.map(async (theme) => ({
      surface: await renderCardSurface({
        evenHeight: true,
        prefetchedMedia: { failedUrls, mediaBytes },
        theme,
        tweet,
        videoTargets,
      }),
      theme,
    })),
  );

  const first = surfaces[0]?.surface;
  // Sources come in priority order, so the first real video (never a silent GIF) owns the soundtrack.
  const audioIndex = sources.findIndex((source) => source.video.type === "video");

  const videos = sources.flatMap((source, index) => {
    const slot = first?.videoSlots.get(source.target);

    return slot ? [{ audio: index === audioIndex, path: source.path, slot }] : [];
  });

  if (!first || videos.length !== sources.length) {
    throw new Error("Could not locate video slot in tweet card layout");
  }

  return await compositeTweetVideos({
    borderRadius: LAYOUT.MEDIA_BORDER_RADIUS * SCALE_FACTOR,
    height: first.height,
    variants: surfaces.map((entry) => ({
      background: themes[entry.theme].background,
      // Live videos replace their own thumbnails, so a failed thumbnail fetch does not degrade the rendered video card.
      failedUrls: entry.surface.failedUrls.filter((url) => !thumbnailUrls.has(url)),
      key: entry.theme,
      png: entry.surface.png,
      thumbnailFailed: entry.surface.failedUrls.some((url) => thumbnailUrls.has(url)),
    })),
    videos,
    width: first.width,
  });
}
