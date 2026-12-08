import { getCurrentLang, type Lang } from "./lang.ts";

interface CacheEntry<T> {
  data: T;
  storedAt: number;
}

const pageStore = new Map<string, CacheEntry<unknown>>();
const pendingKeys = new Map<string, number>();

function scopedKey(key: string, lang?: Lang): string {
  return `${lang ?? getCurrentLang()}:${key}`;
}

export function getPageCache<T>(key: string, maxAgeMs = 120_000, lang?: Lang): { data: T; fresh: boolean } | null {
  const entry = pageStore.get(scopedKey(key, lang));
  if (!entry) return null;
  const age = Date.now() - entry.storedAt;
  if (age > Math.max(maxAgeMs * 5, 600_000)) {
    pageStore.delete(scopedKey(key, lang));
    return null;
  }
  return { data: entry.data as T, fresh: age <= maxAgeMs };
}

export function setPageCache<T>(key: string, data: T, lang?: Lang): void {
  const k = scopedKey(key, lang);
  pageStore.delete(k);
  pageStore.set(k, { data, storedAt: Date.now() });
  if (pageStore.size > 48) {
    const oldest = pageStore.keys().next().value;
    if (oldest !== undefined) pageStore.delete(oldest);
  }
}

export function clearPageCache(prefix?: string): void {
  if (!prefix) {
    pageStore.clear();
    return;
  }
  for (const key of pageStore.keys()) {
    if (key.includes(prefix)) pageStore.delete(key);
  }
}

export function markTranslationPending(pathKey: string, pending: boolean): void {
  if (pending) pendingKeys.set(pathKey, Date.now());
  else pendingKeys.delete(pathKey);
}

export function isTranslationPending(pathKey: string, maxAgeMs = 30_000): boolean {
  const ts = pendingKeys.get(pathKey);
  if (ts === undefined) return false;
  if (Date.now() - ts > maxAgeMs) {
    pendingKeys.delete(pathKey);
    return false;
  }
  return true;
}
