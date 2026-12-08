import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Bot, RefreshCw, Trash2 } from "lucide-react";
import { useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { AiConversation } from "@/components/ai/AiConversation";
import { ConversationRail } from "@/components/ai/ConversationRail";
import { GlassCard } from "@/components/ui/GlassCard";
import { useAiChatSession } from "@/hooks/useAiChatSession";
import { api, type AiStatus, type FinancialCalendarResponse, type FinancialDailyEdition, type FinancialHotRankItem, type FinancialNewsItem, type FinancialReportDetail, type FinancialTrackedEvent, type MarketReview, type Quote } from "@/lib/api";
import { buildFinanceAiKey, type FinanceAiSource } from "@/lib/financeAi";
import { useI18n } from "@/lib/i18n";
import { loadWatch } from "@/lib/watchlist";
import { cn } from "@/lib/utils";

const SOURCES: FinanceAiSource[] = ["review", "news", "watchlist", "index", "stock", "stock-panel", "news-story", "news-event"];
const suggestionsZh: Record<FinanceAiSource, string[]> = {
  review: ["今天盘面最重要的矛盾是什么", "指数和宽度是否背离", "列出明天需要验证的信号"],
  news: ["今天金融日报最重要的主线是什么", "这些资讯如何影响相关市场", "哪些结论还需要官方数据核实"],
  watchlist: ["帮我按风险分组自选股", "哪些数据最值得补充", "列出逐只验证清单"],
  index: ["这段指数走势如何", "成交量和波动有什么信息", "列出需要验证的因素"],
  stock: ["先帮我建立这只股票的研究框架", "当前估值需要重点验证什么", "列出可能证伪投资逻辑的风险"],
  "stock-panel": ["总结当前分类的关键变化", "有哪些风险点", "给我一份验证清单"],
  "news-story": ["这件事为什么重要", "按时间梳理同事件后续报道", "涉及哪些行业和公司"],
  "news-event": ["按时间梳理这件事的关键转折点", "哪些信息已兑现、哪些还在观察期", "后续需要盯紧哪些官方日程或数据"],
};
const suggestionsEn: Record<FinanceAiSource, string[]> = {
  review: ["What is the key tension in today's market?", "Are indices diverging from market breadth?", "List signals to watch tomorrow"],
  news: ["What are the main themes in today's Financial Daily?", "How might these stories impact markets?", "Which claims still need official data confirmation?"],
  watchlist: ["Group my watchlist by risk profile", "What missing data should I check next?", "Create a stock-by-stock verification checklist"],
  index: ["How does this index trend look?", "What do volume and volatility signal?", "List factors to verify next"],
  stock: ["Build a research framework for this stock", "What needs verification in current valuation?", "List key thesis-breaking risks"],
  "stock-panel": ["Summarize the key changes in this tab", "What are the main risk points?", "Give me a verification checklist"],
  "news-story": ["Why does this story matter?", "Walk through the follow-up coverage timeline", "Which industries and companies are exposed?"],
  "news-event": ["Outline the turning points of this event", "What is confirmed vs still unfolding?", "Which upcoming data releases or events matter most?"],
};

function parseSource(value: string | null): FinanceAiSource {
  return SOURCES.includes(value as FinanceAiSource) ? value as FinanceAiSource : "news";
}

function scopeFor(source: FinanceAiSource): "market" | "index" | "sector" | "stock" | "general" {
  if (source === "review") return "market";
  if (source === "index") return "index";
  if (source === "stock" || source === "stock-panel") return "stock";
  return "general";
}

function safeText(value: unknown, limit = 3600): string {
  const text = typeof value === "string" ? value : String(value ?? "数据缺失");
  return text.length > limit ? `${text.slice(0, limit)}…` : text;
}

function formatQuote(quote: Quote | undefined, code: string): string {
  return quote ? `${quote.name}（${code}）：现价 ${quote.price}，涨跌 ${quote.change_pct > 0 ? "+" : ""}${quote.change_pct}%；PE(TTM) ${quote.pe_ttm ?? "缺失"}；换手 ${quote.turnover_pct ?? "缺失"}%` : `${code}：行情暂不可用`;
}

function buildContext(source: FinanceAiSource, payload: unknown, code: string, panel: string, eventId: string): string {
  if (source === "review") {
    const review = payload as MarketReview | null;
    return review ? [`来源：每日复盘快照`, `交易日：${review.tradingDate}`, `指数：${(review.indices || []).slice(0, 4).map((item) => `${item.name} ${item.price}（${item.changePct ?? "缺失"}%）`).join("；")}`, `宽度：上涨 ${review.breadth?.up ?? "缺失"}、下跌 ${review.breadth?.down ?? "缺失"}、涨停 ${review.breadth?.limitUp ?? "缺失"}、跌停 ${review.breadth?.limitDown ?? "缺失"}`, `成交额：${review.liquidity?.todayAmountYuan ?? "缺失"}；变化 ${review.liquidity?.changePct ?? "缺失"}%`, `板块：${(review.sectors || []).slice(0, 8).map((item) => `${item.name} ${item.net}`).join("；")}`].join("\n") : "每日复盘快照暂不可用。";
  }
  if (source === "news") {
    const data = payload as { edition?: FinancialDailyEdition; calendar?: FinancialCalendarResponse } | null;
    const edition = data?.edition;
    const upcoming = data?.calendar?.items || edition?.calendar?.items || [];
    const sectionItems = (edition?.sections || []).flatMap((sec) => sec.items.map((item) => `[${sec.name}] ${item.title}（${item.sourceName} · ${item.publishedAt || "近期"}）`));
    return data ? [
      `来源：金融日报（${edition?.dateLabel || ""} ${edition?.editionTag || ""}）`,
      `本期导读：${edition?.overview || "暂无"}`,
      `今日头条：${edition?.lead ? `${edition.lead.title}（${edition.lead.sourceName}）` : "暂无"}`,
      `五大板块要点：${sectionItems.slice(0, 12).join("；") || "暂无"}`,
      `未来重要事件（计划，非已发生事实）：${upcoming.map((item) => `${item.title}（${item.startsAt || item.date + ' 当地日期，时间待定'}；${item.source}；${item.originalUrl}）`).join("；") || "暂无已确认日程"}`,
      `日程完整性：${data.calendar?.partial ? "部分来源不可用，可能有遗漏" : "仅覆盖已接入的官方来源"}`,
    ].join("\n") : "金融日报快照暂不可用。";
  }
  if (source === "news-story") {
    const detail = payload as FinancialReportDetail | FinancialNewsItem | FinancialHotRankItem | null;
    if (!detail) return `金融资讯 ${eventId} 暂不可用。`;
    if ("reportKey" in detail) {
      return `来源：金融日报详情\n标题：${detail.title}\n板块：${detail.bucketName}\n出处：${detail.sourceName}（${detail.timeLabel}）\n摘要：${detail.summary}\n同事件后续：${detail.followups.map((f) => `${f.title}（${f.sourceName}）`).join("；") || "暂无"}\n原文：${detail.originalUrl}`;
    }
    if ("placements" in detail) return `来源：财经热点榜\n事件：${detail.title}\nAI导读：${detail.aiDigest || "暂未生成"}\n上榜平台：${detail.placements.map(item => `${item.sourceName}第${item.sourceRank}名`).join("、")}\n事件编号：${eventId}`;
    return `来源：金融资讯事件\n事件：${detail.title}\n摘要：${detail.summary || "缺失"}\n来源：${detail.source || "缺失"}\n事件编号：${eventId}`;
  }
  if (source === "news-event") {
    const evt = payload as FinancialTrackedEvent | null;
    if (!evt) return `金融事件脉络 ${eventId} 暂不可用。`;
    return [
      `来源：金融事件脉络`,
      `事件：${evt.title}`,
      `板块：${evt.bucketName} · ${evt.reportCount} 篇报道 · ${evt.sourceCount} 个独立来源`,
      `先了解这件事：${(evt.overview?.paragraphs || []).join(" ")}`,
      `关键节点进展：${evt.milestones.map((m) => `${m.timeLabel} ${m.title}（${m.sourceSummary}）`).join("；")}`,
      `为什么热：${evt.whyHot.headline}`,
    ].join("\n");
  }
  if (source === "index") {
    const index = payload as { name?: string; quote?: { price?: number; changePct?: number }; points?: unknown[] } | null;
    return index ? `来源：指数研究\n指数：${index.name || code}\n行情：${safeText(index.quote ? `现价 ${index.quote.price}，涨跌 ${index.quote.changePct}%` : "缺失")}\n图表样本：${index.points?.length ?? 0} 根` : `指数 ${code} 行情暂不可用。`;
  }
  if (source === "stock" || source === "stock-panel") {
    const quotes = payload as Record<string, Quote> | null;
    return `来源：${source === "stock-panel" ? `个股分类 ${panel}` : "个股研究"}\n${formatQuote(quotes?.[code], code)}\n财务、估值、新闻和研报按问题按需查询，不假设未提供数据。`;
  }
  const quotes = payload as Record<string, Quote> | null;
  const codes = Object.keys(quotes || {});
  return `来源：自选股\n${codes.length ? codes.slice(0, 30).map((item) => formatQuote(quotes?.[item], item)).join("\n") : "还没有自选股。"}`;
}

export function FinanceAiWorkspace() {
  const [params] = useSearchParams();
  const route = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { lang, isEn, t } = useI18n();
  const source = parseSource(params.get("source") || (route.code ? "stock" : "news"));
  const code = params.get("code") || route.code || "";
  const panel = params.get("panel") || "overview";
  const eventId = params.get("eventId") || "";
  const conversationId = params.get("conversationId") || undefined;
  const date = params.get("date") || "";
  const requestKey = JSON.stringify([source, code, panel, eventId, date, lang]);
  const requestVersion = useRef(0);
  const [loaded, setLoaded] = useState<{ key: string; data: unknown } | null>(null);
  const payload = loaded?.key === requestKey ? loaded.data : null;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<AiStatus | null>(null);

  const load = () => {
    const version = ++requestVersion.current;
    setLoading(true); setError(null);
    let request: Promise<unknown>;
    if (source === "review") request = api.marketReview();
    else if (source === "news") {
      request = Promise.all([
        date ? api.financialDailyEdition(date) : api.financialDailyLatest(),
        api.financialNewsCalendar(),
      ]).then(([edition, calendar]) => ({ edition, calendar }));
    }
    else if (source === "news-story") {
      request = eventId
        ? api.financialNewsReportDetail(eventId).catch(() => api.financialNewsEvent(eventId))
        : Promise.reject(new Error(t("缺少资讯报道编号", "Missing article ID")));
    }
    else if (source === "news-event") {
      request = eventId ? api.financialNewsTrackedEvent(eventId) : Promise.reject(new Error(t("缺少事件脉络编号", "Missing event ID")));
    }
    else if (source === "index") request = api.marketChart("index", code, "daily");
    else if (source === "stock" || source === "stock-panel") request = api.quote(code);
    else { const codes = loadWatch(); request = codes.length ? api.quote(codes.join(",")) : Promise.resolve({}); }
    request.then(data => { if (version === requestVersion.current) setLoaded({ key: requestKey, data }); })
      .catch(reason => { if (version === requestVersion.current) setError(reason instanceof Error ? reason.message : t("上下文暂不可用", "Context unavailable")); })
      .finally(() => { if (version === requestVersion.current) setLoading(false); });
  };
  useEffect(() => { load(); return () => { requestVersion.current++; }; }, [requestKey]);
  useEffect(() => { api.aiStatus().then(setAiStatus).catch(() => setAiStatus(null)); }, []);

  const context = useMemo(() => buildContext(source, payload, code, panel, eventId), [source, payload, code, panel, eventId]);
  const reviewDate = date || (source === "review" ? "latest" : "");
  const conversationKey = buildFinanceAiKey(source, { code, panel, eventId, date: reviewDate });
  const session = useAiChatSession({ conversationKey, conversationId, context, contextReady: !loading && !error && loaded?.key === requestKey, analysisScope: scopeFor(source), source: { type: source, code, panel, eventId, date: reviewDate } });
  const stateFrom = (location.state as { from?: string } | null)?.from;
  const title = source === "review" ? t("每日复盘 AI", "Market Review AI") : source === "news" ? t("金融日报 AI", "Financial Daily AI") : source === "news-story" ? t("资讯详情 AI", "Article AI") : source === "news-event" ? t("事件脉络 AI", "Event Tracker AI") : source === "watchlist" ? t("自选股 AI", "Watchlist AI") : source === "index" ? t("指数研究 AI", "Index Research AI") : source === "stock-panel" ? `${code} · ${panel} AI` : t(`${code} · 个股 AI`, `${code} · Stock AI`);
  const returnTo = () => { if (stateFrom) navigate(stateFrom, { replace: true }); else navigate(source === "stock" || source === "stock-panel" ? `/finance/stocks/${code}` : "/finance/news", { replace: true }); };
  const startNew = () => { session.clearChat(); const next = new URLSearchParams(params); next.delete("conversationId"); navigate(`${location.pathname}${next.toString() ? `?${next}` : ""}`); };
  const activeSuggestions = (isEn ? suggestionsEn : suggestionsZh)[source];

  return <div className="flex h-[calc(100dvh-1.5rem)] flex-col overflow-hidden">
    <GlassCard glow className="mb-3 shrink-0 p-4"><div className="grid grid-cols-[auto_1fr_auto] items-center gap-3"><button type="button" onClick={returnTo} className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 px-3 py-2 text-xs text-muted-foreground hover:text-foreground"><ArrowLeft className="h-4 w-4" /><span className="hidden sm:inline">{t("返回", "Back")}</span></button><div className="min-w-0 text-center"><p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-primary">Finance AI Workspace</p><h1 className="truncate text-lg font-bold sm:text-xl">{title}</h1><p className="text-xs text-muted-foreground">{t("来源", "Source")} {source}{code ? ` · ${code}` : ""}{loading ? t(" · 读取上下文…", " · Loading context…") : error ? t(" · 数据缺失", " · Missing data") : ""}</p></div><div className="flex items-center justify-end gap-2"><div className="hidden text-right sm:block"><p className="text-xs font-medium">{aiStatus?.model || t("AI 模型", "AI Model")}</p><p className={cn("text-[10px]", aiStatus?.configured ? "text-success" : "text-warning")}>{aiStatus ? (aiStatus.configured ? t("已连接", "Connected") : t("尚未配置", "Not configured")) : t("读取状态…", "Checking…")}</p></div>{session.messages.length > 0 && <button type="button" onClick={startNew} aria-label={t("清空对话", "Clear chat")} title={t("清空对话", "Clear chat")} className="rounded-lg border border-border/70 p-2 text-muted-foreground hover:text-destructive"><Trash2 className="h-4 w-4" /></button>}<button type="button" onClick={load} disabled={loading} aria-label={t("刷新上下文", "Refresh context")} title={t("刷新上下文", "Refresh context")} className="rounded-lg border border-border/70 p-2 text-muted-foreground hover:text-primary disabled:opacity-50"><RefreshCw className={cn("h-4 w-4", loading && "animate-spin")} /></button></div></div></GlassCard>
    <div className="grid min-h-0 flex-1 gap-3 lg:grid-cols-[15rem_minmax(0,1fr)]"><ConversationRail activeId={session.conversationId || conversationId} onNew={startNew} /><GlassCard className="flex min-h-0 min-w-0 flex-col overflow-hidden p-0"><div className="flex items-center gap-2 border-b border-border/60 px-4 py-3 text-xs text-muted-foreground"><Bot className="h-4 w-4 text-primary" /><span>{t("流式研究对话", "Streaming Research Chat")}</span><span className="ml-auto rounded-full bg-primary/10 px-2 py-0.5 text-primary">{t("复用统一会话", "Unified Session")}</span></div><AiConversation session={session} mode="workspace" placeholder={t("提出一个具体问题，AI 会按需调用数据…", "Ask a specific question — AI will fetch data on demand…")} suggestions={activeSuggestions} /></GlassCard></div>
  </div>;
}
