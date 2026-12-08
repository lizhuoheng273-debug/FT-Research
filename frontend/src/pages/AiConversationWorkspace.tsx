import { useEffect, useRef, useState } from "react";
import { ArrowLeft, Bot, RefreshCw, Trash2 } from "lucide-react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import { AiConversation } from "@/components/ai/AiConversation";
import { ConversationRail } from "@/components/ai/ConversationRail";
import { GlassCard } from "@/components/ui/GlassCard";
import { useAiChatSession } from "@/hooks/useAiChatSession";
import { apiUrl, authHeaders } from "@/lib/api";
import { buildAiNewsStoryContext, type AiNewsStorySnapshot, type Story as AiNewsStory } from "@/lib/aiNewsStory";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";

type HotTopic = { rank?: number; title?: string; source?: string };
type WorkspaceRouteState = { from?: string; returnState?: unknown; storySnapshot?: unknown };

const sourceLabelZh: Record<"ai-news" | "ai-daily", string> = {
  "ai-news": "AI 热点资讯",
  "ai-daily": "AI 日报",
};
const sourceLabelEn: Record<"ai-news" | "ai-daily", string> = {
  "ai-news": "AI Trending News",
  "ai-daily": "AI Daily",
};

function parseSource(value: string | null): "ai-news" | "ai-daily" {
  return value === "ai-daily" ? "ai-daily" : "ai-news";
}

function readStorySnapshot(value: unknown): AiNewsStorySnapshot | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as Record<string, unknown>;
  const snapshot: AiNewsStorySnapshot = {};
  for (const key of ["title", "summary", "latest", "originalUrl"] as const) {
    if (typeof candidate[key] === "string" && candidate[key]) snapshot[key] = candidate[key].slice(0, 6_000);
  }
  return Object.keys(snapshot).length ? snapshot : undefined;
}

function hasMeaningfulStorySnapshot(snapshot?: AiNewsStorySnapshot): boolean {
  return Boolean(snapshot?.title?.trim() && (snapshot.summary?.trim() || snapshot.originalUrl?.trim()));
}

