import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUpRight, BookOpen, ChevronDown, Loader2, PanelLeftClose, PanelLeftOpen, RefreshCw } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { AskAiButton } from "@/components/ui/AskAiButton";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { UpcomingEvents } from "@/components/news/FinancialNewsPanels";
import {
  api,
  type FinancialCalendarResponse,
  type FinancialDailyEdition,
  type FinancialDailyEditionSummary,
} from "@/lib/api";
import { useI18n, type Lang } from "@/lib/i18n";
import { getPageCache, isTranslationPending, setPageCache } from "@/lib/pageCache";

const MONTHS_EN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function safeUrl(value?: string | null) {
  return value && /^https?:\/\//i.test(value) ? value : undefined;
}

function groupEditionsByMonth(items: FinancialDailyEditionSummary[], lang: Lang = "zh") {
  const groups = new Map<string, FinancialDailyEditionSummary[]>();
  for (const row of items) {
    const m = row.editionDate.match(/^(\d{4})-(\d{2})/);
    const label = m
      ? (lang === "en" ? `${MONTHS_EN[Number(m[2]) - 1] || m[2]} ${m[1]}` : `${m[1]} 年 ${Number(m[2])} 月`)
      : row.editionDate;
    groups.set(label, [...(groups.get(label) || []), row]);
  }
  return [...groups];
}

function currentBeijingEditionType(): "morning" | "evening" {
  const bjHour = new Date(Date.now() + 8 * 3600_000).getUTCHours();
  return bjHour >= 18 ? "evening" : "morning";
}

function initialRailOpen(): boolean {
  try {
    const saved = typeof window !== "undefined" && window.localStorage ? window.localStorage.getItem("ft_finance_daily_rail_open") : null;
    if (saved === "1") return true;
    if (saved === "0") return false;
    if (typeof window !== "undefined" && typeof window.innerWidth === "number") {
      return window.innerWidth >= 1440;
    }
  } catch {
    // Ignore storage access failures
  }
  return false;
}

