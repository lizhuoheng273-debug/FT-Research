import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import {
  applyDocumentLang,
  getCurrentLang,
  setCurrentLang,
  subscribeLang,
  type Lang,
} from "@/lib/lang";

export type { Lang };

interface I18nContextValue {
  lang: Lang;
  isEn: boolean;
  setLang: (next: Lang) => void;
  toggleLang: () => void;
  t: (zh: string, en: string) => string;
}

const I18nContext = createContext<I18nContextValue | null>(null);

export function LanguageProvider({ children }: { children: ReactNode }) {
  const lang = useSyncExternalStore(subscribeLang, getCurrentLang, () => "zh" as Lang);

  useEffect(() => {
    applyDocumentLang(lang);
  }, [lang]);

  const setLang = useCallback((next: Lang) => {
    setCurrentLang(next);
  }, []);

  const toggleLang = useCallback(() => {
    setCurrentLang(getCurrentLang() === "en" ? "zh" : "en");
  }, []);

  const t = useCallback((zh: string, en: string) => (lang === "en" ? en : zh), [lang]);

  const value = useMemo<I18nContextValue>(
    () => ({ lang, isEn: lang === "en", setLang, toggleLang, t }),
    [lang, setLang, toggleLang, t],
  );

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

export function useI18n(): I18nContextValue {
  let ctx: I18nContextValue | null = null;
  try {
    ctx = useContext(I18nContext);
  } catch {
    ctx = null;
  }
  if (ctx) return ctx;
  const lang = getCurrentLang();
  return {
    lang,
    isEn: lang === "en",
    setLang: setCurrentLang,
    toggleLang: () => setCurrentLang(getCurrentLang() === "en" ? "zh" : "en"),
    t: (zh: string, en: string) => (lang === "en" ? en : zh),
  };
}
