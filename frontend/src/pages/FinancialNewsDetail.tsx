import { useEffect, useMemo, useState, type ReactNode } from "react";
import { ArrowLeft, ArrowUpRight, ChevronDown, ChevronRight, List, Loader2, RefreshCw } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { MarketChart } from "@/components/market/MarketChart";
import { AskAiButton } from "@/components/ui/AskAiButton";
import { Disclaimer } from "@/components/ui/Disclaimer";
import {
  api,
  type FinancialHotRankItem,
  type FinancialNewsItem,
  type FinancialReportDetail,
} from "@/lib/api";
import { formatReadableTime } from "@/lib/dateFormat";
import { useI18n } from "@/lib/i18n";
import { getCurrentLang, tr } from "@/lib/lang";
import { isTranslationPending } from "@/lib/pageCache";

type LegacyStory = FinancialHotRankItem | FinancialNewsItem;

function safeHref(value?: string | null) {
  return value && /^https?:\/\//i.test(value) ? value : undefined;
}

function adaptLegacy(item: LegacyStory): FinancialReportDetail {
  const isHot = Array.isArray((item as FinancialHotRankItem).placements);
  const placements = isHot ? (item as FinancialHotRankItem).placements : [];
  const legacy = item as FinancialNewsItem;
  return {
    reportKey: item.id,
    title: item.title,
    summary: (isHot ? item.aiDigest : legacy.summary || legacy.aiDigest) || item.title,
    bodyMode: "summary",
    bodyMarkdown: "",
    outline: [],
    marketChart: null,
    publishedAt: item.publishedAt,
    timeLabel: item.publishedAt ? formatReadableTime(item.publishedAt, getCurrentLang(), tr("近期", "Recent")) : tr("近期", "Recent"),
    relativeTime: tr("近期", "Recent"),
    sourceName: isHot ? placements[0]?.sourceName || tr("平台热榜", "Trending") : legacy.source || tr("公开来源", "Public source"),
    sourceTier: isHot ? tr("平台要闻", "Headline") : tr("公开报道", "Public report"),
    originalUrl: item.originalUrl || placements[0]?.originalUrl || "",
    bucket: "macro",
    bucketName: isHot ? tr("财经要闻", "Finance Headlines") : legacy.category || tr("财经资讯", "Finance News"),
    eventSummary: null,
    followups: [],
    sameNodeReports: [],
  };
}

function nodeText(children: ReactNode): string {
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(nodeText).join("");
  if (children && typeof children === "object" && "props" in children) {
    return nodeText((children as { props?: { children?: ReactNode } }).props?.children);
  }
  return "";
}

