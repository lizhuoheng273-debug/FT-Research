import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { RefreshCw } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { AskAiButton } from "@/components/ui/AskAiButton";
import { AIHotFeed, type HotFeedItem, type HotFeedTopic } from "@/components/ai/AIHotFeed";
import { AISubscriptionFeed } from "@/components/ai/AISubscriptionFeed";
import { apiUrl, authHeaders } from "@/lib/api";
import { filterRssSourcesForSubscriptions, readRssSubscriptionState, removeRssSourcesById, type RssSource, type RssSubscriptionState } from "@/lib/rssSubscriptions";
import { createRssRefresher, type RssRefreshResult } from "@/lib/rssRefresh";
import { findStoryFallback, prefetchAiNewsStory, storyPublicId } from "@/lib/aiNewsStory";
import { useI18n } from "@/lib/i18n";
import { clearPageCache, getPageCache, setPageCache } from "@/lib/pageCache";

const attemptAt = (source: RssSource) => source.lastAttemptAt || source.lastSuccessAt || "";
const mergeRssSource = (current: RssSource[], incoming: RssSource) => [
  ...current.filter((item) => item.id !== incoming.id),
  ...(current.some((item) => item.id === incoming.id && attemptAt(item) > attemptAt(incoming)) ? current.filter((item) => item.id === incoming.id) : [incoming]),
];

const mergeRssSources = (current: RssSource[], incoming: RssSource[]) => incoming.map((source) => {
  const existing = current.find((item) => item.id === source.id);
  return existing && attemptAt(existing) > attemptAt(source) ? existing : source;
});

