import { logger } from "@/logger";
import path from "node:path";
import sharp from "sharp";
import type { Node } from "takumi-js";
import { Renderer, defaultFallbacks } from "takumi-js/node";
import type { MeasuredNode } from "takumi-js/node";
import { buildTweetCard, collectTweetImageUrls, findNodePath, stripUnavailableImages } from "@/services/render/card";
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
}): Promise<RenderedCardSurface> {
  const renderer = await getRenderer();
  const colors = themes[params.theme];
  const { failedUrls, mediaBytes } = params.prefetchedMedia ?? (await prefetchTweetMedia(params.tweet));
  const slotNodes = new Map<TweetData, Node>();

  let node: Node = buildTweetCard({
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
  });

  const slotPaths = [...slotNodes].map(([target, slotNode]) => [target, findNodePath(node, slotNode)] as const);

  stripUnavailableImages(node, mediaBytes);
  node = scaleNode(node, SCALE_FACTOR);

  // Without explicit families, measure() falls back to whichever font registered
  // first (parallel, so random); a taller fallback left blank space under the card.
  // Preparing downloads the Twemoji images for emoji no font draws; Takumi caches them across renders and leaves
  // out the ones that fail. The render prepares again with its height, so measuring and painting share one layout.
  const layout = {
    fontFamilies: FONT_FAMILIES,
    images: {
      sources: [...mediaBytes].map(([src, data]) => ({ data, src })),
      timeout: IMAGE_FETCH_TIMEOUT_MS * IMAGE_FETCH_ATTEMPTS,
    },
    loadFallbacks: defaultFallbacks({ emoji: "twemoji" }),
    width: LAYOUT.WIDTH * SCALE_FACTOR,
  };

  const measured = await renderer.measure(await renderer.prepare(node, layout));
  const rawHeight = Math.ceil(measured.height);
  const height = params.evenHeight === true ? rawHeight + (rawHeight % 2) : rawHeight;

  const videoSlots = new Map(
    slotPaths.flatMap(([target, slotPath]) => {
      const slot = slotPath === null ? null : resolveMeasuredSlot(measured, slotPath);

      return slot === null ? [] : [[target, slot] as const];
    }),
  );

  const png = await renderer.render(await renderer.prepare(node, { ...layout, height }), { format: "png" });

  return {
    failedUrls: [...failedUrls],
    height,
    png,
    videoSlots,
    width: layout.width,
  };
}

export async function renderTweetImage(tweet: TweetData, theme: Theme): Promise<RenderResult> {
  const colors = themes[theme];
  const surface = await renderCardSurface({ theme, tweet });
  const buffer = await sharp(surface.png).flatten({ background: colors.background }).jpeg({ quality: 100 }).toBuffer();

  logger.debug(
    {
      height: surface.height,
      size: buffer.length,
      width: surface.width,
    },
    "Rendered tweet image",
  );

  return {
    buffer,
    failedUrls: surface.failedUrls,
    height: surface.height,
    width: surface.width,
  };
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
