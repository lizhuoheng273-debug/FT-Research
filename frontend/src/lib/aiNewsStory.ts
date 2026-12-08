import { apiUrl, authHeaders } from "@/lib/api";
import { getCurrentLang, langHeaders, tr, type Lang } from "./lang.ts";
import { markTranslationPending } from "./pageCache.ts";

export interface StoryLinks {
  aihot?: string;
  original?: string;
  story?: string;
}

export interface HotFeedItem {
  id?: string;
  title?: string;
  summary?: string;
  reason?: string;
  category?: string;
  score?: number;
  source?: string | { name?: string };
  publishedAt?: string;
  links?: StoryLinks;
  originalUrl?: string;
}

export interface HotFeedTopic extends HotFeedItem {
  id: string;
}

export interface AiNewsStoryReport {
  title?: string;
  summary?: string;
  source?: string | { name?: string };
  publishedAt?: string;
  links?: { original?: string };
}

export interface AiNewsStorySnapshot {
  title?: string;
  summary?: string;
  latest?: string;
  originalUrl?: string;
}

export interface Story {
  title?: string;
  digest?: string;
  latest?: string;
  links?: { original?: string };
  reports?: AiNewsStoryReport[];
  [key: string]: unknown;
}

type StoryFetcher = (storyId: string, signal?: AbortSignal, lang?: Lang) => Promise<unknown>;

export interface LoadAiNewsStoryOptions {
  signal?: AbortSignal;
  fetcher?: StoryFetcher;
  retries?: number;
  retryDelayMs?: number;
  lang?: Lang;
}

export interface PrefetchAiNewsStoryOptions extends LoadAiNewsStoryOptions {
  now?: () => number;
  prefetchTtlMs?: number;
}

export interface TakePrefetchedAiNewsStoryOptions {
  now?: () => number;
}

const PREFETCH_CACHE_LIMIT = 10;
const PREFETCH_TTL_MS = 30_000;
export const AI_NEWS_STORY_CONTEXT_LIMIT = 18_000;
export const AI_NEWS_CONTEXT_PAYLOAD_LIMIT = 20_000;
const TITLE_LIMIT = 500;
const DIGEST_LIMIT = 5_000;
const LATEST_LIMIT = 3_000;
const REPORT_LIMIT = 1_000;
const REPORTS_LIMIT = 7_000;
const LINK_LIMIT = 500;
const LINKS_LIMIT = 2_000;
const TITLE_PAYLOAD_LIMIT = 1_000;
const DIGEST_PAYLOAD_LIMIT = 7_000;
const LATEST_PAYLOAD_LIMIT = 4_000;
const REPORT_PAYLOAD_LIMIT = 1_200;
const REPORTS_PAYLOAD_LIMIT = 4_500;
const LINKS_PAYLOAD_LIMIT = 1_800;

interface PrefetchedStoryEntry {
  promise: Promise<Story>;
  expiresAt: number;
}

const prefetchedStories = new Map<string, PrefetchedStoryEntry>();

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object";

