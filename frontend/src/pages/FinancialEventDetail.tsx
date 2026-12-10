import { useEffect, useMemo, useState } from "react";
import { ArrowLeft, ArrowUpRight, ChevronRight, Loader2, RefreshCw } from "lucide-react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { AskAiButton } from "@/components/ui/AskAiButton";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { api, type FinancialTrackedEvent } from "@/lib/api";
import { formatFullLocalTime, formatReadableTime } from "@/lib/dateFormat";
import { useI18n } from "@/lib/i18n";
import { isTranslationPending } from "@/lib/pageCache";

type Tab = "overview" | "timeline" | "heat";

function safeHref(value?: string | null) {
  return value && /^https?:\/\//i.test(value) ? value : undefined;
}

export function FinancialEventDetail() {
  const { storyId = "" } = useParams();
  const navigate = useNavigate();
  const { lang, isEn, t } = useI18n();
  const [event, setEvent] = useState<FinancialTrackedEvent | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("overview");
  const [sortOrder, setSortOrder] = useState<"newest" | "oldest">("newest");
  const [reloadTick, setReloadTick] = useState(0);

  const load = () => setReloadTick((value) => value + 1);

  useEffect(() => {
    let cancelled = false;
    let pollTimer: number | undefined;
    let pollCount = 0;
    const controller = new AbortController();
    setEvent(null);
    setLoading(true);
    setError(null);
    const eventPath = `/finance/news/tracked-events/${encodeURIComponent(storyId)}`;
    const pollIfPending = () => {
      if (cancelled || lang !== "en" || pollCount >= 4 || !isTranslationPending(eventPath)) return;
      pollCount += 1;
      pollTimer = window.setTimeout(() => {
        if (cancelled) return;
        api
          .financialNewsTrackedEvent(storyId, controller.signal)
          .then((fresh) => {
            if (cancelled) return;
            setEvent(fresh);
            pollIfPending();
          })
          .catch(() => undefined);
      }, 3500);
    };
    api
      .financialNewsTrackedEvent(storyId, controller.signal)
      .then((data) => {
        if (!cancelled) {
          setEvent(data);
          pollIfPending();
        }
      })
      .catch((reason) => {
        if (cancelled || controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : t("事件脉络暂不可用", "Event tracker unavailable"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      window.clearTimeout(pollTimer);
      controller.abort();
    };
  }, [storyId, reloadTick, lang]);

  const context = useMemo(
    () =>
      event
        ? JSON.stringify(
            {
              source: "金融事件脉络",
              title: event.title,
              bucket: event.bucketName,
              overview: event.overview,
              whyHot: event.whyHot,
              milestones: event.milestones.map((m) => ({
                time: m.timeLabel,
                title: m.title,
                sources: m.sourceSummary,
              })),
              reports: event.reports.slice(0, 12).map((r) => ({
                title: r.title,
                source: r.sourceName,
                time: r.timeLabel,
                url: r.originalUrl,
              })),
            },
            null,
            2,
          )
        : "",
    [event],
  );

  const milestones = useMemo(() => {
    if (!event) return [];
    return sortOrder === "newest" ? event.milestones : [...event.milestones].reverse();
  }, [event, sortOrder]);

  const latestMilestone = event?.milestones?.[0] || null;

  const tabClass = (key: Tab) =>
    tab === key
      ? "border-b-2 border-[var(--edition-accent)] pb-2.5 text-sm font-semibold text-foreground transition-colors"
      : "pb-2.5 text-sm text-[var(--edition-muted)] transition-colors hover:text-[var(--edition-accent)]";

  return (
    <div className="min-h-[calc(100vh-1rem)] px-4 py-6 sm:px-8 sm:py-9">
      <div className="mx-auto max-w-[1020px]">
        <div className="mb-8 flex flex-wrap items-center justify-between gap-3 border-b border-[var(--edition-line)] pb-4 text-xs">
          <button
            type="button"
            onClick={() => navigate(-1)}
            className="inline-flex items-center gap-1.5 text-[var(--edition-muted)] transition-colors duration-150 hover:text-[var(--edition-accent)]"
          >
            <ArrowLeft className="h-4 w-4" />
            {t("返回", "Back")}
          </button>
          {event && (
            <AskAiButton
              context={context}
              workspaceSource="news-event"
              workspaceEventId={storyId}
              label={t("带入金融 AI（含完整脉络）", "Open in Finance AI")}
              suggestions={isEn ? [
                "Outline the key turning points in this event timeline",
                "Which market reactions are already priced in, and what data still needs verification?",
              ] : [
                "按时间脉络梳理这件事的关键转折点",
                "哪些市场反应已被消化，后续还有哪些待验证数据？",
              ]}
            />
          )}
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

        {!event && loading ? (
          <p className="flex items-center justify-center gap-2 py-20 text-sm text-[var(--edition-muted)]">
            <Loader2 className="h-4 w-4 animate-spin" />
            {t("正在加载完整事件脉络…", "Loading event timeline…")}
          </p>
        ) : event ? (
          <div>
            <header className="pb-6">
              <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--edition-muted)]">
                <span className="font-semibold text-[var(--edition-accent)]">{event.bucketName}</span>
                <span className="opacity-45">·</span>
                <span>{event.statusTag}</span>
              </div>
              <h1 className="mt-2.5 text-2xl font-black leading-[1.34] tracking-tight sm:text-[30px]">{event.title}</h1>
              <div className="mt-3 flex flex-wrap items-center gap-2.5 text-xs text-[var(--edition-muted)]">
                <span>{t(`${event.milestones.length} 个进展节点`, `${event.milestones.length} milestones`)}</span>
                <span className="opacity-45">·</span>
                <span>{t(`${event.reportCount} 篇精选报道`, `${event.reportCount} reports`)}</span>
                <span className="opacity-45">·</span>
                <span>{t(`${event.sourceCount} 个独立来源`, `${event.sourceCount} independent sources`)}</span>
                <span className="opacity-45">·</span>
                <span>{event.firstReportLabel}</span>
              </div>
            </header>

            <div className="mb-8 flex items-center gap-6 border-b border-[var(--edition-line)]">
              <button type="button" onClick={() => setTab("overview")} className={tabClass("overview")}>
                {t("事件概览", "Overview")}
              </button>
              <button type="button" onClick={() => setTab("timeline")} className={tabClass("timeline")}>
                {t("报道时间线", "Timeline")} ({event.reports.length})
              </button>
              <button type="button" onClick={() => setTab("heat")} className={tabClass("heat")}>
                {t("热度趋势", "Heat Trend")}
              </button>
            </div>

            {tab === "overview" && (
              <div className="grid grid-cols-1 gap-10 lg:grid-cols-[minmax(0,1fr)_250px]">
                <div className="min-w-0 space-y-10">
                  <section>
                    <div className="mb-3 flex items-baseline justify-between gap-2">
                      <h2 className="text-base font-bold">{t("先了解这件事", "Executive Summary")}</h2>
                      <span className="text-[11px] font-medium text-[var(--edition-accent)]">{t("AI 综述", "AI Overview")}</span>
                    </div>
                    <div className="rounded-lg border border-[var(--edition-line)] bg-[var(--edition-tint)]/60 px-5 py-4">
                      <div className="space-y-3 text-[15px] leading-[1.9] text-foreground/95">
                        {(event.overview?.paragraphs || []).map((para, idx) => (
                          <p key={idx}>{para}</p>
                        ))}
                      </div>
                      {latestMilestone && (
                        <div className="mt-4 border-t border-[var(--edition-line)] pt-3">
                          <div className="flex items-center gap-2 text-xs text-[var(--edition-muted)]">
                            <span className="font-semibold text-[var(--edition-accent)]">{t("最新进展", "Latest Update")}</span>
                            <span className="font-mono">{latestMilestone.timeLabel}</span>
                          </div>
                          <Link
                            to={`/finance/news/story/${latestMilestone.representativeReportKey}`}
                            className="mt-1 inline-flex items-center gap-1 text-sm font-semibold text-foreground transition-colors duration-150 hover:text-[var(--edition-accent)]"
                          >
                            <span>{latestMilestone.title}</span>
                            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[var(--edition-accent)]" />
                          </Link>
                        </div>
                      )}
                    </div>
                  </section>

                  <section className="border-t border-[var(--edition-line)] pt-7">
                    <div className="mb-6 flex items-center justify-between gap-2">
                      <div>
                        <h2 className="text-base font-bold">{t("事件进展", "Key Milestones")}</h2>
                        <p className="mt-0.5 text-xs text-[var(--edition-muted)]">{t(`${event.milestones.length} 个关键进展`, `${event.milestones.length} key milestones`)}</p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setSortOrder((prev) => (prev === "newest" ? "oldest" : "newest"))}
                        className="rounded-md border border-[var(--edition-line)] px-2.5 py-1 text-xs text-[var(--edition-muted)] transition-colors hover:border-[var(--edition-accent)]/40 hover:text-[var(--edition-accent)]"
                      >
                        {sortOrder === "newest" ? t("最新在前 ▾", "Newest first ▾") : t("最早在前 ▾", "Oldest first ▾")}
                      </button>
                    </div>

                    <div className="relative space-y-7 pl-6 before:absolute before:bottom-2 before:left-[5px] before:top-2 before:w-px before:bg-[var(--edition-line)]">
                      {milestones.map((ms, idx) => {
                        const isLatest = idx === 0 && sortOrder === "newest";
                        return (
                          <div key={ms.milestoneId} className="relative space-y-1.5">
                            <span
                              className={`absolute -left-6 top-1.5 h-2.5 w-2.5 rounded-full ${
                                isLatest
                                  ? "bg-[var(--edition-accent)] ring-4 ring-[var(--edition-tint)]"
                                  : "bg-[var(--edition-muted)]/45"
                              }`}
                            />
                            <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--edition-muted)]">
                              <span className={`font-mono ${isLatest ? "font-semibold text-[var(--edition-accent)]" : ""}`}>
                                {ms.timeLabel}
                              </span>
                              <span className="opacity-45">·</span>
                              <span>{t(`${ms.reportCount} 篇报道`, `${ms.reportCount} reports`)}</span>
                            </div>
                            <Link
                              to={`/finance/news/story/${ms.representativeReportKey}`}
                              className="block text-[15px] font-bold leading-snug text-foreground transition-colors duration-150 hover:text-[var(--edition-accent)]"
                            >
                              {ms.title}
                            </Link>
                            <p className="text-xs text-[var(--edition-muted)]">{ms.sourceSummary}</p>
                            {ms.reports.length > 1 && (
                              <details className="pt-1">
                                <summary className="cursor-pointer select-none text-xs text-[var(--edition-accent)] transition-opacity hover:opacity-80">
                                  {t(`展开同节点 ${ms.reports.length} 家媒体报道 ▾`, `Show all ${ms.reports.length} outlet reports ▾`)}
                                </summary>
                                <div className="mt-2 space-y-1.5 border-l border-[var(--edition-line)] pl-3">
                                  {ms.reports.map((rep) => (
                                    <Link
                                      key={rep.reportKey}
                                      to={`/finance/news/story/${rep.reportKey}`}
                                      className="block py-0.5 text-xs text-[var(--edition-muted)] transition-colors duration-150 hover:text-[var(--edition-accent)]"
                                    >
                                      [{rep.sourceName}] {rep.title}
                                    </Link>
                                  ))}
                                </div>
                              </details>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </section>
                </div>

                <aside className="space-y-6 border-t border-[var(--edition-line)] pt-6 lg:border-l lg:border-t-0 lg:pl-6 lg:pt-0">
                  <div>
                    <h3 className="text-xs font-bold text-[var(--edition-accent)]">{t("为什么热", "Why It's Trending")}</h3>
                    <p className="mt-2 text-xs leading-6">{event.whyHot.headline}</p>
                    <p className="mt-1 text-xs leading-5 text-[var(--edition-muted)]">{event.whyHot.detail}</p>
                  </div>
                  <div className="border-t border-[var(--edition-line)] pt-5">
                    <h3 className="text-xs font-bold text-[var(--edition-muted)]">{t("事件记录", "Event Record")}</h3>
                    <div className="mt-2.5 space-y-2 text-xs">
                      <div className="flex justify-between">
                        <span className="text-[var(--edition-muted)]">{t("首次报道", "First reported")}</span>
                        <span className="font-mono">{event.recordMeta.firstAt}</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[var(--edition-muted)]">{t("最新更新", "Last updated")}</span>
                        <span className="font-mono" title={formatFullLocalTime(event.recordMeta.latestAt, lang)}>
                          {formatReadableTime(event.recordMeta.latestAt, lang)}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-[var(--edition-muted)]">{t("进展节点", "Milestones")}</span>
                        <span className="font-mono font-medium text-[var(--edition-accent)]">{t(`${event.recordMeta.nodeCount} 个`, `${event.recordMeta.nodeCount}`)}</span>
                      </div>
                    </div>
                  </div>
                </aside>
              </div>
            )}

            {tab === "timeline" && (
              <div className="relative space-y-5 pl-6 before:absolute before:bottom-2 before:left-[5px] before:top-2 before:w-px before:bg-[var(--edition-line)]">
                {event.reports.map((rep, idx) => {
                  const href = safeHref(rep.originalUrl);
                  return (
                    <div key={rep.reportKey} className="relative flex flex-wrap items-baseline justify-between gap-3 border-b border-[var(--edition-line)] pb-4 last:border-b-0">
                      <span
                        className={`absolute -left-6 top-1.5 h-2.5 w-2.5 rounded-full ${
                          idx === 0 ? "bg-[var(--edition-accent)] ring-4 ring-[var(--edition-tint)]" : "bg-[var(--edition-muted)]/45"
                        }`}
                      />
                      <div className="min-w-[240px] flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2 text-xs text-[var(--edition-muted)]">
                          <span className={`font-mono ${idx === 0 ? "text-[var(--edition-accent)]" : ""}`}>{rep.timeLabel}</span>
                          <span className="opacity-45">·</span>
                          <span>{rep.sourceName}</span>
                        </div>
                        <Link
                          to={`/finance/news/story/${rep.reportKey}`}
                          className="block text-sm font-semibold text-foreground transition-colors duration-150 hover:text-[var(--edition-accent)]"
                        >
                          {rep.title}
                        </Link>
                      </div>
                      <div className="flex shrink-0 items-center gap-3 text-xs">
                        <Link to={`/finance/news/story/${rep.reportKey}`} className="text-[var(--edition-accent)] hover:underline">
                          {t("详情", "Details")}
                        </Link>
                        {href && (
                          <a
                            href={href}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-0.5 text-[var(--edition-muted)] transition-colors hover:text-[var(--edition-accent)]"
                          >
                            {t("原文", "Source")} <ArrowUpRight className="h-3 w-3" />
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {tab === "heat" && (
              <div>
                <div className="mb-4 flex items-baseline justify-between gap-2">
                  <p className="text-xs text-[var(--edition-muted)]">
                    {t("按独立信源与 24 小时衰减窗口客观统计（已剔除重复转载）", "Measured across independent sources with a 24h decay window (syndicated duplicates removed)")}
                  </p>
                  <span className="font-mono text-xs font-semibold text-[var(--edition-accent)]">
                    {t("当前热度：", "Heat Index: ")}{event.whyHot.heatIndex}
                  </span>
                </div>
                {event.heatSeries.length > 0 ? (
                  <div
                    className="grid h-44 items-end gap-2 border-b border-[var(--edition-line)] pb-2 pt-4"
                    style={{ gridTemplateColumns: `repeat(${event.heatSeries.length}, minmax(0, 1fr))` }}
                  >
                    {(() => {
                      const maxVal = Math.max(...event.heatSeries.map((item) => item.value), 10);
                      return event.heatSeries.map((pt) => {
                        const heightPct = Math.max(12, Math.round((pt.value / maxVal) * 100));
                        return (
                          <div key={pt.label} className="flex h-full flex-col items-center justify-end gap-1.5">
                            <span className="font-mono text-xs text-[var(--edition-muted)]">{pt.value}</span>
                            <div
                              className={`w-full max-w-[36px] rounded-t-sm ${pt.milestone ? "bg-[var(--edition-accent)]" : "bg-[var(--edition-line)]"}`}
                              style={{ height: `${heightPct}%` }}
                            />
                            <span className="truncate font-mono text-[11px] text-[var(--edition-muted)]">{pt.label}</span>
                          </div>
                        );
                      });
                    })()}
                  </div>
                ) : (
                  <p className="py-6 text-xs text-[var(--edition-muted)]">{t("热度样本积累中。", "Collecting heat trend samples…")}</p>
                )}
              </div>
            )}

            <div className="mt-10">
              <Disclaimer />
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}
