import type { Lang } from "./lang.ts";

const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/**
 * Format an ISO-8601 / RFC timestamp into a concise local-timezone human-readable label.
 * - Today:      "今天 13:56" / "Today 13:56"
 * - Yesterday:  "昨天 19:30" / "Yesterday 19:30"
 * - Same year:  "12-08 19:30" / "Dec 8, 19:30"
 * - Other year: "2025-12-08 19:30" / "Dec 8, 2025, 19:30"
 */
export function formatReadableTime(
  value?: string | null,
  lang: Lang = "zh",
  fallback = "",
  now: Date = new Date(),
): string {
  const raw = (value || "").trim();
  if (!raw) return fallback;
  if (DATE_ONLY_RE.test(raw)) return raw;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;

  const hhmm = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const isSameDay = (a: Date, b: Date) =>
    a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

  if (isSameDay(date, now)) {
    return lang === "en" ? `Today ${hhmm}` : `今天 ${hhmm}`;
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (isSameDay(date, yesterday)) {
    return lang === "en" ? `Yesterday ${hhmm}` : `昨天 ${hhmm}`;
  }
  if (date.getFullYear() === now.getFullYear()) {
    return lang === "en"
      ? `${MONTHS_EN[date.getMonth()]} ${date.getDate()}, ${hhmm}`
      : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hhmm}`;
  }
  return lang === "en"
    ? `${MONTHS_EN[date.getMonth()]} ${date.getDate()}, ${date.getFullYear()}, ${hhmm}`
    : `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hhmm}`;
}

export function formatFullLocalTime(value?: string | null, lang: Lang = "zh"): string | undefined {
  const raw = (value || "").trim();
  if (!raw) return undefined;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString(lang === "en" ? "en-US" : "zh-CN");
}