export function AINews() {
  const navigate = useNavigate();
  const { lang, t } = useI18n();
  const [topics, setTopics] = useState<HotFeedTopic[]>([]);
  const [items, setItems] = useState<HotFeedItem[]>([]);
  const [stale, setStale] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [rssSources, setRssSources] = useState<RssSource[]>([]);
  const [rssLoading, setRssLoading] = useState(true);
  const [rssError, setRssError] = useState<string | null>(null);
  const [rssBulkRefreshing, setRssBulkRefreshing] = useState(false);
  const [refreshingIds, setRefreshingIds] = useState<string[]>([]);
  const [refreshMessages, setRefreshMessages] = useState<Record<string, string>>({});
  const activeLoad = useRef<AbortController | null>(null);
  const rssRefresher = useRef<ReturnType<typeof createRssRefresher> | null>(null);
  const rssSubscriptionState = useRef<RssSubscriptionState>(readRssSubscriptionState());
  const mounted = useRef(true);

  const load = async (subscriptionStateOverride?: RssSubscriptionState) => {
    activeLoad.current?.abort();
    const controller = new AbortController();
    activeLoad.current = controller;
    const isCurrent = () => activeLoad.current === controller;
    const timeout = setTimeout(() => controller.abort(), 30000);
    controller.signal.addEventListener("abort", () => clearTimeout(timeout), { once: true });
    const headers = authHeaders();
    const read = async (path: string) => {
      const response = await fetch(apiUrl(path), { headers, signal: controller.signal, credentials: "include" });
      const body = await response.json();
      if (!response.ok) throw new Error(body.detail || `HTTP ${response.status}`);
      return { body, pending: response.headers?.get?.("X-FT-Translation-Pending") === "1" };
    };
    const message = (error: unknown, fallback: string) => controller.signal.aborted
      ? t("请求超时，请刷新重试。", "Request timed out. Please refresh and try again.") : error instanceof Error ? error.message : fallback;
    const hotCacheKey = "ai-news:hot";
    const rssCacheKey = "ai-news:rss";
    const cachedHot = subscriptionStateOverride ? null : getPageCache<{ topics: HotFeedTopic[]; items: HotFeedItem[]; stale: boolean }>(hotCacheKey, 90_000, lang);
    const cachedRss = subscriptionStateOverride ? null : getPageCache<{ sources: RssSource[]; refreshing: boolean }>(rssCacheKey, 90_000, lang);
    if (cachedHot) {
      setTopics(cachedHot.data.topics);
      setItems(cachedHot.data.items);
      setStale(cachedHot.data.stale);
      setLoading(false);
    } else {
      setLoading(true);
    }
    if (cachedRss) {
      const filteredCached = filterRssSourcesForSubscriptions(cachedRss.data.sources, rssSubscriptionState.current);
      setRssSources(filteredCached);
      setRssBulkRefreshing(cachedRss.data.refreshing);
      setRssLoading(false);
    } else {
      setRssLoading(true);
    }
    setError(null);
    setRssError(null);
    const loadHot = async (pollAttempt = 0) => {
      if (pollAttempt === 0 && cachedHot?.fresh) return;
      try {
        const [hotRes, feedRes] = await Promise.all([
          read("/ai/news/hot-topics"),
          read("/ai/news?mode=selected&window=24h&limit=50"),
        ]);
        if (!isCurrent()) return;
        const hot = hotRes.body;
        const feed = feedRes.body;
        const hotPending = hotRes.pending || feedRes.pending;
        const nextTopics = (hot.items || []).sort((a: HotFeedTopic, b: HotFeedTopic) => a.rank - b.rank).slice(0, 10);
        const nextItems = feed.items || [];
        const nextStale = Boolean(hot.stale || feed.stale);
        setTopics(nextTopics);
        setItems(nextItems);
        setStale(nextStale);
        if (!hotPending) {
          setPageCache(hotCacheKey, { topics: nextTopics, items: nextItems, stale: nextStale }, lang);
        } else if (lang === "en" && pollAttempt < 8) {
          window.setTimeout(() => {
            if (!mounted.current || !isCurrent() || controller.signal.aborted) return;
            void loadHot(pollAttempt + 1);
          }, 3000);
        }
      } catch (e) { if (isCurrent() && !cachedHot && pollAttempt === 0) setError(message(e, t("AI 热点资讯加载失败", "Failed to load AI trending news"))); }
      finally { if (isCurrent() && pollAttempt === 0) setLoading(false); }
    };
    const loadRss = async (pollAttempt = 0) => {
      if (pollAttempt === 0 && cachedRss?.fresh) return;
      try {
        const customUrls = (subscriptionStateOverride ?? rssSubscriptionState.current).custom.map((source) => `urls=${encodeURIComponent(source.url)}`).join("&");
        const rssPath = `/ai/rss/sources${customUrls ? `?${customUrls}` : ""}`;
        const response = await fetch(apiUrl(rssPath), { headers: pollAttempt === 0 ? headers : authHeaders(), signal: controller.signal, credentials: "include" });
        const rssBody = await response.json();
        if (!response.ok) throw new Error(rssBody.detail || `HTTP ${response.status}`);
        const rssPending = response.headers?.get?.("X-FT-Translation-Pending") === "1";
        if (isCurrent()) {
          const allSources = (rssBody.sources || []) as RssSource[];
          const incoming = filterRssSourcesForSubscriptions(allSources, rssSubscriptionState.current);
          setRssSources((current) => mergeRssSources(current, incoming));
          setRssBulkRefreshing(Boolean(rssBody.refreshing));
          if (!rssPending) {
            setPageCache(rssCacheKey, { sources: allSources, refreshing: Boolean(rssBody.refreshing) }, lang);
          } else if (lang === "en" && pollAttempt < 8) {
            window.setTimeout(() => {
              if (!mounted.current || !isCurrent() || controller.signal.aborted) return;
              void loadRss(pollAttempt + 1);
            }, 3000);
          }
        }
      } catch (e) { if (isCurrent() && !cachedRss && pollAttempt === 0) setRssError(message(e, t("媒体订阅暂不可用", "Media subscriptions are temporarily unavailable"))); }
      finally { if (isCurrent() && pollAttempt === 0) setRssLoading(false); }
    };
    try { await Promise.allSettled([loadHot(), loadRss()]); }
    finally { clearTimeout(timeout); }
  };
  useEffect(() => {
    mounted.current = true;
    rssRefresher.current = createRssRefresher(async (source, signal) => {
      const custom = rssSubscriptionState.current.custom.find((item) => item.id === source.id);
      const response = await fetch(apiUrl("/ai/rss/refresh"), {
        method: "POST", headers: { ...authHeaders(), "Content-Type": "application/json" }, signal,
        body: JSON.stringify(custom ? { sourceId: source.id, url: custom.url } : { sourceId: source.id }),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.detail || `HTTP ${response.status}`);
      const result: RssRefreshResult = {
        source: body.source as RssSource,
        outcome: body.outcome as RssRefreshResult["outcome"],
        addedCount: Number(body.addedCount ?? 0),
      };
      if (body.retryAfter !== undefined) result.retryAfter = Number(body.retryAfter);
      return result;
    }, (result) => {
      if (!mounted.current) return;
      if (filterRssSourcesForSubscriptions([result.source], rssSubscriptionState.current).length === 0) return;
      const message = result.outcome === "updated"
        ? t(`已更新，共新增 ${result.addedCount} 条`, `Updated · ${result.addedCount} new`)
        : result.outcome === "current"
          ? (result.source.staleReason === "content_old"
            ? t("源站暂未提供更新的文章", "No newer articles from upstream yet")
            : t("已是最新内容", "Already up to date"))
          : t("更新未完成，当前显示最近一次成功内容", "Refresh incomplete — showing last successful snapshot");
      setRssSources((current) => mergeRssSource(current, result.source));
      setRefreshMessages((current) => ({ ...current, [result.source.id]: message }));
    });
    void load();
    return () => {
      mounted.current = false;
      rssRefresher.current?.dispose();
      rssRefresher.current = null;
      const controller = activeLoad.current;
      activeLoad.current = null;
      controller?.abort();
    };
  }, [lang]);

  useEffect(() => {
    if (!rssBulkRefreshing) return;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const customUrls = rssSubscriptionState.current.custom.map((source) => `urls=${encodeURIComponent(source.url)}`).join("&");
        const response = await fetch(apiUrl(`/ai/rss/sources${customUrls ? `?${customUrls}` : ""}`), { headers: authHeaders(), signal: controller.signal });
        const rssBody = await response.json();
        if (!response.ok) throw new Error(bodyOrStatus(rssBody, response.status));
        if (!mounted.current) return;
        const incoming = filterRssSourcesForSubscriptions((rssBody.sources || []) as RssSource[], rssSubscriptionState.current);
        setRssSources((current) => mergeRssSources(current, incoming));
        setRssBulkRefreshing(Boolean(rssBody.refreshing));
      } catch (error) {
        if (!controller.signal.aborted && mounted.current) setRssError(error instanceof Error ? error.message : t("RSS 状态更新失败", "Failed to check RSS refresh status"));
      }
    };
    const timer = window.setInterval(() => void poll(), 2000);
    return () => { window.clearInterval(timer); controller.abort(); };
  }, [rssBulkRefreshing, lang]);

  const bodyOrStatus = (body: any, status: number) => body?.detail || `HTTP ${status}`;

  const refreshAll = async () => {
    if (loading || rssLoading || rssBulkRefreshing) return;
    clearPageCache("ai-news:");
    setRssBulkRefreshing(true);
    setRssError(null);
    try {
      const response = await fetch(apiUrl("/ai/rss/refresh-all"), { method:"POST", headers:authHeaders("POST") });
      const body = await response.json();
      if (!response.ok) throw new Error(body.detail || `HTTP ${response.status}`);
      setRssBulkRefreshing(Boolean(body.refreshing));
      await load();
    } catch (error) {
      setRssBulkRefreshing(false);
      setRssError(error instanceof Error ? error.message : t("RSS 批量刷新失败", "Bulk RSS refresh failed"));
    }
  };

  const refreshSource = async (source: RssSource) => {
    const refresher = rssRefresher.current;
    if (!refresher || refresher.isRefreshing(source.id)) return;
    setRefreshingIds((current) => [...current, source.id]);
    setRefreshMessages((current) => ({ ...current, [source.id]: t("正在检查更新…", "Checking for updates…") }));
    try {
      await refresher.refresh(source);
    } catch (error) {
      if (mounted.current && filterRssSourcesForSubscriptions([source], rssSubscriptionState.current).length > 0) setRefreshMessages((current) => ({ ...current, [source.id]: error instanceof Error && /仅管理员|admin/i.test(error.message) ? t("自定义订阅仅管理员可手动刷新。", "Only admins can manually refresh custom feeds.") : error instanceof Error && /timeout/i.test(error.message) ? t("刷新超时，请稍后重试。", "Refresh timed out. Please try again.") : t("刷新失败，请稍后重试。", "Refresh failed. Please try again.") }));
    } finally {
      if (mounted.current) setRefreshingIds((current) => current.filter((id) => id !== source.id));
    }
  };

  const itemById = useMemo(() => new Map(items.map((item) => [item.id, item])), [items]);
  const context = topics.map((topic) => `${topic.rank}. ${topic.title} (${topic.source || t("未知来源", "Unknown source")})`).join("\n");
  const fallbackFor = (topic: HotFeedTopic, item?: HotFeedItem) => findStoryFallback(topic, items) || item;
  const prefetchStory = (topic: HotFeedTopic, item?: HotFeedItem) => {
    const fallback = fallbackFor(topic, item);
    void prefetchAiNewsStory(storyPublicId(topic, fallback)).catch(() => undefined);
  };
  const openStory = (topic: HotFeedTopic, item?: HotFeedItem) => {
    const fallback = fallbackFor(topic, item);
    const id = storyPublicId(topic, fallback);
    return navigate(`/ai/news/story/${id}`, {
    state: { fallback: { title: fallback?.title || topic.title, summary: fallback?.summary || topic.summary, reason: fallback?.reason || topic.reason, category: fallback?.category || topic.category, score: fallback?.score ?? topic.score, source: fallback?.source || topic.source, publishedAt: fallback?.publishedAt || topic.latestAt, links: { original: fallback?.links?.original || fallback?.originalUrl || topic.links?.original, story: topic.links?.story || fallback?.links?.story } } },
    });
  };

  return <div>
    <PageHeader title={t("AI 热点资讯", "AI Trending News")} subtitle={t("先看热点榜，再阅读我订阅的科技媒体", "Start with trending AI topics, then browse subscribed tech media")} actions={<div className="flex items-center gap-2"><AskAiButton context={context || t("暂无 AI 热点资讯", "No AI trending news yet")} workspaceSource="ai-news" label={t("AI 摘要与追问", "Ask AI")} suggestions={lang === "en" ? ["What are the top 3 AI stories today?", "What common trends connect these topics?"] : ["今天最重要的三件事是什么？", "这些热点有哪些共同趋势？"]} /><button type="button" onClick={() => void refreshAll()} disabled={loading || rssLoading || rssBulkRefreshing} aria-busy={loading || rssLoading || rssBulkRefreshing} aria-label={loading || rssLoading || rssBulkRefreshing ? t("正在刷新 AI 热点资讯及全部 RSS", "Refreshing AI news and all RSS feeds") : t("刷新 AI 热点资讯及全部 RSS", "Refresh AI news and all RSS feeds")} className="rounded-lg border border-border px-3 py-1.5 text-sm disabled:opacity-50"><RefreshCw className={`mr-1 inline h-4 w-4 ${(loading || rssLoading || rssBulkRefreshing) ? "animate-spin" : ""}`} />{loading || rssLoading || rssBulkRefreshing ? t("刷新中…", "Refreshing…") : t("刷新", "Refresh")}</button></div>} />
    {stale && <p className="mb-3 rounded-lg border border-warning/30 bg-warning/5 p-3 text-xs text-muted-foreground">{t("AI HOT 暂时不可用，当前显示本地缓存。", "AI HOT is temporarily unavailable. Showing cached snapshot.")}</p>}
    {error && <p className="mb-3 rounded-lg border border-destructive/30 p-3 text-sm text-destructive">{error}</p>}
    <AIHotFeed topics={topics} items={items} loading={loading} onOpenStory={openStory} onPrefetchStory={prefetchStory} showEvents={false} />
    <AISubscriptionFeed sources={rssSources} loading={rssLoading} error={rssError} bulkRefreshing={rssBulkRefreshing} refreshingIds={refreshingIds} refreshMessages={refreshMessages} onRefreshSource={refreshSource} onSourcesChanged={(source, state) => { rssSubscriptionState.current = state; setRssSources((current) => mergeRssSource(current, source)); }} onSubscriptionSourcesChanged={(state, change) => { rssSubscriptionState.current = state; const removedSourceIds = change?.removedSourceIds || []; if (removedSourceIds.length > 0) { rssRefresher.current?.invalidate(removedSourceIds); setRssSources((current) => removeRssSourcesById(current, removedSourceIds)); setRefreshMessages((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !removedSourceIds.includes(id)))); setRefreshingIds((current) => current.filter((id) => !removedSourceIds.includes(id))); } void load(state); }} />
    {!loading && topics.length === 0 && <p className="mt-4 text-sm text-muted-foreground">{t("暂无热点资讯。", "No trending AI stories right now.")}</p>}
    {itemById.size === 0 && !loading && topics.length > 0 && <p className="mt-2 text-xs text-muted-foreground">{t("部分事件暂未返回摘要，将在详情页补充。", "Some topics do not have inline summaries yet and will load on the detail page.")}</p>}
  </div>;
}
