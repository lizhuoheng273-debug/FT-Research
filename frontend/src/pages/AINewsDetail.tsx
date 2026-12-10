import { useEffect, useMemo, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { ArrowLeft, ExternalLink, Heart, RefreshCw } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { PageHeader } from "@/components/ui/PageHeader";
import { GlassCard } from "@/components/ui/GlassCard";
import { AskAiButton } from "@/components/ui/AskAiButton";
import { loadAiNewsStory, takePrefetchedAiNewsStory } from "@/lib/aiNewsStory";
import { formatFullLocalTime, formatReadableTime } from "@/lib/dateFormat";
import { storageGet, storageSet } from "@/lib/storage";
import { useI18n } from "@/lib/i18n";
import { isTranslationPending } from "@/lib/pageCache";

interface Report { id?: string; title?: string; summary?: string; source?: { name?: string } | string; publishedAt?: string; links?: { original?: string; aihot?: string } }
interface Fallback extends Report { reason?: string; category?: string; score?: number }
interface Story { title?: string; digest?: string; latest?: string; score?: number; tags?: string[]; category?: string; sourceCount?: number; reportCount?: number; firstReportAt?: string; latestAt?: string; links?: { aihot?: string; original?: string }; reports?: Report[]; storyline?: Array<{ publicId?: string; title?: string; relation?: string; links?: { aihot?: string } }> }
interface LoadState { storyId?: string; reloadKey: number; loading: boolean; failed: boolean }
interface StoryState { storyId: string; story: Story }

const sourceName = (source?: Report["source"]) => typeof source === "string" ? source : source?.name;

export function AINewsDetail() {
  const { storyId } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const { lang, t } = useI18n();
  const fallback = (location.state as { fallback?: Fallback } | null)?.fallback;
  const [storyState, setStoryState] = useState<StoryState | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [loadState, setLoadState] = useState<LoadState>({ storyId, reloadKey: 0, loading: true, failed: false });
  const [favoriteState, setFavoriteState] = useState(() => ({ storyId, value: storageGet(`ft-story-star:${storyId}`) === "1" }));

  useEffect(() => {
    if (!storyId) {
      setLoadState({ storyId, reloadKey, loading: false, failed: true });
      return;
    }

    const controller = new AbortController();
    let active = true;
    let pollTimer: number | undefined;
    let pollCount = 0;
    setLoadState({ storyId, reloadKey, loading: true, failed: false });
    const storyPath = `/ai/news/stories/${encodeURIComponent(storyId)}`;

    const pollIfPending = () => {
      if (!active || lang !== "en" || pollCount >= 4 || !isTranslationPending(storyPath)) return;
      pollCount += 1;
      pollTimer = window.setTimeout(() => {
        if (!active) return;
        void loadAiNewsStory(storyId, { signal: controller.signal, retries: 1, lang })
          .then((fresh) => {
            if (!active) return;
            setStoryState({ storyId, story: fresh as Story });
            pollIfPending();
          })
          .catch(() => undefined);
      }, 3500);
    };

    const prefetched = takePrefetchedAiNewsStory(storyId);
    const request = prefetched ?? loadAiNewsStory(storyId, { signal: controller.signal, retries: 2 });
    void request
      .then((loadedStory) => {
        if (active) {
          setStoryState({ storyId, story: loadedStory as Story });
          pollIfPending();
        }
      })
      .catch((loadError: unknown) => {
        if (!active || (loadError instanceof Error && loadError.name === "AbortError")) return;
        setLoadState({ storyId, reloadKey, loading: false, failed: true });
      })
      .finally(() => {
        if (active) {
          setLoadState((current) => current.storyId === storyId && current.reloadKey === reloadKey
            ? { ...current, loading: false }
            : current);
        }
      });

    return () => {
      active = false;
      window.clearTimeout(pollTimer);
      controller.abort();
    };
  }, [storyId, reloadKey, lang]);

  const matchingLoadState = loadState.storyId === storyId && loadState.reloadKey === reloadKey;
  const loading = !matchingLoadState || loadState.loading;
  const error = matchingLoadState && !loadState.loading && loadState.failed;
  const story = storyState && storyState.storyId === storyId ? storyState.story : null;
  const favorite = favoriteState.storyId === storyId ? favoriteState.value : storageGet(`ft-story-star:${storyId}`) === "1";
  const title = story?.title || fallback?.title || t("AI 热点事件", "AI Trending Story");
  const digest = story?.digest || fallback?.summary || "";
  const tags = story?.tags || (story?.category || fallback?.category ? [story?.category || fallback?.category || "AI"] : ["AI"]);
  const originalLink = story?.links?.original || fallback?.links?.original || story?.reports?.find((report) => report.links?.original)?.links?.original;
  const context = useMemo(() => `${title}\n${digest}\n${story?.latest || ""}`, [title, digest, story?.latest]);
  const retry = () => setReloadKey((current) => current + 1);
  const toggleFavorite = () => {
    const next = !favorite;
    setFavoriteState({ storyId, value: next });
    if (storyId) storageSet(`ft-story-star:${storyId}`, next ? "1" : "0");
  };

  return <div>
    <PageHeader title={t("热点详情", "Story Details")} subtitle={t("AI HOT 精选事件 · FT-Research", "AI HOT Featured Story · FT-Research")} actions={<button onClick={() => navigate(-1)} className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm"><ArrowLeft className="h-4 w-4" />{t("返回", "Back")}</button>} />
    {error && fallback && <p role="status" className="mb-3 rounded-lg border border-warning/30 bg-warning/5 p-3 text-sm text-muted-foreground">{t("完整详情暂时未加载成功。", "Full details could not be loaded.")}<button onClick={retry} className="ml-2 text-primary hover:underline"><RefreshCw className="mr-1 inline h-3.5 w-3.5" />{t("重新加载", "Retry")}</button>{originalLink && <a href={originalLink} target="_blank" rel="noreferrer" className="ml-3 inline-flex items-center gap-1 text-primary hover:underline">{t("查看原文", "Source")} <ExternalLink className="h-3.5 w-3.5" /></a>}</p>}
    <article>
      <div className="mb-4 flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><span className="rounded-full bg-primary/15 px-2.5 py-1 text-primary">{t("精选", "Featured")}</span><span className="rounded-full bg-primary/15 px-2.5 py-1 text-primary">{t("AI 热点", "AI Trending")}</span>{(story?.score ?? fallback?.score) != null && <span className="rounded-full bg-primary/15 px-2.5 py-1 text-primary">{t("AI 评分", "AI Score")} {story?.score ?? fallback?.score}/100</span>}{story?.sourceCount && <span>{t(`${story.sourceCount} 个来源`, `${story.sourceCount} sources`)}</span>}<button onClick={toggleFavorite} className="ml-auto inline-flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 hover:text-primary"><Heart className={`h-3.5 w-3.5 ${favorite ? "fill-primary text-primary" : ""}`} />{favorite ? t("已收藏", "Saved") : t("收藏", "Save")}</button></div>
      <GlassCard className="mb-4"><h1 className="text-2xl font-bold leading-tight">{title}</h1><div className="mt-3 flex flex-wrap items-center gap-2 text-sm text-muted-foreground"><span>{sourceName(story?.reports?.[0]?.source) || sourceName(fallback?.source) || "AI HOT"}</span><span>·</span><span title={formatFullLocalTime(story?.latestAt || fallback?.publishedAt, lang)}>{formatReadableTime(story?.latestAt || fallback?.publishedAt, lang)}</span>{originalLink && <a href={originalLink} target="_blank" rel="noreferrer" className="ml-auto inline-flex items-center gap-1 text-primary hover:underline">{t("查看原文", "Source")} <ExternalLink className="h-3.5 w-3.5" /></a>}{story?.links?.aihot && <a href={story.links.aihot} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">{t("打开 AI HOT", "Open on AI HOT")} <ExternalLink className="h-3.5 w-3.5" /></a>}</div></GlassCard>
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_280px]">
        <GlassCard><h2 className="mb-2 text-base font-semibold">{t("AI 导读", "AI Brief")}</h2>{!digest && loading ? <div aria-label={t("AI 导读加载中", "Loading AI brief")} className="space-y-2 animate-pulse"><div className="h-4 w-full rounded bg-muted/60" /><div className="h-4 w-5/6 rounded bg-muted/60" /><div className="h-4 w-2/3 rounded bg-muted/60" /></div> : digest ? <div className="prose prose-sm max-w-none dark:prose-invert"><ReactMarkdown remarkPlugins={[remarkGfm]}>{digest}</ReactMarkdown></div> : null}{story?.latest && <div className="mt-4 rounded-lg border border-primary/20 bg-primary/5 p-3 text-sm"><b>{t("最新进展：", "Latest: ")}</b>{story.latest}</div>}<div className="mt-5 border-t border-border/50 pt-4"><AskAiButton context={context} workspaceSource="ai-news" workspaceEventId={storyId} workspaceSnapshot={{ title, summary: digest, latest: story?.latest, originalUrl: originalLink }} workspaceReturnState={location.state as Record<string, unknown> | null} label={t("AI 摘要与追问", "Ask AI")} suggestions={lang === "en" ? ["What is the most significant impact of this story?", "Walk me through the timeline of this event."] : ["这件事最值得关注的影响是什么？", "帮我梳理这件事的时间线"]} /></div></GlassCard>
        <aside className="space-y-4">{fallback?.reason && <GlassCard><h2 className="mb-2 text-sm font-semibold">{t("推荐理由", "Why It Matters")}</h2><p className="text-sm leading-relaxed text-muted-foreground">{fallback.reason}</p></GlassCard>}{tags.length > 0 && <GlassCard><h2 className="mb-2 text-sm font-semibold">{t("标签", "Tags")}</h2><div className="flex flex-wrap gap-2">{tags.map((tag) => <span key={tag} className="rounded-full bg-muted/50 px-2.5 py-1 text-xs text-muted-foreground">#{tag}</span>)}</div></GlassCard>}<GlassCard><h2 className="mb-2 text-sm font-semibold">{t("报道概览", "Coverage Overview")}</h2><div className="space-y-2 text-sm text-muted-foreground"><p>{t("报道数：", "Reports: ")}{story?.reportCount ?? story?.reports?.length ?? "—"}</p><p>{t("首次报道：", "First reported: ")}{formatReadableTime(story?.firstReportAt, lang, "—")}</p><p>{t("最近更新：", "Last updated: ")}{formatReadableTime(story?.latestAt, lang, "—")}</p></div></GlassCard></aside>
      </div>
      {error && !fallback && <div role="alert"><GlassCard className="mt-4"><p className="text-sm text-muted-foreground">{t("完整详情暂时未加载成功。", "Full details could not be loaded.")}</p><div className="mt-3 flex flex-wrap items-center gap-3"><button onClick={retry} className="inline-flex items-center gap-1 text-primary hover:underline"><RefreshCw className="h-3.5 w-3.5" />{t("重新加载", "Retry")}</button>{originalLink && <a href={originalLink} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline">{t("查看原文", "Source")} <ExternalLink className="h-3.5 w-3.5" /></a>}</div></GlassCard></div>}
      <div className="mt-4 space-y-3"><h2 className="text-lg font-semibold">{t("报道时间线", "Coverage Timeline")}</h2>{story?.reports?.map((report, index) => <GlassCard key={report.id || index}><div className="flex items-start justify-between gap-3"><div><h3 className="font-medium">{report.title}</h3><p className="mt-1 text-sm leading-relaxed text-muted-foreground">{report.summary || t("暂无摘要", "No summary available")}</p><p className="mt-2 text-xs text-muted-foreground/70" title={formatFullLocalTime(report.publishedAt, lang)}>{typeof report.source === "string" ? report.source : report.source?.name}{report.publishedAt ? ` · ${formatReadableTime(report.publishedAt, lang)}` : ""}</p></div>{report.links?.original && <a href={report.links.original} target="_blank" rel="noreferrer" className="shrink-0 text-xs text-primary hover:underline">{t("原文", "Source")}</a>}</div></GlassCard>)}{loading && !story?.reports?.length && <div aria-label={t("报道时间线加载中", "Loading coverage timeline")} className="space-y-3 animate-pulse"><div className="h-24 rounded-xl bg-muted/50" /><div className="h-24 rounded-xl bg-muted/50" /></div>}</div>
    </article>
  </div>;
}