const truncate = (value: unknown, limit: number, fallback = "暂无") => {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return fallback;
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - 1))}…`;
};

const escapedTextLength = (text: string) => Array.from(JSON.stringify(text)).length - 2;

const truncateEscaped = (value: unknown, rawLimit: number, escapedLimit: number, fallback = "暂无") => {
  const text = truncate(value, rawLimit, fallback);
  if (escapedTextLength(text) <= escapedLimit) return text;
  const characters = Array.from(text);
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = `${characters.slice(0, middle).join("").trimEnd()}…`;
    if (escapedTextLength(candidate) <= escapedLimit) low = middle;
    else high = middle - 1;
  }
  return `${characters.slice(0, low).join("").trimEnd()}…`;
};

const boundedSection = (label: string, values: string[], limit: number) => {
  const prefix = `${label}：`;
  if (!values.length) return `${prefix}暂无`;
  let section = prefix;
  for (const value of values) {
    const separator = section === prefix ? "" : "\n";
    if (section.length + separator.length + value.length > limit) break;
    section += separator + value;
  }
  return section === prefix ? `${prefix}${truncate(values[0], Math.max(1, limit - prefix.length))}` : section;
};

const contextPayloadLength = (text: string, analysisScope = "general") => {
  // The backend uses len(json.dumps(context, ensure_ascii=False)). JSON.stringify
  // has the same escaping for string content but omits Python's three separator spaces.
  // Array.from counts Unicode code points, matching Python len and avoiding CJK inflation.
  return Array.from(JSON.stringify({ text, analysisScope })).length + 3;
};

const fitContextPayload = (text: string, analysisScope = "general") => {
  if (contextPayloadLength(text, analysisScope) <= AI_NEWS_CONTEXT_PAYLOAD_LIMIT) return text;
  const characters = Array.from(text);
  let low = 0;
  let high = characters.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = `${characters.slice(0, middle).join("").trimEnd()}…`;
    if (contextPayloadLength(candidate, analysisScope) <= AI_NEWS_CONTEXT_PAYLOAD_LIMIT) low = middle;
    else high = middle - 1;
  }
  return `${characters.slice(0, low).join("").trimEnd()}…`;
};

export function buildAiNewsStoryContext(story: Story = {}, snapshot?: AiNewsStorySnapshot): { title: string; text: string } {
  const reports = Array.isArray(story.reports) ? story.reports : [];
  const title = truncateEscaped(story.title || snapshot?.title, TITLE_LIMIT, TITLE_PAYLOAD_LIMIT, "未命名热点");
  const digest = truncateEscaped(story.digest || snapshot?.summary, DIGEST_LIMIT, DIGEST_PAYLOAD_LIMIT);
  const latest = truncateEscaped(story.latest || snapshot?.latest, LATEST_LIMIT, LATEST_PAYLOAD_LIMIT);
  const reportRows = reports.map((report, index) => {
    const reportSource = typeof report.source === "string" ? report.source : report.source?.name;
    const row = [
      `${index + 1}. ${truncate(report.title, 300, "未命名报道")}`,
      truncate(report.summary, 500, ""),
      truncate(reportSource, 100, ""),
      truncate(report.publishedAt, 80, ""),
    ].filter(Boolean).join("｜");
    return truncateEscaped(row, REPORT_LIMIT, REPORT_PAYLOAD_LIMIT, "");
  }).filter(Boolean);
  const originalLinks = [...new Set([
    story.links?.original,
    ...reports.map((report) => report.links?.original),
    snapshot?.originalUrl,
  ].filter((link): link is string => Boolean(link)))].map((link) => truncate(link, LINK_LIMIT, "")).filter(Boolean);
  const reportSection = truncateEscaped(boundedSection("来源报道", reportRows, REPORTS_LIMIT), REPORTS_LIMIT, REPORTS_PAYLOAD_LIMIT, "");
  const linkSection = truncateEscaped(boundedSection("原文链接", originalLinks, LINKS_LIMIT), LINKS_LIMIT, LINKS_PAYLOAD_LIMIT, "");
  const text = [
    "来源：AI 热点资讯",
    `标题：${title}`,
    `AI 摘要：${digest}`,
    `最新进展：${latest}`,
    reportSection,
    linkSection,
  ].join("\n");
  return { title, text: fitContextPayload(truncate(text, AI_NEWS_STORY_CONTEXT_LIMIT, "")) };
}

const publicIdFromLink = (link?: string) => {
  if (!link) return "";
  try {
    const pathname = new URL(link, "http://localhost").pathname.replace(/\/+$/, "");
    const segment = pathname.split("/").filter(Boolean).pop();
    return segment ? decodeURIComponent(segment) : "";
  } catch {
    const segment = link.split(/[?#]/, 1)[0].split("/").filter(Boolean).pop();
    return segment || "";
  }
};

const normalizeTitle = (title?: string) => String(title || "")
  .normalize("NFKC")
  .toLocaleLowerCase()
  .replace(/[\p{P}\p{S}\s]+/gu, "");

const abortError = () => new DOMException("The operation was aborted", "AbortError");

const isAbortError = (error: unknown) => isRecord(error) && error.name === "AbortError";

const throwIfAborted = (signal?: AbortSignal) => {
  if (signal?.aborted) throw abortError();
};

const waitForRetry = (delayMs: number, signal?: AbortSignal) => new Promise<void>((resolve, reject) => {
  throwIfAborted(signal);
  const timer = setTimeout(() => {
    signal?.removeEventListener("abort", onAbort);
    resolve();
  }, delayMs);
  const onAbort = () => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
    reject(abortError());
  };
  signal?.addEventListener("abort", onAbort, { once: true });
});

const withAbort = <T>(promise: Promise<T>, signal?: AbortSignal) => {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(abortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then((value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    }, (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
  });
};

const defaultFetcher: StoryFetcher = async (storyId, signal, pinnedLang) => {
  const lang = pinnedLang ?? getCurrentLang();
  const response = await fetch(apiUrl(`/ai/news/stories/${encodeURIComponent(storyId)}`), {
    signal,
    headers: { ...authHeaders(), ...(typeof langHeaders === "function" ? langHeaders(lang) : { "X-FT-Lang": lang }) },
    credentials: "include",
  });
  if (!response.ok) {
    let message = `HTTP ${response.status}`;
    try {
      const body = await response.json() as { detail?: string };
      message = body.detail || message;
    } catch {
      // Keep the HTTP status when the error response is not JSON.
    }
    throw new Error(message);
  }
  markTranslationPending(`/ai/news/stories/${encodeURIComponent(storyId)}`, response.headers?.get?.("X-FT-Translation-Pending") === "1");
  return response.json();
};

const storyFromPayload = async (payload: unknown): Promise<Story> => {
  let body = payload;
  if (isRecord(body) && typeof body.json === "function") {
    if (body.ok === false) throw new Error(`HTTP ${String(body.status || "error")}`);
    body = await (body.json as () => Promise<unknown>)();
  }
  if (isRecord(body) && isRecord(body.story)) return body.story as Story;
  if (isRecord(body)) return body as Story;
  throw new Error(tr("AI HOT 详情返回格式无效", "Invalid AI HOT story payload"));
};

export function storyPublicId(topic: HotFeedTopic, item?: HotFeedItem): string {
  return publicIdFromLink(topic.links?.story) || publicIdFromLink(item?.links?.story) || topic.id;
}

export function findStoryFallback(topic: HotFeedTopic, items: HotFeedItem[]): HotFeedItem | undefined {
  const topicStoryId = publicIdFromLink(topic.links?.story);
  if (topicStoryId) {
    const storyMatch = items.find((candidate) => publicIdFromLink(candidate.links?.story) === topicStoryId);
    if (storyMatch) return storyMatch;
  }

  const topicOriginal = topic.links?.original;
  if (topicOriginal) {
    const originalMatch = items.find((candidate) => (candidate.links?.original || candidate.originalUrl) === topicOriginal);
    if (originalMatch) return originalMatch;
  }

  const idMatch = items.find((candidate) => candidate.id === topic.id);
  if (idMatch) return idMatch;

  const normalizedTopicTitle = normalizeTitle(topic.title);
  if (!normalizedTopicTitle) return undefined;
  return items.find((candidate) => normalizeTitle(candidate.title) === normalizedTopicTitle);
}

export async function loadAiNewsStory(storyId: string, options: LoadAiNewsStoryOptions = {}): Promise<Story> {
  const signal = options.signal;
  const fetcher = options.fetcher || defaultFetcher;
  const pinnedLang = options.lang ?? getCurrentLang();
  const retries = Math.max(0, Math.floor(options.retries ?? 2));
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 150);
  let lastError: unknown;

  for (let attempt = 0; attempt <= retries; attempt += 1) {
    throwIfAborted(signal);
    try {
      const payload = await withAbort(Promise.resolve().then(() => fetcher(storyId, signal, pinnedLang)), signal);
      return await storyFromPayload(payload);
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) throw signal?.aborted && !isAbortError(error) ? abortError() : error;
      lastError = error;
      if (attempt >= retries) throw error;
      await waitForRetry(retryDelayMs * (attempt + 1), signal);
    }
  }
  throw lastError || new Error(tr("AI HOT 详情加载失败", "Failed to load AI HOT story"));
}

const prefetchKey = (storyId: string, lang: Lang = getCurrentLang()) => `${lang}:${storyId}`;

export function prefetchAiNewsStory(storyId: string, options: PrefetchAiNewsStoryOptions = {}): Promise<Story> {
  const now = options.now || Date.now;
  const pinnedLang = options.lang ?? getCurrentLang();
  const cacheKey = prefetchKey(storyId, pinnedLang);
  const existing = prefetchedStories.get(cacheKey);
  if (existing && existing.expiresAt > now()) return existing.promise;
  if (existing) prefetchedStories.delete(cacheKey);

  const ttlMs = Math.max(0, options.prefetchTtlMs ?? PREFETCH_TTL_MS);
  const entry: PrefetchedStoryEntry = { promise: Promise.resolve({}), expiresAt: Number.POSITIVE_INFINITY };
  const promise = loadAiNewsStory(storyId, { ...options, lang: pinnedLang }).then((story) => {
    if (prefetchedStories.get(cacheKey) === entry) entry.expiresAt = now() + ttlMs;
    return story;
  });
  entry.promise = promise;
  prefetchedStories.set(cacheKey, entry);
  while (prefetchedStories.size > PREFETCH_CACHE_LIMIT) {
    const oldest = prefetchedStories.keys().next().value as string | undefined;
    if (!oldest) break;
    prefetchedStories.delete(oldest);
  }
  void promise.catch(() => {
    if (prefetchedStories.get(cacheKey) === entry) prefetchedStories.delete(cacheKey);
  });
  return promise;
}

export function takePrefetchedAiNewsStory(storyId: string, options: TakePrefetchedAiNewsStoryOptions = {}): Promise<Story> | undefined {
  const cacheKey = prefetchKey(storyId);
  const entry = prefetchedStories.get(cacheKey);
  if (!entry) return undefined;
  if (entry.expiresAt <= (options.now || Date.now)()) {
    prefetchedStories.delete(cacheKey);
    return undefined;
  }
  return entry.promise;
}
