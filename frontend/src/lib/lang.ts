import { storageGet, storageSet } from "./storage.ts";

export type Lang = "zh" | "en";

export const LANG_STORAGE_KEY = "vr-lang";

const listeners = new Set<() => void>();

export function normalizeLang(value: string | null | undefined): Lang | null {
  if (!value) return null;
  const lower = value.trim().toLowerCase();
  if (lower === "en" || lower.startsWith("en-")) return "en";
  if (lower === "zh" || lower.startsWith("zh-")) return "zh";
  return null;
}

export function detectInitialLang(): Lang {
  if (typeof window === "undefined") return "zh";

  try {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = normalizeLang(params.get("lang"));
    if (fromQuery) {
      storageSet(LANG_STORAGE_KEY, fromQuery);
      return fromQuery;
    }
  } catch {
    /* ignore invalid location */
  }

  const saved = normalizeLang(storageGet(LANG_STORAGE_KEY));
  if (saved) return saved;

  if (typeof navigator !== "undefined") {
    const candidates = Array.isArray(navigator.languages) && navigator.languages.length > 0
      ? navigator.languages
      : [navigator.language];
    for (const item of candidates) {
      if (!item) continue;
      const lower = item.trim().toLowerCase();
      if (lower.startsWith("zh")) return "zh";
      return "en";
    }
  }

  return "zh";
}

let currentLang: Lang = detectInitialLang();

export function applyDocumentLang(lang: Lang): void {
  if (typeof document === "undefined") return;
  document.documentElement.lang = lang === "en" ? "en" : "zh-CN";
  document.title = lang === "en"
    ? "FT-Research · Personal AI Investment Research Workspace"
    : "FT-Research · 个人 AI 投研工作台";
  const meta = document.querySelector('meta[name="description"]');
  if (meta) {
    meta.setAttribute(
      "content",
      lang === "en"
        ? "FT-Research is a personal AI & market research workspace offering AI trending intelligence, daily market reviews, stock research, and traceable AI conversations."
        : "FT-Research 是一个聚合 AI、金融资讯与数据的个人投研平台，提供 AI 热点、每日复盘、个股研究与可追溯对话。",
    );
  }
}

export function getCurrentLang(): Lang {
  return currentLang;
}

export function setCurrentLang(next: Lang): void {
  if (currentLang === next) {
    storageSet(LANG_STORAGE_KEY, next);
    applyDocumentLang(next);
    return;
  }
  currentLang = next;
  storageSet(LANG_STORAGE_KEY, next);
  applyDocumentLang(next);
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore subscriber errors */
    }
  }
}

export function subscribeLang(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function tr(zh: string, en: string, lang: Lang = currentLang): string {
  return lang === "en" ? en : zh;
}

export function langHeaders(lang: Lang = currentLang): Record<string, string> {
  return {
    "X-FT-Lang": lang,
    "Accept-Language": lang === "en" ? "en-US,en;q=0.9" : "zh-CN,zh;q=0.9",
  };
}
