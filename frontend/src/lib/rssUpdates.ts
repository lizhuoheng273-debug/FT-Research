import type { RssSource } from "./rssSubscriptions.ts";

export const RSS_SEEN_STORAGE_KEY = "ft-research:ai-rss-seen:v1";
const INITIAL_FRESH_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface RssSeenEntry {
  latestItemKey: string;
  seenAt: number;
}

export type RssSeenState = Record<string, RssSeenEntry>;

export function latestItemKeyOf(source: RssSource): string | null {
  const first = source.items?.[0];
  if (!first) return null;
  const key = (first.id || first.originalUrl || first.title || "").trim();
  return key || null;
}

function latestTimestampMs(source: RssSource): number | null {
  const raw = source.items?.[0]?.publishedAt || source.latestPublishedAt || null;
  if (!raw) return null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function readRssSeenState(): RssSeenState {
  try {
    const raw = typeof window !== "undefined" ? window.localStorage?.getItem(RSS_SEEN_STORAGE_KEY) : null;
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const clean: RssSeenState = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (value && typeof value === "object" && !Array.isArray(value)) {
        const entry = value as Record<string, unknown>;
        if (typeof entry.latestItemKey === "string" && entry.latestItemKey.trim()) {
          clean[id] = {
            latestItemKey: entry.latestItemKey.trim(),
            seenAt: typeof entry.seenAt === "number" && Number.isFinite(entry.seenAt) ? entry.seenAt : 0,
          };
        }
      }
    }
    return clean;
  } catch {
    return {};
  }
}

export function writeRssSeenState(state: RssSeenState): void {
  try {
    if (typeof window !== "undefined") {
      window.localStorage?.setItem(RSS_SEEN_STORAGE_KEY, JSON.stringify(state));
    }
  } catch {
    /* ignore storage failures */
  }
}

/**
 * Determine whether a source currently has unread updates:
 * - No items -> never flagged as updated.
 * - Previously seen -> updated iff its latest item key changed.
 * - First visit (never seen on this browser) -> updated iff its latest item was published within 24h.
 */
export function sourceHasUpdate(source: RssSource, seen: RssSeenState, nowMs = Date.now()): boolean {
  const key = latestItemKeyOf(source);
  if (!key) return false;
  const record = seen[source.id];
  if (record) {
    return record.latestItemKey !== key;
  }
  const publishedMs = latestTimestampMs(source);
  if (publishedMs === null) return false;
  return nowMs - publishedMs <= INITIAL_FRESH_WINDOW_MS;
}

export function markSourceSeen(seen: RssSeenState, source: RssSource, nowMs = Date.now()): RssSeenState {
  const key = latestItemKeyOf(source);
  if (!key) return seen;
  if (seen[source.id]?.latestItemKey === key) return seen;
  return {
    ...seen,
    [source.id]: { latestItemKey: key, seenAt: nowMs },
  };
}

export function markAllSourcesSeen(seen: RssSeenState, sources: RssSource[], nowMs = Date.now()): RssSeenState {
  let next = seen;
  for (const source of sources) {
    next = markSourceSeen(next, source, nowMs);
  }
  return next;
}

export function sourceInitials(name: string): string {
  const trimmed = (name || "").trim();
  if (!trimmed) return "?";
  // For ASCII names like "Solidot" or "AI Era", show up to 2 uppercase letters; for Chinese, first 1-2 chars
  if (/^[A-Za-z0-9]/.test(trimmed)) {
    const words = trimmed.split(/\s+/).filter(Boolean);
    if (words.length >= 2) return `${words[0][0]}${words[1][0]}`.toUpperCase();
    return trimmed.slice(0, 2).toUpperCase();
  }
  return trimmed.slice(0, 2);
}