function FinanceArchive({
  entries,
  activeKey,
  onSelect,
  onCollapse,
  compact = false,
}: {
  entries: FinancialDailyEditionSummary[];
  activeKey: string;
  onSelect: (key: string) => void;
  onCollapse?: () => void;
  compact?: boolean;
}) {
  const { lang, t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const groups = useMemo(() => groupEditionsByMonth(entries, lang), [entries, lang]);

  return (
    <aside className="edition-archive min-w-0">
      {!compact && (
        <div className="flex items-center justify-between px-2 py-2.5">
          <span className="text-sm font-semibold">{t("往期", "Archive")}</span>
          {onCollapse && (
            <button
              type="button"
              onClick={onCollapse}
              title={t("收起往期侧栏", "Collapse archive sidebar")}
              aria-label={t("收起往期侧栏", "Collapse archive sidebar")}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-xs text-[var(--edition-muted)] transition-colors hover:bg-[var(--edition-tint)] hover:text-[var(--edition-accent)]"
            >
              <PanelLeftClose className="h-3.5 w-3.5" />
              <span>{t("收起", "Hide")}</span>
            </button>
          )}
        </div>
      )}
      {compact && (
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls="finance-archive-entries"
          onClick={() => setExpanded((value) => !value)}
          className="flex w-full items-center justify-between border-b border-[var(--edition-line)] px-2 py-2 text-sm font-semibold"
        >
          {t("往期", "Archive")} <ChevronDown className={`h-4 w-4 transition-transform ${expanded ? "rotate-180" : ""}`} />
        </button>
      )}
      <div
        id={compact ? "finance-archive-entries" : undefined}
        hidden={compact && !expanded}
        className="edition-archive-entries max-h-48 overflow-y-auto pt-2"
      >
        {groups.map(([label, items], index) => (
          <details key={label} open={index === 0 || items.some((item) => item.editionKey === activeKey)} className="mb-1">
            <summary className="flex cursor-pointer list-none justify-between rounded-md px-2 py-2 text-xs text-[var(--edition-muted)]">
              <span>{label}</span>
              <span>{items.length}</span>
            </summary>
            <div className="space-y-0.5">
              {items.map((item) => {
                const active = item.editionKey === activeKey;
                return (
                  <button
                    type="button"
                    key={item.editionKey}
                    onClick={() => {
                      onSelect(item.editionKey);
                      setExpanded(false);
                    }}
                    title={item.leadTitle}
                    aria-current={active ? "date" : undefined}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-[var(--edition-tint)] ${
                      active ? "bg-[var(--edition-tint)] text-[var(--edition-accent)]" : ""
                    }`}
                  >
                    <span className="w-6 shrink-0 text-center font-mono text-base font-semibold">{item.editionDate.slice(-2)}</span>
                    <span className="shrink-0 text-xs text-[var(--edition-muted)]">
                      {item.editionType === "morning" ? t("早", "AM") : t("晚", "PM")}
                    </span>
                    <span className="min-w-0 truncate text-xs">{item.leadTitle}</span>
                  </button>
                );
              })}
            </div>
          </details>
        ))}
      </div>
    </aside>
  );
}

export function FinancialNews() {
  const { lang, isEn, t } = useI18n();
  const [params, setParams] = useSearchParams();
  const requestedEditionKey = params.get("editionKey") || "";
  const requestedTypeParam = params.get("edition");
  const requestedType = requestedTypeParam === "morning" || requestedTypeParam === "evening" ? requestedTypeParam : undefined;

  const [edition, setEdition] = useState<FinancialDailyEdition | null>(null);
  const [editions, setEditions] = useState<FinancialDailyEditionSummary[]>([]);
  const [calendar, setCalendar] = useState<FinancialCalendarResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshMessage, setRefreshMessage] = useState("");
  const [revision, setRevision] = useState(0);
  const [railOpen, setRailOpen] = useState<boolean>(initialRailOpen);

  const toggleRail = (next: boolean) => {
    setRailOpen(next);
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.setItem("ft_finance_daily_rail_open", next ? "1" : "0");
      }
    } catch {
      // Ignore storage access failures
    }
  };

  useEffect(() => {
    const controller = new AbortController();
    let timedOut = false;
    let cancelled = false;
    const timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 30000);
    const edCacheKey = `fin-daily:edition:${requestedEditionKey || requestedType || "latest"}`;
    const listCacheKey = "fin-daily:editions";
    const calCacheKey = "fin-daily:calendar";
    const bypassCache = revision > 0;
    const cachedEd = bypassCache ? null : getPageCache<FinancialDailyEdition>(edCacheKey, 90_000, lang);
    const cachedList = bypassCache ? null : getPageCache<FinancialDailyEditionSummary[]>(listCacheKey, 120_000, lang);
    const cachedCal = bypassCache ? null : getPageCache<FinancialCalendarResponse>(calCacheKey, 120_000, lang);

    if (cachedList) setEditions(cachedList.data);
    if (cachedCal) setCalendar(cachedCal.data);
    if (cachedEd) {
      setEdition(cachedEd.data);
      setLoading(false);
    } else {
      setLoading(true);
    }
    setError(null);

    const pollTimers: number[] = [];
    const schedulePoll = (fn: () => void) => {
      const id = window.setTimeout(fn, 3000);
      pollTimers.push(id);
    };
    const editionApiPath = requestedEditionKey
      ? `/finance/daily/${encodeURIComponent(requestedEditionKey)}`
      : `/finance/daily/latest${requestedType ? `?edition=${requestedType}` : ""}`;
    const listApiPath = "/finance/daily/editions";
    const calApiPath = "/finance/news/calendar";

    let fallbackList: FinancialDailyEditionSummary[] = cachedList?.data || [];
    const fetchList = (attempt = 0): Promise<FinancialDailyEditionSummary[]> =>
      api
        .financialDailyEditions(controller.signal)
        .then((list) => {
          const safeList = Array.isArray(list) ? list : [];
          if (cancelled) return safeList;
          fallbackList = safeList;
          setEditions(safeList);
          const pending = isTranslationPending(listApiPath);
          if (!pending) {
            setPageCache(listCacheKey, safeList, lang);
          } else if (lang === "en" && attempt < 8) {
            schedulePoll(() => { if (!cancelled) void fetchList(attempt + 1); });
          }
          return safeList;
        })
        .catch(() => fallbackList);

    const listPromise = cachedList?.fresh ? Promise.resolve(cachedList.data) : fetchList();

    const fetchCalendar = (attempt = 0) => {
      api
        .financialNewsCalendar(controller.signal)
        .then((cal) => {
          if (cancelled || !cal) return;
          setCalendar(cal);
          const pending = isTranslationPending(calApiPath);
          if (!pending) {
            setPageCache(calCacheKey, cal, lang);
          } else if (lang === "en" && attempt < 8) {
            schedulePoll(() => { if (!cancelled) fetchCalendar(attempt + 1); });
          }
        })
        .catch(() => undefined);
    };
    if (!cachedCal?.fresh) {
      fetchCalendar();
    }

    if (cachedEd?.fresh) {
      window.clearTimeout(timeoutId);
      return () => {
        cancelled = true;
        pollTimers.forEach((id) => window.clearTimeout(id));
        controller.abort();
      };
    }

    const fetchEdition = (attempt = 0) => {
      const editionReq = requestedEditionKey
        ? api.financialDailyEdition(requestedEditionKey, controller.signal)
        : api.financialDailyLatest(requestedType, controller.signal);

      editionReq
        .then((ed) => {
          if (cancelled) return;
          if (ed && typeof ed === "object") {
            setEdition(ed);
            const pending = isTranslationPending(editionApiPath);
            if (!pending) {
              setPageCache(edCacheKey, ed, lang);
            } else if (lang === "en" && attempt < 8) {
              schedulePoll(() => { if (!cancelled) fetchEdition(attempt + 1); });
            }
          } else if (!cachedEd && attempt === 0) {
            setError(t("金融日报数据暂不可用，请重试", "Financial Daily is temporarily unavailable. Please retry."));
          }
          setLoading(false);
        })
        .catch(async (reason) => {
          if (cancelled) return;
          if (attempt > 0) return;
          if (cachedEd) {
            setLoading(false);
            return;
          }
          if (timedOut) {
            const list = fallbackList.length > 0 ? fallbackList : await listPromise;
            if (cancelled) return;
            if (Array.isArray(list) && list.length > 0 && !requestedEditionKey) {
              try {
                const archived = await api.financialDailyEdition(list[0].editionKey);
                if (cancelled) return;
                if (archived && typeof archived === "object") {
                  setEdition(archived);
                  setError(t("最新排刊响应较慢，已先为您展示最近一期归档日报", "Latest edition is taking longer than expected — showing the most recent archive."));
                  setLoading(false);
                  return;
                }
              } catch {
                // Fall through
              }
            }
            setError(t("加载金融日报超时，请点击重试或从左侧切换往期日报", "Financial Daily request timed out. Please retry or pick an archived edition."));
            setLoading(false);
            return;
          }
          setError(reason instanceof Error ? reason.message : t("金融日报暂不可用", "Financial Daily is unavailable"));
          setLoading(false);
        })
        .finally(() => {
          if (attempt === 0) window.clearTimeout(timeoutId);
        });
    };
    fetchEdition();

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
      pollTimers.forEach((id) => window.clearTimeout(id));
      controller.abort();
    };
  }, [requestedEditionKey, requestedType, revision, lang]);

  useEffect(() => {
    if (!edition?.refreshing && !edition?.initializing) return;
    const baseGeneratedAt = edition.generatedAt;
    let active = true;
    let attempts = 0;
    const timer = window.setInterval(async () => {
      attempts += 1;
      if (!active || attempts > 40) {
        window.clearInterval(timer);
        setRefreshing(false);
        return;
      }
      try {
        const next = requestedEditionKey
          ? await api.financialDailyEdition(requestedEditionKey)
          : await api.financialDailyLatest(requestedType);
        if (!active) return;
        if (next && typeof next === "object") {
          setEdition(next);
          if (!next.refreshing && !next.initializing) {
            window.clearInterval(timer);
            setRefreshing(false);
            if (next.generatedAt !== baseGeneratedAt) {
              setRefreshMessage(t("本期金融日报已更新", "Financial Daily updated"));
              api.financialDailyEditions().then((l) => setEditions(Array.isArray(l) ? l : [])).catch(() => undefined);
            }
          }
        }
      } catch {
        // Ignore transient polling error
      }
    }, 4000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [edition?.refreshing, edition?.initializing, edition?.generatedAt, requestedEditionKey, requestedType, lang]);

  const selectEditionKey = (key: string) => {
    setParams({ editionKey: key });
    document.querySelector("main")?.scrollTo(0, 0);
  };

  const switchEditionType = (type: "morning" | "evening") => {
    const currentDate = edition?.editionDate;
    const match = currentDate ? editions.find((item) => item.editionKey === `${currentDate}-${type}`) : undefined;
    if (match) {
      setParams({ editionKey: match.editionKey });
    } else {
      setParams({ edition: type });
    }
    document.querySelector("main")?.scrollTo(0, 0);
  };

  const latestSelectionRef = useRef({ requestedEditionKey, requestedType });
  latestSelectionRef.current = { requestedEditionKey, requestedType };
  const isArchivedEdition = Boolean(
    requestedEditionKey && editions.length > 0 && editions[0]?.editionKey && requestedEditionKey !== editions[0].editionKey,
  );

  const refresh = async () => {
    if (refreshing || loading || isArchivedEdition) return;
    const originSelection = { requestedEditionKey, requestedType };
    setRefreshing(true);
    setRefreshMessage(t("正在更新信源并重新编排…", "Refreshing sources and rebuilding edition…"));
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 60000);
    try {
      const targetType = requestedType || (requestedEditionKey.endsWith("-morning") ? "morning" : requestedEditionKey.endsWith("-evening") ? "evening" : edition?.editionType);
      const [updated, refreshedCal] = await Promise.all([
        api.financialDailyRefresh(targetType, controller.signal),
        api.financialNewsCalendarRefresh(controller.signal).catch(() => null),
      ]);
      if (
        latestSelectionRef.current.requestedEditionKey !== originSelection.requestedEditionKey ||
        latestSelectionRef.current.requestedType !== originSelection.requestedType
      ) {
        return;
      }
      setEdition(updated);
      if (refreshedCal?.calendar && Array.isArray(refreshedCal.calendar.items)) {
        setCalendar(refreshedCal.calendar);
      }
      if (updated?.refreshing) {
        setRefreshMessage(t("后台正在编排新版金融日报，完成后自动刷新…", "Building new edition in background — page will refresh automatically…"));
      } else {
        setRefreshMessage(refreshedCal?.calendar ? t("本期金融日报与日程已更新", "Financial Daily and calendar updated") : t("本期金融日报已更新", "Financial Daily updated"));
        setRevision((value) => value + 1);
      }
    } catch (reason) {
      if (
        latestSelectionRef.current.requestedEditionKey !== originSelection.requestedEditionKey ||
        latestSelectionRef.current.requestedType !== originSelection.requestedType
      ) {
        return;
      }
      setRefreshMessage(
        controller.signal.aborted
          ? t("刷新超时，请稍后重试", "Refresh timed out. Please try again.")
          : reason instanceof Error
            ? reason.message
            : t("刷新失败，请稍后重试", "Refresh failed. Please try again."),
      );
    } finally {
      window.clearTimeout(timer);
      setRefreshing(false);
    }
  };

  const calendarData = calendar || edition?.calendar || null;
  const requestedKeyType = requestedEditionKey.endsWith("-morning")
    ? "morning"
    : requestedEditionKey.endsWith("-evening")
      ? "evening"
      : undefined;
  const activeType = requestedKeyType || requestedType || edition?.editionType || currentBeijingEditionType();
  const activeSections = (edition?.sections || []).filter((sec) => (sec?.items || []).length > 0);
  const totalStories =
    edition?.storyCount ?? ((edition?.lead ? 1 : 0) + activeSections.reduce((sum, sec) => sum + (sec.items || []).length, 0));

  const aiContext = useMemo(
    () =>
      JSON.stringify(
        {
          source: "金融日报",
          editionKey: edition?.editionKey,
          dateLabel: edition?.dateLabel,
          lead: edition?.lead ? { title: edition.lead.title, summary: edition.lead.summary, source: edition.lead.sourceName } : null,
          sections: (edition?.sections || []).map((sec) => ({
            name: sec.name,
            items: (sec.items || []).map((item) => ({ title: item.title, summary: item.summary, source: item.sourceName })),
          })),
          upcomingEvents: calendarData?.items || [],
        },
        null,
        2,
      ),
    [edition, calendarData],
  );

  const leadOriginHref = safeUrl(edition?.lead?.originalUrl);

  return (
    <div className={`ai-report-paper min-h-[calc(100vh-1rem)] ${railOpen ? "" : "rail-collapsed"}`}>
      {editions.length > 0 && (
        <div className="edition-archive-rail">
          <div className="mb-2.5 inline-flex w-full gap-1 rounded-lg border border-[var(--edition-line)] bg-[var(--edition-surface)] p-0.5">
            {(["morning", "evening"] as const).map((val) => (
              <button
                key={val}
                type="button"
                aria-pressed={activeType === val}
                onClick={() => switchEditionType(val)}
                className={`flex-1 whitespace-nowrap rounded-md px-2 py-1.5 text-xs font-semibold transition-colors hover:text-[var(--edition-accent)] ${
                  activeType === val ? "bg-[var(--edition-tint)] text-[var(--edition-accent)]" : "text-[var(--edition-muted)]"
                }`}
              >
                {val === "morning" ? t("早报 08:00", "AM 08:00") : t("晚报 18:00", "PM 18:00")}
              </button>
            ))}
          </div>
          <FinanceArchive
            entries={editions}
            activeKey={edition?.editionKey || requestedEditionKey}
            onSelect={selectEditionKey}
            onCollapse={() => toggleRail(false)}
          />
        </div>
      )}

      <div className="edition-reading-area min-w-0">
        <div className="edition-reading-inner">
          {editions.length > 0 && (
            <div className="edition-reading-archive mb-4">
              <div className="mb-3 inline-flex max-w-full flex-wrap gap-1 rounded-lg border border-[var(--edition-line)] bg-[var(--edition-surface)] p-0.5">
                {(["morning", "evening"] as const).map((val) => (
                  <button
                    key={val}
                    type="button"
                    aria-pressed={activeType === val}
                    onClick={() => switchEditionType(val)}
                    className={`whitespace-nowrap rounded-md px-3 py-1.5 text-xs font-semibold transition-colors hover:text-[var(--edition-accent)] ${
                      activeType === val ? "bg-[var(--edition-tint)] text-[var(--edition-accent)]" : "text-[var(--edition-muted)]"
                    }`}
                  >
                    {val === "morning" ? t("早报 08:00", "AM 08:00") : t("晚报 18:00", "PM 18:00")}
                  </button>
                ))}
              </div>
              <FinanceArchive compact entries={editions} activeKey={edition?.editionKey || requestedEditionKey} onSelect={selectEditionKey} />
            </div>
          )}

          {error && (
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-l-2 border-warning bg-warning/10 px-3.5 py-2.5 text-xs text-muted-foreground">
              <span>{error}</span>
              <button
                type="button"
                onClick={() => setRevision((value) => value + 1)}
                className="inline-flex items-center gap-1 font-medium text-[var(--edition-accent)] hover:underline"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {t("重试", "Retry")}
              </button>
            </div>
          )}

          {edition?.requestedEditionPending?.message && (
            <p className="mb-4 border-l-2 border-[var(--edition-accent)] bg-[var(--edition-tint)] px-3.5 py-2.5 text-xs text-[var(--edition-muted)]">
              {edition.requestedEditionPending.message}
            </p>
          )}

          {loading && !edition ? (
            <div className="flex items-center justify-center gap-2 py-24 text-sm text-[var(--edition-muted)]">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t("正在加载金融日报…", "Loading Financial Daily…")}
            </div>
          ) : edition ? (
            <article className="edition-report min-w-0">
              <header className="edition-masthead">
                <p className="text-xs text-[var(--edition-muted)]">
                  {edition.dateLabel} · {edition.publishTimeLabel}
                </p>
                <div className="edition-masthead-content flex items-center justify-between gap-4 py-5">
                  <div className="min-w-0">
                    <h1 className="edition-masthead-title text-3xl font-black tracking-tight">{t("金融日报", "Financial Daily")}</h1>
                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      {!railOpen && editions.length > 0 && (
                        <>
                          <button
                            type="button"
                            onClick={() => toggleRail(true)}
                            title={t("展开往期侧栏", "Open archive sidebar")}
                            aria-label={t("展开往期侧栏", "Open archive sidebar")}
                            className="hidden min-[1180px]:inline-flex items-center gap-1 rounded-md border border-[var(--edition-line)] px-2.5 py-1 text-xs text-[var(--edition-muted)] transition-colors hover:border-[var(--edition-accent)]/40 hover:text-[var(--edition-accent)]"
                          >
                            <PanelLeftOpen className="h-3.5 w-3.5" />
                            {t("往期", "Archive")}
                          </button>
                          <div className="hidden min-[1180px]:inline-flex gap-0.5 rounded-md border border-[var(--edition-line)] bg-[var(--edition-surface)] p-0.5">
                            {(["morning", "evening"] as const).map((val) => (
                              <button
                                key={val}
                                type="button"
                                aria-pressed={activeType === val}
                                onClick={() => switchEditionType(val)}
                                className={`whitespace-nowrap rounded px-2 py-0.5 text-xs font-medium transition-colors hover:text-[var(--edition-accent)] ${
                                  activeType === val ? "bg-[var(--edition-tint)] text-[var(--edition-accent)]" : "text-[var(--edition-muted)]"
                                }`}
                              >
                                {val === "morning" ? t("早报", "Morning") : t("晚报", "Evening")}
                              </button>
                            ))}
                          </div>
                        </>
                      )}
                      <AskAiButton
                        context={aiContext}
                        workspaceSource="news"
                        workspaceDate={edition.editionKey}
                        label={t("问 AI", "Ask AI")}
                        suggestions={isEn ? [
                          "Summarize the top cross-market themes in this edition",
                          "Connect macro policy shifts with major earnings reports",
                          "Highlight the most important upcoming calendar catalysts",
                        ] : [
                          "总结本期金融日报最核心的跨市场主线",
                          "梳理本期宏观政策与公司财报之间的关键联系",
                          "结合未来日程列出近期最值得跟踪的节点",
                        ]}
                      />
                      {!isArchivedEdition && (
                        <button
                          type="button"
                          aria-label={refreshing ? t("正在刷新金融日报", "Refreshing Financial Daily") : t("刷新金融日报", "Refresh Financial Daily")}
                          title={t("刷新金融日报", "Refresh Financial Daily")}
                          aria-busy={refreshing || loading}
                          disabled={refreshing || loading}
                          onClick={() => void refresh()}
                          className="inline-flex items-center gap-1 rounded-md border border-[var(--edition-line)] px-2.5 py-1 text-xs text-[var(--edition-muted)] transition-colors hover:text-[var(--edition-accent)] disabled:opacity-50"
                        >
                          <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? "animate-spin" : ""}`} />
                          {t("更新", "Refresh")}
                        </button>
                      )}
                      {refreshMessage && (
                        <span role="status" aria-live="polite" className="text-xs text-[var(--edition-muted)]">
                          {refreshMessage}
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-baseline gap-1 border-l border-[var(--edition-line)] pl-3 font-mono text-[var(--edition-accent)] sm:pl-6">
                    <span className="text-3xl font-semibold leading-none sm:text-7xl">{edition.dayNumber}</span>
                    <span className="text-xs">{edition.editionTag}</span>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2 border-y border-[var(--edition-line)] py-3 text-xs text-[var(--edition-muted)]">
                  <BookOpen className="h-3.5 w-3.5" />
                  <span>{t(`${totalStories} 件大事`, `${totalStories} stories`)}</span>
                </div>
              </header>

              {/* 头条 + 今日看点 + 本期版面（严格参照 AI 日报版式） */}
              <section className="edition-feature border-b border-[var(--edition-line)]">
                <div className="edition-headline-column min-w-0 py-7">
                  {edition.lead ? (
                    <>
                      <p className="text-xs font-bold tracking-wide text-[var(--edition-accent)]">{t("头条", "LEAD STORY")}</p>
                      <h2 className="edition-headline-title mt-3 break-words font-black">
                        <Link to={`/finance/news/story/${edition.lead.reportKey}`} className="transition-colors hover:text-[var(--edition-accent)]">
                          {edition.lead.title}
                        </Link>
                      </h2>
                      <p className="mt-4 min-w-0 break-words text-[15px] leading-[1.85] text-foreground/90">
                        {edition.lead.summary}
                      </p>
                      <div className="mt-4 flex flex-wrap items-center gap-4 text-xs">
                        <span className="text-[var(--edition-muted)]">{edition.lead.sourceName}</span>
                        <Link
                          to={`/finance/news/story/${edition.lead.reportKey}`}
                          className="font-medium text-[var(--edition-accent)] hover:underline"
                        >
                          {t("阅读全文 →", "Read full story →")}
                        </Link>
                        {leadOriginHref && (
                          <a
                            href={leadOriginHref}
                            rel="noreferrer"
                            target="_blank"
                            className="inline-flex items-center gap-0.5 text-[var(--edition-muted)] hover:text-[var(--edition-accent)]"
                          >
                            {t("原文", "Source")} <ArrowUpRight className="h-3 w-3" />
                          </a>
                        )}
                      </div>
                    </>
                  ) : (
                    <p className="text-sm text-[var(--edition-muted)]">{t("本期暂无达到精选标准的头条新闻。", "No lead story met the editorial threshold for this edition.")}</p>
                  )}
                </div>

                <aside className="edition-picks min-w-0 border-t border-[var(--edition-line)] py-7">
                  {(edition.keyPicks || []).length > 0 && (
                    <>
                      <h2 className="font-semibold">{t("今日看点", "Key Picks")}</h2>
                      <ol className="mt-1 divide-y divide-[var(--edition-line)]">
                        {(edition.keyPicks || []).map((pick, i) => (
                          <li key={pick.reportKey} className="flex items-start gap-2.5 py-3 text-sm leading-snug">
                            <span className="mt-0.5 shrink-0 font-mono text-[var(--edition-accent)]">{i + 1}</span>
                            <div className="min-w-0 flex-1">
                              <Link
                                to={`/finance/news/story/${pick.reportKey}`}
                                className="block font-medium transition-colors duration-150 hover:text-[var(--edition-accent)]"
                              >
                                {pick.title}
                              </Link>
                              {pick.summary && pick.summary !== pick.title && (
                                <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-[var(--edition-muted)]">
                                  {pick.summary}
                                </p>
                              )}
                            </div>
                          </li>
                        ))}
                      </ol>
                    </>
                  )}
                  <h2 className="mt-5 font-semibold">{t("本期版面", "In This Issue")}</h2>
                  <ol className="mt-1 text-sm">
                    {activeSections.map((sec, i) => (
                      <li key={sec.key}>
                        <a href={`#fin-sec-${sec.key}`} className="flex gap-2 py-1.5 transition-colors hover:text-[var(--edition-accent)]">
                          <span className="font-mono text-[var(--edition-accent)]">{String(i + 1).padStart(2, "0")}</span>
                          <span className="flex-1">{sec.name}</span>
                          <span className="text-[var(--edition-muted)]">{t(`${sec.items.length} 件`, `${sec.items.length}`)}</span>
                        </a>
                      </li>
                    ))}
                    <li>
                      <a href="#fin-sec-calendar" className="flex gap-2 py-1.5 transition-colors hover:text-[var(--edition-accent)]">
                        <span className="font-mono text-[var(--edition-accent)]">
                          {String(activeSections.length + 1).padStart(2, "0")}
                        </span>
                        <span className="flex-1">{t("未来重要日程", "Upcoming Calendar")}</span>
                        <span className="text-[var(--edition-muted)]">{t(`${calendarData?.items?.length || 0} 项`, `${calendarData?.items?.length || 0}`)}</span>
                      </a>
                    </li>
                  </ol>
                </aside>
              </section>

              {/* 三大专题栏目：宏观数据与政策 / 市场表现 / 海外公司事件与财报 */}
              {activeSections.map((sec, i) => (
                <section id={`fin-sec-${sec.key}`} key={sec.key} className="edition-section scroll-mt-4">
                  <h2 className="edition-section-title flex items-baseline gap-3 border-b border-[var(--edition-line)] pb-3 font-black">
                    <span className="font-mono text-[var(--edition-accent)]">{String(i + 1).padStart(2, "0")}</span>
                    {sec.name}
                  </h2>
                  <div className="edition-section-stories grid">
                    {(sec.items || []).map((item) => {
                      const originHref = safeUrl(item.originalUrl);
                      return (
                        <article key={item.reportKey} className="edition-story min-w-0 border-b border-[var(--edition-line)] py-6">
                          <p className="truncate text-xs text-[var(--edition-muted)]">{item.sourceName}</p>
                          <h3 className="mt-2 break-words font-bold leading-normal">
                            <Link
                              to={`/finance/news/story/${item.reportKey}`}
                              className="transition-colors hover:text-[var(--edition-accent)]"
                            >
                              {item.title}
                            </Link>
                          </h3>
                          <p className="mt-2 break-words text-[15px] leading-[1.85] text-foreground/90">{item.summary}</p>
                          <div className="mt-3 flex items-center gap-4 text-xs">
                            <Link
                              to={`/finance/news/story/${item.reportKey}`}
                              className="font-medium text-[var(--edition-accent)] hover:underline"
                            >
                              {item.bucket === "market" ? t("查看走势与详情", "View chart & details") : item.bodyMode === "full" ? t("阅读长文", "Read full article") : t("查看详情", "Details")}
                            </Link>
                            {originHref && (
                              <a
                                href={originHref}
                                rel="noreferrer"
                                target="_blank"
                                className="inline-flex items-center gap-0.5 text-[var(--edition-muted)] hover:text-[var(--edition-accent)]"
                              >
                                {t("原文", "Source")} <ArrowUpRight className="h-3 w-3" />
                              </a>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </section>
              ))}

              <section id="fin-sec-calendar" className="edition-section scroll-mt-4">
                <UpcomingEvents data={calendarData} loading={loading && !calendarData} error={null} />
              </section>

              <div className="pt-8">
                <Disclaimer />
              </div>
            </article>
          ) : null}
        </div>
      </div>
    </div>
  );
}