export function FinancialNewsDetail() {
  const { eventId = "" } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { lang, isEn, t } = useI18n();
  const fallback = (location.state as { fallback?: LegacyStory } | null)?.fallback;
  const [detail, setDetail] = useState<FinancialReportDetail | null>(fallback ? adaptLegacy(fallback) : null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tocOpen, setTocOpen] = useState(false);
  const [reloadTick, setReloadTick] = useState(0);

  const load = () => setReloadTick((value) => value + 1);

  useEffect(() => {
    let cancelled = false;
    let pollTimer: number | undefined;
    let pollCount = 0;
    const controller = new AbortController();
    const matchedFallback = fallback && (fallback.id === eventId || !eventId) ? adaptLegacy(fallback) : null;
    setDetail(matchedFallback);
    setLoading(true);
    setError(null);
    setTocOpen(false);
    const reportPath = `/finance/news/reports/${encodeURIComponent(eventId)}`;
    const pollIfPending = () => {
      if (cancelled || lang !== "en" || pollCount >= 4 || !isTranslationPending(reportPath)) return;
      pollCount += 1;
      pollTimer = window.setTimeout(() => {
        if (cancelled) return;
        api
          .financialNewsReportDetail(eventId, controller.signal)
          .then((fresh) => {
            if (cancelled) return;
            setDetail(fresh);
            pollIfPending();
          })
          .catch(() => undefined);
      }, 3500);
    };
    api
      .financialNewsReportDetail(eventId, controller.signal)
      .then((data) => {
        if (!cancelled) {
          setDetail(data);
          pollIfPending();
        }
      })
      .catch((firstErr) => {
        if (cancelled || controller.signal.aborted) return;
        return api
          .financialNewsEvent(eventId, controller.signal)
          .then((legacy) => {
            if (!cancelled) setDetail(adaptLegacy(legacy));
          })
          .catch((reason) => {
            if (cancelled || controller.signal.aborted) return;
            const err = reason ?? firstErr;
            setError(err instanceof Error ? err.message : t("资讯详情暂不可用", "Article details unavailable"));
          });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      window.clearTimeout(pollTimer);
      controller.abort();
    };
  }, [eventId, reloadTick, lang]);

  const context = useMemo(
    () =>
      detail
        ? JSON.stringify(
            {
              title: detail.title,
              source: detail.sourceName,
              publishedAt: detail.publishedAt,
              summary: detail.summary,
              body: detail.bodyMarkdown ? detail.bodyMarkdown.slice(0, 2400) : undefined,
              originalUrl: detail.originalUrl,
              event: detail.eventSummary,
              followups: (detail.followups || []).slice(0, 6),
            },
            null,
            2,
          )
        : "",
    [detail],
  );

  const originalHref = safeHref(detail?.originalUrl);
  const outline = detail?.bodyMode === "full" && Array.isArray(detail?.outline) ? detail.outline : [];
  const hasToc = outline.length >= 2;
  const hasFullBody = detail?.bodyMode === "full" && Boolean(detail?.bodyMarkdown?.trim());
  const followups = detail?.followups || [];
  const sameNodeReports = detail?.sameNodeReports || [];
  const isTranslated = Boolean(detail?.originalTitle && detail.originalTitle !== detail.title);

  const headingIdMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const entry of outline) {
      map.set(entry.text.trim(), entry.id);
    }
    return map;
  }, [outline]);

  return (
    <div className="min-h-[calc(100vh-1rem)] px-4 py-6 sm:px-8 sm:py-9">
      <div className={`mx-auto ${hasToc ? "max-w-[1040px]" : "max-w-[740px]"}`}>
        {/* 顶栏导航：扁平克制，浅色细分隔线 */}
        <div className="mb-8 flex flex-wrap items-center justify-between gap-3 border-b border-[var(--edition-line)] pb-4 text-xs">
          <button
            type="button"
            onClick={() => navigate(-1)}
            className="inline-flex items-center gap-1.5 text-[var(--edition-muted)] transition-colors duration-150 hover:text-[var(--edition-accent)]"
          >
            <ArrowLeft className="h-4 w-4" />
            {t("返回金融日报", "Back to Financial Daily")}
          </button>
          <div className="flex flex-wrap items-center gap-3">
            {detail && (
              <AskAiButton
                context={context}
                workspaceSource="news-story"
                workspaceEventId={eventId}
                label={t("针对此条问 AI", "Ask AI About This")}
                suggestions={isEn
                  ? ["What is the core market impact of this story?", "Break down the key numbers and logic in this report.", "What upcoming data points should be verified next?"]
                  : ["这件事最核心的市场影响是什么？", "拆解原文中的关键数据与逻辑", "还有哪些后续数据需要验证？"]}
              />
            )}
            {originalHref && (
              <a
                href={originalHref}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 text-[var(--edition-muted)] transition-colors duration-150 hover:text-[var(--edition-accent)]"
              >
                {t("原文", "Source")}
                <ArrowUpRight className="h-3.5 w-3.5" />
              </a>
            )}
          </div>
        </div>

        {error && (
          <div className="mb-6 flex items-center justify-between border-l-2 border-warning bg-warning/10 px-4 py-3 text-sm text-muted-foreground">
            <span>{error}</span>
            <button type="button" onClick={load} className="inline-flex items-center gap-1 text-xs font-medium text-[var(--edition-accent)] hover:underline">
              <RefreshCw className="h-3.5 w-3.5" />
              {t("重试", "Retry")}
            </button>
          </div>
        )}

        {!detail && loading ? (
          <p className="flex items-center justify-center gap-2 py-20 text-sm text-[var(--edition-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("正在加载正文…", "Loading article…")}
          </p>
        ) : detail ? (
          <div className={hasToc ? "grid grid-cols-1 gap-12 lg:grid-cols-[minmax(0,1fr)_220px]" : ""}>
            <article className="min-w-0">
              {/* 新闻报头 */}
              <header className="border-b border-[var(--edition-line)] pb-6">
                <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--edition-muted)]">
                  <span className="font-semibold text-[var(--edition-accent)]">{detail.bucketName}</span>
                  <span className="opacity-45">·</span>
                  <span>{detail.sourceName}</span>
                  <span className="opacity-45">·</span>
                  <span className="font-mono">{detail.timeLabel}</span>
                </div>
                <h1 className="mt-3 text-2xl font-black leading-[1.34] tracking-tight sm:text-[31px]">
                  {detail.title}
                </h1>
                {isTranslated && (
                  <p className="mt-2 text-xs leading-relaxed text-[var(--edition-muted)]">{detail.originalTitle}</p>
                )}
              </header>

              {/* 移动端长文目录折叠条 */}
              {hasToc && (
                <div className="mt-5 border-b border-[var(--edition-line)] pb-4 lg:hidden">
                  <button
                    type="button"
                    onClick={() => setTocOpen((v) => !v)}
                    className="flex w-full items-center justify-between text-xs font-semibold text-[var(--edition-muted)] transition-colors hover:text-[var(--edition-accent)]"
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <List className="h-3.5 w-3.5 text-[var(--edition-accent)]" />
                      {t(`本文目录（${outline.length} 节）`, `Table of Contents (${outline.length} sections)`)}
                    </span>
                    <ChevronDown className={`h-4 w-4 transition-transform ${tocOpen ? "rotate-180" : ""}`} />
                  </button>
                  {tocOpen && (
                    <nav className="mt-3 space-y-1.5 border-l border-[var(--edition-line)] pl-3 text-xs">
                      {outline.map((item) => (
                        <a
                          key={item.id}
                          href={`#${item.id}`}
                          onClick={() => setTocOpen(false)}
                          className={`block py-0.5 text-[var(--edition-muted)] transition-colors hover:text-[var(--edition-accent)] ${item.level === 3 ? "pl-3" : ""}`}
                        >
                          {item.text}
                        </a>
                      ))}
                    </nav>
                  )}
                </div>
              )}

              {/* 答案前置核心摘要（参照 AIHOT：浅色强调背景 + 主题色标题） */}
              <section className="mt-6 rounded-r-lg border-l-2 border-[var(--edition-accent)] bg-[var(--edition-tint)] px-5 py-4">
                <p className="text-xs font-semibold tracking-wide text-[var(--edition-accent)]">{t("核心摘要", "Key Takeaways")}</p>
                <p className="mt-2 whitespace-pre-wrap text-[15px] leading-[1.9] text-foreground/95">
                  {detail.summary}
                </p>
                {sameNodeReports.length > 0 && (
                  <details className="mt-3 border-t border-[var(--edition-line)] pt-2.5 text-xs">
                    <summary className="cursor-pointer select-none text-[var(--edition-muted)] transition-colors hover:text-[var(--edition-accent)]">
                      {t(`另外 ${sameNodeReports.length} 家也报道了 ▾`, `${sameNodeReports.length} other outlets also covered this ▾`)}
                    </summary>
                    <ul className="mt-2 space-y-1.5">
                      {sameNodeReports.map((other) => (
                        <li key={other.reportKey} className="flex items-baseline justify-between gap-3">
                          <Link
                            to={`/finance/news/story/${other.reportKey}`}
                            className="min-w-0 flex-1 truncate text-foreground/85 transition-colors hover:text-[var(--edition-accent)]"
                          >
                            {other.title}
                          </Link>
                          <span className="shrink-0 text-[var(--edition-muted)]">{other.sourceName}</span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </section>

              {/* 市场表现类资讯：直接内嵌站内相关市场交互式 K 线图 */}
              {detail.marketChart && (
                <section className="mt-8 border-t border-[var(--edition-line)] pt-6">
                  <div className="mb-3 flex items-baseline justify-between gap-2">
                    <h2 className="text-base font-bold">{t(`${detail.marketChart.name} 走势图`, `${detail.marketChart.name} Chart`)}</h2>
                    <span className="font-mono text-xs text-[var(--edition-accent)]">{detail.marketChart.code}</span>
                  </div>
                  <MarketChart
                    asset={detail.marketChart.asset}
                    code={detail.marketChart.code}
                    defaultPeriod="daily"
                  />
                </section>
              )}

              {/* 完整正文 */}
              {hasFullBody && (
                <section className="mt-8 border-t border-[var(--edition-line)] pt-6">
                  <div className="mb-4 flex items-center justify-between text-xs text-[var(--edition-muted)]">
                    <span>{isTranslated ? t("正文 · AI 翻译", "Full Text · AI Translated") : t("正文", "Full Text")}</span>
                  </div>
                  <div className="prose prose-sm max-w-none leading-[1.95] text-foreground/90 dark:prose-invert sm:prose-base">
                    <ReactMarkdown
                      remarkPlugins={[remarkGfm]}
                      components={{
                        h2: ({ children }) => {
                          const text = nodeText(children).trim();
                          const id = headingIdMap.get(text);
                          return (
                            <h2 id={id} className="mt-9 scroll-mt-6 border-b border-[var(--edition-line)] pb-2 text-lg font-bold">
                              {children}
                            </h2>
                          );
                        },
                        h3: ({ children }) => {
                          const text = nodeText(children).trim();
                          const id = headingIdMap.get(text);
                          return (
                            <h3 id={id} className="mt-6 scroll-mt-6 text-base font-bold">
                              {children}
                            </h3>
                          );
                        },
                        p: ({ children }) => <p className="my-4 text-[15px] leading-[1.95]">{children}</p>,
                      }}
                    >
                      {detail.bodyMarkdown || ""}
                    </ReactMarkdown>
                  </div>
                </section>
              )}

              {/* 底部出处直达 */}
              <footer className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--edition-line)] pt-5 text-xs text-[var(--edition-muted)]">
                <span>{t("来源：", "Source: ")}{detail.sourceName}</span>
                {originalHref ? (
                  <a
                    href={originalHref}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-[var(--edition-accent)] hover:underline"
                  >
                    {t("直达原始报道原文", "Read original source")}
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </a>
                ) : (
                  <span>{t("原文链接暂缺", "Original link unavailable")}</span>
                )}
              </footer>

              {/* 事件后续 */}
              {followups.length > 0 && (
                <section className="mt-10 border-t border-[var(--edition-line)] pt-7">
                  <div className="mb-5 flex items-baseline justify-between gap-3">
                    <h2 className="text-sm font-bold">
                      {t("事件后续", "Follow-up Coverage")} <span className="font-mono font-normal text-[var(--edition-muted)]">· {followups.length}</span>
                    </h2>
                    {detail.eventSummary && (
                      <Link
                        to={`/finance/news/event/${detail.eventSummary.storyId}`}
                        className="inline-flex items-center gap-0.5 text-xs font-medium text-[var(--edition-accent)] transition-opacity hover:opacity-80 hover:underline"
                      >
                        {t("查看完整事件", "View full event")}
                        <ChevronRight className="h-3.5 w-3.5" />
                      </Link>
                    )}
                  </div>
                  <div className="relative space-y-5 pl-6 before:absolute before:bottom-2 before:left-[5px] before:top-2 before:w-px before:bg-[var(--edition-line)]">
                    {followups.map((item, idx) => (
                      <div key={item.reportKey} className="relative">
                        <span
                          className={`absolute -left-6 top-1.5 h-2.5 w-2.5 rounded-full ${
                            idx === 0
                              ? "bg-[var(--edition-accent)] ring-4 ring-[var(--edition-tint)]"
                              : "bg-[var(--edition-muted)]/45"
                          }`}
                        />
                        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--edition-muted)]">
                          <span className={`font-mono ${idx === 0 ? "font-medium text-[var(--edition-accent)]" : ""}`}>
                            {item.timeLabel || item.relativeTime}
                          </span>
                          <span className="opacity-45">·</span>
                          <span>{item.sourceName}</span>
                        </div>
                        <Link
                          to={`/finance/news/story/${item.reportKey}`}
                          className="mt-1 block text-sm font-semibold leading-snug text-foreground transition-colors duration-150 hover:text-[var(--edition-accent)]"
                        >
                          {item.title}
                        </Link>
                      </div>
                    ))}
                  </div>
                </section>
              )}

              <div className="mt-10">
                <Disclaimer />
              </div>
            </article>

            {/* 桌面端长文目录右侧栏 */}
            {hasToc && (
              <aside className="hidden lg:block">
                <div className="sticky top-6 border-l border-[var(--edition-line)] pl-4">
                  <div className="mb-3 text-xs font-semibold text-[var(--edition-accent)]">{t("目录", "Contents")}</div>
                  <nav className="space-y-2 text-xs">
                    {outline.map((item) => (
                      <a
                        key={item.id}
                        href={`#${item.id}`}
                        className={`block leading-snug text-[var(--edition-muted)] transition-colors duration-150 hover:text-[var(--edition-accent)] ${
                          item.level === 3 ? "pl-3" : ""
                        }`}
                      >
                        {item.text}
                      </a>
                    ))}
                  </nav>
                </div>
              </aside>
            )}
          </div>
        ) : null}
      </div>
    </div>
  );
}