export function AiConversationWorkspace() {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { lang, isEn, t } = useI18n();
  const sourceLabel = isEn ? sourceLabelEn : sourceLabelZh;
  const source = parseSource(params.get("source"));
  const conversationId = params.get("conversationId") || undefined;
  const date = params.get("date") || "";
  const eventId = params.get("eventId") || "";
  const routeState = (location.state || {}) as WorkspaceRouteState;
  const storySnapshot = readStorySnapshot(routeState.storySnapshot);
  const initialStoryContext = eventId && storySnapshot ? buildAiNewsStoryContext({}, storySnapshot) : undefined;
  const requestVersion = useRef(0);
  const [context, setContext] = useState(initialStoryContext?.text || t("正在读取 AI 板块上下文…", "Loading AI workspace context…"));
  const [workspaceTitle, setWorkspaceTitle] = useState(initialStoryContext?.title || sourceLabel[source]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = () => {
    let cancelled = false;
    const version = ++requestVersion.current;
    setLoading(true);
    setError(null);
    if (eventId && storySnapshot) {
      const immediate = buildAiNewsStoryContext({}, storySnapshot);
      setContext(immediate.text);
      setWorkspaceTitle(immediate.title);
    } else {
      setWorkspaceTitle(sourceLabel[source]);
    }
    const read = async (path: string) => {
      const response = await fetch(apiUrl(path), { headers: authHeaders() });
      const body = await response.json();
      if (!response.ok) throw new Error(body.detail || `HTTP ${response.status}`);
      return body;
    };
    const request = source === "ai-news"
      ? eventId
        ? read(`/ai/news/stories/${encodeURIComponent(eventId)}`).then((body) => {
          const story = (body.story && typeof body.story === "object" ? body.story : body) as AiNewsStory;
          return buildAiNewsStoryContext(story, storySnapshot);
        })
        : Promise.all([read("/ai/news/hot-topics"), read("/ai/news?mode=selected&window=24h&limit=50")]).then(([hot, feed]) => {
        const topics = ((hot.items || []) as HotTopic[]).sort((a, b) => (a.rank || 0) - (b.rank || 0)).slice(0, 10);
        const items = Array.isArray(feed.items) ? feed.items : [];
        return [`来源：AI 热点资讯`, `热点：${topics.map((item) => `${item.rank || ""}. ${item.title || "未命名热点"}（${item.source || "未知来源"}）`).join("；") || "暂无"}`, `订阅资讯：${items.slice(0, 20).map((item: { title?: string; source?: string }) => `${item.title || "未命名资讯"}（${item.source || "未知来源"}）`).join("；") || "暂无"}`].join("\n");
      })
      : eventId
        ? read(`/ai/reports/items/${encodeURIComponent(eventId)}`).then((body) => {
          const item = (body.data && typeof body.data === "object" ? body.data : body) as Record<string, any>;
          const title = String(item.title || storySnapshot?.title || "AI 日报条目");
          const parts = [
            `来源：AI 日报`,
            `标题：${title}`,
            item.sourceName ? `媒体：${item.sourceName}` : "",
            item.publishedAt ? `发布时间：${item.publishedAt}` : "",
            item.digest ? `摘要：${item.digest}` : storySnapshot?.summary ? `摘要：${storySnapshot.summary}` : "",
            item.reason ? `入选理由：${item.reason}` : "",
            item.bodyMarkdown ? `正文节选：\n${String(item.bodyMarkdown).slice(0, 2600)}` : "",
            item.originalUrl ? `原文链接：${item.originalUrl}` : storySnapshot?.originalUrl ? `原文链接：${storySnapshot.originalUrl}` : "",
          ].filter(Boolean);
          return { title, text: parts.join("\n") };
        })
        : Promise.resolve(`来源：AI 日报${date ? `\n日期：${date}` : ""}\n当前会话从 AI 日报入口进入，具体报告内容按问题读取。`);
    request.then((value) => {
      if (cancelled || version !== requestVersion.current) return;
      if (typeof value === "string") setContext(value);
      else {
        setContext(value.text);
        setWorkspaceTitle(value.title);
      }
    }).catch((reason) => {
      if (!cancelled && version === requestVersion.current) {
        if (!eventId || !storySnapshot) setContext(t(`来源：${sourceLabel[source]}\n上下文暂不可用。`, `Source: ${sourceLabel[source]}\nContext unavailable.`));
        setError(reason instanceof Error ? reason.message : t("上下文暂不可用", "Context unavailable"));
      }
    }).finally(() => { if (!cancelled && version === requestVersion.current) setLoading(false); });
    return () => { cancelled = true; };
  };

  useEffect(() => load(), [source, date, eventId, lang]);

  const conversationKey = source === "ai-news"
    ? `ai:ai-news:${eventId || "latest"}`
    : eventId
      ? `ai:ai-daily:${eventId}`
      : `ai:${source}:${date || "latest"}`;
  const fallbackContextReady = Boolean(eventId && hasMeaningfulStorySnapshot(storySnapshot));
  const session = useAiChatSession({ conversationKey, conversationId, context, contextReady: fallbackContextReady || (!loading && !error), analysisScope: "general", source: { type: source, ...(eventId ? { eventId } : {}), date } });
  const stateFrom = routeState.from;
  const returnTo = () => navigate(
    stateFrom || (source === "ai-daily" ? "/ai/daily" : "/ai/news"),
    routeState.returnState === undefined ? { replace: true } : { replace: true, state: routeState.returnState },
  );
  const startNew = () => {
    session.clearChat();
    const next = new URLSearchParams(params);
    next.delete("conversationId");
    const nextState: WorkspaceRouteState = {
      ...(typeof routeState.from === "string" ? { from: routeState.from } : {}),
      ...(routeState.returnState === undefined ? {} : { returnState: routeState.returnState }),
      ...(storySnapshot ? { storySnapshot } : {}),
    };
    navigate(`/ai/conversations?${next}`, Object.keys(nextState).length ? { state: nextState } : undefined);
  };
  const suggestions = source === "ai-news"
    ? (isEn
      ? ["What are the top 3 AI stories today?", "What shared trends connect these topics?", "Which claims still need independent verification?"]
      : ["今天最重要的三件事是什么", "这些热点有哪些共同趋势", "哪些信息还需要进一步核实"])
    : (isEn
      ? ["Summarize this AI Daily edition", "What are the most important themes in this issue?", "List key open questions worth verifying"]
      : ["总结本期 AI 日报", "本期最值得关注的主题是什么", "列出需要继续验证的问题"]);

  return <div className="flex h-[calc(100dvh-1.5rem)] flex-col overflow-hidden">
    <GlassCard glow className="mb-3 shrink-0 p-4"><div className="grid grid-cols-[auto_1fr_auto] items-center gap-3"><button type="button" onClick={returnTo} className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 px-3 py-2 text-xs text-muted-foreground hover:text-foreground"><ArrowLeft className="h-4 w-4" /><span className="hidden sm:inline">{t("返回", "Back")}</span></button><div className="min-w-0 text-center"><p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-primary">AI CONVERSATION WORKSPACE</p><h1 className="truncate text-lg font-bold sm:text-xl">{workspaceTitle}</h1><p className="text-xs text-muted-foreground">{t("来源", "Source")} {source}{loading ? t(" · 读取上下文…", " · Loading context…") : error ? t(" · 数据缺失", " · Missing data") : ""}</p></div><div className="flex items-center justify-end gap-2"><span className={cn("hidden text-[10px] sm:block", error ? "text-warning" : "text-success")}>{error ? t("上下文异常", "Context error") : t("AI 对话", "AI Chat")}</span>{session.messages.length > 0 && <button type="button" onClick={startNew} aria-label={t("清空对话", "Clear chat")} title={t("清空对话", "Clear chat")} className="rounded-lg border border-border/70 p-2 text-muted-foreground hover:text-destructive"><Trash2 className="h-4 w-4" /></button>}<button type="button" onClick={load} disabled={loading} aria-label={t("刷新上下文", "Refresh context")} title={t("刷新上下文", "Refresh context")} className="rounded-lg border border-border/70 p-2 text-muted-foreground hover:text-primary disabled:opacity-50"><RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} /></button></div></div></GlassCard>
    <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[15rem_minmax(0,1fr)]"><ConversationRail activeId={session.conversationId || conversationId} onNew={startNew} /><GlassCard className="flex min-h-0 min-w-0 flex-col overflow-hidden p-0"><div className="flex items-center gap-2 border-b border-border/60 px-4 py-3 text-xs text-muted-foreground"><Bot className="h-4 w-4 text-primary" /><span>{t("AI 流式对话", "Streaming AI Chat")}</span><span className="ml-auto rounded-full bg-primary/10 px-2 py-0.5 text-primary">{t("AI 对话记录", "Saved History")}</span></div><AiConversation session={session} mode="workspace" placeholder={t("针对 AI 热点或日报提出一个具体问题…", "Ask a specific question about AI news or reports…")} suggestions={suggestions} /></GlassCard></div>
  </div>;
}
