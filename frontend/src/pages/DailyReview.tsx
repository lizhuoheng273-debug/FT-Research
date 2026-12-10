import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowDownUp, BarChart3, ChevronLeft, ChevronRight, Flame, RefreshCw, TrendingDown, TrendingUp } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { PageHeader } from "@/components/ui/PageHeader";
import { GlassCard } from "@/components/ui/GlassCard";
import { AskAiButton } from "@/components/ui/AskAiButton";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { MarketReviewModal } from "@/components/market/MarketReviewModal";
import { api, type MarketChangeDistribution, type MarketReview, type MarketReviewIndex, type SectorFlow, type ShortTermEmotion, type TurnoverStock } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { getPageCache, isTranslationPending, setPageCache } from "@/lib/pageCache";
import { cn } from "@/lib/utils";

type Translate = (zh: string, en: string) => string;
const useSafeI18n = () => typeof useI18n === "function"
  ? useI18n()
  : { lang: "zh" as const, isEn: false, t: ((zh: string) => zh) as Translate };

const pctColor = (value: number | null) => value == null ? "text-muted-foreground" : value > 0 ? "text-danger" : value < 0 ? "text-success" : "text-muted-foreground";
const fmt = (value: number | null, isEn = false) => value == null ? "—" : value.toLocaleString(isEn ? "en-US" : "zh-CN", { maximumFractionDigits: 2 });
const amount = (value: number | null, isEn = false) => value == null
  ? "—"
  : isEn
    ? `${(value / 1e9).toLocaleString("en-US", { maximumFractionDigits: 2 })}B`
    : `${(value / 1e8).toLocaleString("zh-CN", { maximumFractionDigits: 2 })} 亿`;
const rate = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? "—" : `${(value * 100).toFixed(1)}%`;

function statusText(review: MarketReview | null, t: Translate) {
  if (!review) return t("加载中…", "Loading…");
  if (review.refreshing) return t("正在更新 · 先展示已有快照", "Updating · Showing latest snapshot");
  if (review.stale) return t("部分数据来自最近一次真实缓存", "Some data from latest cache");
  if (review.partial) return t("部分市场数据暂缺", "Some market data unavailable");
  return review.final ? t("收盘快照", "Close Snapshot") : t("盘中快照", "Intraday Snapshot");
}

function briefPlaceholder(review: MarketReview | null, t: Translate) {
  if (!review) return t("盘后简述加载中…", "Loading market close brief…");
  if (!review.final) return t("当前尚未收盘，AI 收盘简述将在收盘后生成。", "Market has not closed yet. AI close brief will be generated after the close.");
  if (review.brief?.status === "unavailable") return t("盘后简述生成失败，页面仍展示客观市场数据。", "Close brief unavailable. Objective market data is still displayed below.");
  return t("收盘数据已就绪，AI 简述生成中…", "Close data ready. Generating AI brief…");
}

function EmotionDetails({ emotion }: { emotion: ShortTermEmotion }) {
  const { isEn, t } = useSafeI18n();
  const rates: Array<[string, number | null]> = [
    [t("封板率", "Seal Rate"), emotion.seal_rate],
    [t("炸板率", "Break Rate"), emotion.break_rate],
    [t("晋级率", "Advance Rate"), emotion.promotion_rate],
  ];
  const cards = [
    [t("最高连板", "Max Streak"), isEn ? `${emotion.max_boards ?? "—"}d` : `${emotion.max_boards ?? "—"} 板`],
    [t("连板家数", "Consecutive"), isEn ? `${emotion.lianban_count ?? "—"}` : `${emotion.lianban_count ?? "—"} 家`],
    [t("涨停", "Limit Up"), isEn ? `${emotion.zt_count ?? "—"}` : `${emotion.zt_count ?? "—"} 家`],
    [t("跌停", "Limit Down"), isEn ? `${emotion.dt_count ?? "—"}` : `${emotion.dt_count ?? "—"} 家`],
    [t("昨涨停", "Prev Limit Up"), isEn ? `${emotion.yzt_count ?? "—"}` : `${emotion.yzt_count ?? "—"} 家`],
  ];
  return <div className="space-y-5">
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">{cards.map(([label, value]) => <div key={label} className="rounded-xl border border-border/60 bg-card p-3 shadow-sm"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 font-mono text-lg font-bold">{value}</p></div>)}</div>
    <div className="grid grid-cols-3 gap-2">{rates.map(([label, value]) => <div key={label} className="rounded-xl border border-border/60 bg-card p-3 text-center shadow-sm"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 font-mono font-bold">{rate(value)}</p></div>)}</div>
    <div><h3 className="mb-2 text-sm font-semibold">{t("连板梯队", "Limit-Up Ladder")}</h3><div className="flex flex-wrap gap-2">{(emotion.ladder || []).map((tier) => <span key={tier.boards} className="rounded-full bg-primary/10 px-3 py-1 text-xs text-primary">{isEn ? `${tier.boards}${tier.plus ? "+" : ""}d · ${tier.count} stocks` : `${tier.boards}${tier.plus ? "+" : ""} 板 · ${tier.count} 家`}</span>)}</div></div>
    <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b border-border/50 text-left text-xs text-muted-foreground"><th className="px-2 py-2">{t("名称", "Name")}</th><th className="px-2 py-2">{t("连板", "Streak")}</th><th className="px-2 py-2">{t("现价", "Price")}</th><th className="px-2 py-2">{t("涨跌", "Chg%")}</th><th className="px-2 py-2">{t("成交额", "Turnover")}</th></tr></thead><tbody>{(emotion.lianban_stocks || []).map((stock) => <tr key={stock.code} className="border-b border-border/30"><td className="px-2 py-2"><Link className="font-medium hover:text-primary" to={`/finance/stocks/${stock.code}`}>{stock.name}</Link><span className="ml-1 text-xs text-muted-foreground">{stock.code}</span></td><td className="px-2 py-2 font-mono">{isEn ? `${stock.boards}d` : `${stock.boards} 板`}</td><td className="px-2 py-2 font-mono">{fmt(stock.price, isEn)}</td><td className="px-2 py-2 font-mono text-danger">+{fmt(stock.pct, isEn)}%</td><td className="px-2 py-2 font-mono">{amount(stock.amount, isEn)}</td></tr>)}</tbody></table></div>
  </div>;
}

function TurnoverRows({ rows }: { rows: TurnoverStock[] }) {
  const { isEn } = useSafeI18n();
  const headers = isEn
    ? ["Rank", "Name", "Price (CNY)", "Change", "Turnover (B)"]
    : ["排名", "名称", "现价（元）", "涨跌幅", "成交额（亿）"];
  return <div className="overflow-x-auto"><table className="w-full text-sm tabular-nums"><thead><tr className="border-b border-border/60 text-xs text-muted-foreground">{headers.map((label, index) => <th key={label} scope="col" className={cn("whitespace-nowrap px-2 py-2 font-normal", index < 2 ? "text-left" : "text-right")}>{label}</th>)}</tr></thead><tbody>{rows.map((stock, index) => <tr key={stock.code} className="border-b border-border/30 last:border-0"><td className="px-2 py-3 font-mono text-muted-foreground">{index + 1}</td><td className="whitespace-nowrap px-2 py-3"><Link to={`/finance/stocks/${stock.code}`} className="font-medium hover:text-primary">{stock.name}</Link></td><td className="px-2 py-3 text-right font-mono">{fmt(stock.price, isEn)}</td><td className={cn("whitespace-nowrap px-2 py-3 text-right font-mono", pctColor(stock.pct))}>{stock.pct == null ? "—" : `${stock.pct > 0 ? "+" : ""}${stock.pct.toFixed(2)}%`}</td><td className="px-2 py-3 text-right font-mono">{stock.amount == null ? "—" : fmt(isEn ? stock.amount / 1e9 : stock.amount / 1e8, isEn)}</td></tr>)}</tbody></table></div>;
}

function SectorTable({ sectors }: { sectors: SectorFlow[] }) {
  const { isEn, t } = useSafeI18n();
  return <div className="overflow-x-auto"><table className="w-full text-sm"><thead><tr className="border-b border-border/50 text-left text-xs text-muted-foreground"><th className="px-2 py-2">{t("行业", "Sector")}</th><th className="px-2 py-2">{t("涨跌%", "Chg%")}</th><th className="px-2 py-2">{t("今日净流入", "Net Flow")}</th><th className="px-2 py-2">{t("流入", "Inflow (B)")}</th><th className="px-2 py-2">{t("流出", "Outflow (B)")}</th><th className="px-2 py-2">{t("家数", "Stocks")}</th></tr></thead><tbody>{sectors.slice(0, 15).map((sector) => <tr key={sector.name} className="border-b border-border/30"><td className="px-2 py-2 font-medium">{sector.name}</td><td className={cn("px-2 py-2 font-mono", pctColor(sector.pct))}>{sector.pct > 0 ? "+" : ""}{fmt(sector.pct, isEn)}%</td><td className={cn("px-2 py-2 font-mono", pctColor(sector.net))}>{sector.net > 0 ? "+" : ""}{isEn ? `${fmt(sector.net / 10, true)}B` : `${fmt(sector.net, false)} 亿`}</td><td className="px-2 py-2 font-mono text-muted-foreground">{fmt(isEn ? sector.inflow / 10 : sector.inflow, isEn)}</td><td className="px-2 py-2 font-mono text-muted-foreground">{fmt(isEn ? sector.outflow / 10 : sector.outflow, isEn)}</td><td className="px-2 py-2 font-mono text-muted-foreground">{sector.firms}</td></tr>)}</tbody></table></div>;
}

const DISTRIBUTION_BINS: Array<{ key: keyof MarketChangeDistribution; label: string; labelEn: string; tone: string }> = [
  { key: "downOver10", label: "跌>10%", labelEn: "<-10%", tone: "bg-success" },
  { key: "down7To10", label: "跌7~10%", labelEn: "-7~10%", tone: "bg-success" },
  { key: "down5To7", label: "跌5~7%", labelEn: "-5~7%", tone: "bg-success" },
  { key: "down3To5", label: "跌3~5%", labelEn: "-3~5%", tone: "bg-success" },
  { key: "down0To3", label: "跌0~3%", labelEn: "-0~3%", tone: "bg-success" },
  { key: "flat", label: "平盘", labelEn: "Flat", tone: "bg-muted-foreground/60" },
  { key: "up0To3", label: "涨0~3%", labelEn: "+0~3%", tone: "bg-danger" },
  { key: "up3To5", label: "涨3~5%", labelEn: "+3~5%", tone: "bg-danger" },
  { key: "up5To7", label: "涨5~7%", labelEn: "+5~7%", tone: "bg-danger" },
  { key: "up7To10", label: "涨7~10%", labelEn: "+7~10%", tone: "bg-danger" },
  { key: "upOver10", label: "涨>10%", labelEn: ">+10%", tone: "bg-danger" },
];

function ChangeDistribution({ distribution }: { distribution: MarketChangeDistribution }) {
  const { isEn, t } = useSafeI18n();
  const locale = isEn ? "en-US" : "zh-CN";
  const largest = Math.max(1, ...DISTRIBUTION_BINS.map(({ key }) => distribution[key] || 0));
  const accessibleSummary = DISTRIBUTION_BINS
    .map(({ key, label, labelEn }) => isEn
      ? `${labelEn} ${(distribution[key] || 0).toLocaleString("en-US")} stocks`
      : `${label} ${(distribution[key] || 0).toLocaleString("zh-CN")}家`)
    .join(isEn ? ", " : "，");
  return <div className="mt-5 border-b border-border/50 pb-5">
    <h4 className="mb-4 text-xs font-medium text-muted-foreground">{t("涨跌分布", "Change Distribution")}</h4>
    <div className="overflow-x-auto pb-1" role="img" aria-label={isEn ? `Market-wide stock change distribution: ${accessibleSummary}` : `全市场股票涨跌幅分布：${accessibleSummary}`}>
      <div className="flex h-40 min-w-[680px] items-end gap-2 border-b border-border/60 px-1">
        {DISTRIBUTION_BINS.map(({ key, label, labelEn, tone }) => {
          const count = distribution[key] || 0;
          const height = count === 0 ? 2 : Math.max(5, Math.round(Math.sqrt(count / largest) * 104));
          return <div key={key} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end">
            <span className={cn("mb-1 font-mono text-[11px]", key.startsWith("down") ? "text-success" : key.startsWith("up") ? "text-danger" : "text-muted-foreground")}>{count.toLocaleString(locale)}</span>
            <span data-distribution-bar className={cn("w-7 rounded-t-sm opacity-90", tone)} style={{ height: `${height}px` }} />
            <span className="mt-2 whitespace-nowrap text-[10px] text-muted-foreground">{isEn ? labelEn : label}</span>
          </div>;
        })}
      </div>
    </div>
  </div>;
}

function IndexCarousel({ indices, loading, onRefresh }: { indices: MarketReviewIndex[]; loading: boolean; onRefresh?: () => void }) {
  const { isEn, t } = useSafeI18n();
  const scroller = useRef<HTMLDivElement>(null);
  const scroll = (left: number, behavior: ScrollBehavior = "smooth") => scroller.current?.scrollBy({ left, behavior });
  const items: Array<MarketReviewIndex | null> = indices.length ? indices : Array.from({ length: 6 }, () => null);
  return <section className="mb-6">
    <div className="mb-3 flex items-center justify-between gap-3">
      <h3 className="text-sm font-semibold text-muted-foreground">{t("大盘指数", "Market Indices")}</h3>
      <div className="flex items-center gap-1">
        {onRefresh && <button type="button" onClick={onRefresh} disabled={loading} aria-busy={loading} aria-label={loading ? t("正在刷新大盘指数", "Refreshing market indices") : t("刷新大盘指数", "Refresh market indices")} className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-primary disabled:opacity-50" title={t("刷新", "Refresh")}><RefreshCw className={cn("h-3.5 w-3.5", loading && "animate-spin")} /></button>}
        <button type="button" onClick={() => scroll(-480)} className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground" aria-label={t("向左查看更多指数", "Scroll left for more indices")}><ChevronLeft className="h-4 w-4" /></button>
        <button type="button" onClick={() => scroll(480)} className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground" aria-label={t("向右查看更多指数", "Scroll right for more indices")}><ChevronRight className="h-4 w-4" /></button>
      </div>
    </div>
    <div ref={scroller} role="region" aria-label={t("大盘指数横向列表", "Market indices horizontal list")} tabIndex={0} onWheel={(event) => { if (!event.shiftKey) return; event.preventDefault(); const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY; const multiplier = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? (scroller.current?.clientWidth || 480) : 1; scroll(delta * multiplier, "auto"); }} className="flex snap-x snap-proximity gap-3 overflow-x-auto pb-2">
      {items.map((index, position) => <div key={index?.code || position} className="min-w-[46%] snap-start sm:min-w-[calc(25%_-_0.5625rem)]">{index ? <Link to={`/finance/indices/${index.code}`}><GlassCard className="h-full p-3 transition-colors hover:border-primary/40"><p className="truncate text-xs text-muted-foreground">{index.name}</p><p className={cn("mt-1 font-mono text-lg font-bold", pctColor(index.changePct))}>{fmt(index.price, isEn)}</p><p className={cn("text-xs", pctColor(index.changePct))}>{index.changePct == null ? "—" : `${index.changePct > 0 ? "+" : ""}${index.changePct}%`}</p><p className="mt-2 text-[10px] text-muted-foreground/60">{index.updatedAt || t("更新时间缺失", "Update time unavailable")}{index.stale ? t(" · 缓存", " · Cached") : ""}</p></GlassCard></Link> : <GlassCard className="h-full p-3"><p className="text-xs text-muted-foreground">{loading ? t("加载中…", "Loading…") : t("行情缺失", "Quote unavailable")}</p><p className="mt-1 font-mono text-lg text-muted-foreground/40">—</p></GlassCard>}</div>)}
    </div>
  </section>;
}

export function DailyReview() {
  const { lang, isEn, t } = useSafeI18n();
  const [review, setReview] = useState<MarketReview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [modal, setModal] = useState<"emotion" | "turnover" | null>(null);
  const requestIdRef = useRef(0);
  const translationTimerRef = useRef<number | null>(null);
  const load = (refresh = false, pollAttempt = 0, bypassCache = false) => {
    if (translationTimerRef.current !== null) {
      window.clearTimeout(translationTimerRef.current);
      translationTimerRef.current = null;
    }
    const requestId = ++requestIdRef.current;
    const cached = !refresh && !bypassCache && pollAttempt === 0 && typeof getPageCache === "function" ? getPageCache<MarketReview>("market-review", 90_000, lang) : null;
    if (cached) {
      setReview(cached.data);
      setLoading(false);
      if (cached.fresh) return;
    } else if (pollAttempt === 0 && !bypassCache) {
      setLoading(true);
    }
    setError(null);
    const reviewPath = `/market/review${refresh ? "?refresh=true" : ""}`;
    (refresh ? api.marketReview(true) : api.marketReview())
      .then((data) => {
        if (requestId !== requestIdRef.current) return;
        setReview(data);
        const pending = typeof isTranslationPending === "function" && isTranslationPending(reviewPath);
        if (!pending) {
          if (typeof setPageCache === "function") setPageCache("market-review", data, lang);
        } else if (lang === "en" && pollAttempt < 8) {
          translationTimerRef.current = window.setTimeout(() => load(false, pollAttempt + 1), 3000);
        }
      })
      .catch((reason) => { if (requestId === requestIdRef.current && !cached && pollAttempt === 0) setError(reason instanceof Error ? reason.message : t("市场复盘暂不可用", "Market review is temporarily unavailable")); })
      .finally(() => { if (requestId === requestIdRef.current && pollAttempt === 0) setLoading(false); });
  };
  useEffect(() => {
    load();
    return () => {
      requestIdRef.current += 1;
      if (translationTimerRef.current !== null) {
        window.clearTimeout(translationTimerRef.current);
        translationTimerRef.current = null;
      }
    };
  }, [lang]);
  useEffect(() => {
    if (!review?.refreshing) return;
    const timer = window.setTimeout(() => load(false, 0, true), 10000);
    return () => window.clearTimeout(timer);
  }, [review]);

  const emotion = review?.shortTermEmotion;
  const turnover = review?.turnoverTop || [];
  const sectors = review?.sectors || [];
  const breadth = review?.breadth;
  const marketContext = useMemo(() => review
    ? isEn
      ? [
          `Trading Date: ${review.tradingDate}`,
          `Indices: ${review.indices.map((item) => `${item.name} ${item.price} (${item.changePct == null ? "N/A" : `${item.changePct > 0 ? "+" : ""}${item.changePct}%`})`).join("; ") || "Data gap"}`,
          `Breadth: Up ${review.breadth.up ?? "N/A"}, Down ${review.breadth.down ?? "N/A"}, Limit Up ${review.breadth.limitUp ?? "N/A"}, Limit Down ${review.breadth.limitDown ?? "N/A"}`,
          `SH/SZ Turnover: ${amount(review.liquidity.todayAmountYuan, true)}, vs. prior session ${amount(review.liquidity.changeAmountYuan, true)} (${review.liquidity.changePct == null ? "N/A" : `${review.liquidity.changePct}%`})`,
          `Short-Term Sentiment: ${emotion ? `Max streak ${emotion.max_boards}d, consecutive ${emotion.lianban_count}` : "Data gap"}`,
          `Sector Flows: ${sectors.slice(0, 8).map((sector) => `${sector.name} ${fmt(sector.net / 10, true)}B`).join("; ") || "Data gap"}`,
        ].join("\n")
      : [
          `交易日：${review.tradingDate}`,
          `指数：${review.indices.map((item) => `${item.name} ${item.price}（${item.changePct == null ? "涨跌缺失" : `${item.changePct > 0 ? "+" : ""}${item.changePct}%`}）`).join("；") || "数据缺口"}`,
          `宽度：上涨 ${review.breadth.up ?? "缺失"} 家、下跌 ${review.breadth.down ?? "缺失"} 家、涨停 ${review.breadth.limitUp ?? "缺失"}、跌停 ${review.breadth.limitDown ?? "缺失"}`,
          `沪深成交额：${amount(review.liquidity.todayAmountYuan)}，较上一交易日同期 ${amount(review.liquidity.changeAmountYuan)}（${review.liquidity.changePct == null ? "缺失" : `${review.liquidity.changePct}%`}）`,
          `短线情绪：${emotion ? `最高 ${emotion.max_boards} 板、连板 ${emotion.lianban_count} 家` : "数据缺口"}`,
          `板块资金：${sectors.slice(0, 8).map((sector) => `${sector.name} ${sector.net}`).join("；") || "数据缺口"}`,
        ].join("\n")
    : t("市场复盘快照加载中；数据缺口：尚未返回快照", "Loading market review snapshot; data gap: snapshot not returned yet"), [review, emotion, sectors, isEn, t]);
  const hasBreadth = breadth?.up != null && breadth?.down != null && breadth.up + breadth.down > 0;
  const upWidth = hasBreadth ? breadth.up! / (breadth.up! + breadth.down!) * 100 : 0;
  const downWidth = hasBreadth ? 100 - upWidth : 0;
  const breadthStatus = review?.sources?.find((source) => source.name === "breadth");
  const rotation = [
    { title: t("流入 Top", "Top Inflows"), icon: TrendingUp, color: "text-danger", rows: sectors.slice(0, 6) },
    { title: t("流出 Top", "Top Outflows"), icon: TrendingDown, color: "text-success", rows: [...sectors].slice(-6).reverse() },
  ];

  return <div>
    <PageHeader title={t("每日复盘", "Daily Review")} subtitle={`${review?.tradingDate || "—"} · ${statusText(review, t)}`} actions={<AskAiButton context={marketContext} analysisScope="market" workspaceSource="review" workspaceDate={review?.tradingDate} label={t("问 AI", "Ask AI")} suggestions={isEn ? ["How did the market perform today?", "Where are the divergences across indices?", "What key signals are worth verifying?"] : ["今天大盘怎么走", "指数表现有什么分化", "盘面有什么值得验证"]} />} />
    <GlassCard glow className="mb-6"><div className="flex items-center gap-2"><span className="text-primary">✦</span><h2 className="text-sm font-semibold">{t("AI 收盘简述", "AI Close Brief")}</h2><span className="ml-auto text-xs text-muted-foreground">{review?.brief?.generatedAt ? new Date(review.brief.generatedAt).toLocaleString(isEn ? "en-US" : "zh-CN") : statusText(review, t)}</span></div>{review?.brief?.text ? <div className="prose prose-sm mt-3 max-w-none dark:prose-invert"><ReactMarkdown remarkPlugins={[remarkGfm]}>{review.brief.text}</ReactMarkdown></div> : <p className="mt-3 text-sm text-muted-foreground">{briefPlaceholder(review, t)}</p>}</GlassCard>

    <IndexCarousel indices={review?.indices || []} loading={loading} onRefresh={() => load(true)} />

    <GlassCard className="mb-6">
      <div className="flex items-center justify-between"><h3 className="text-sm font-semibold">{t("市场宽度", "Market Breadth")}</h3><span className="text-xs text-muted-foreground">{breadthStatus?.status === "stale" ? t("最近真实缓存", "Latest cached data") : t("上涨/下跌家数", "Advancers / Decliners")}</span></div>
      {breadth?.distribution ? <ChangeDistribution distribution={breadth.distribution} /> : <p className="mt-4 rounded-lg bg-muted/30 p-3 text-sm text-muted-foreground">{loading ? t("涨跌分布加载中…", "Loading change distribution…") : t("涨跌分布暂不可用，等待全市场行情恢复。", "Change distribution unavailable. Waiting for market feed.")}</p>}
      {hasBreadth ? <><div className="mt-4 flex justify-between gap-3 text-sm"><span className="text-danger">{t("上涨", "Up")} <b className="font-mono text-xl">{fmt(breadth!.up, isEn)}</b>{isEn ? "" : " 家"}</span><span className="text-success">{t("下跌", "Down")} <b className="font-mono text-xl">{fmt(breadth!.down, isEn)}</b>{isEn ? "" : " 家"}</span></div><div className="mt-2 flex h-3 overflow-hidden rounded-full" role="img" aria-label={isEn ? `${breadth!.up} advancing, ${breadth!.down} declining` : `上涨${breadth!.up}家，下跌${breadth!.down}家`}><div className="bg-danger" style={{ width: `${upWidth}%` }} /><div className="bg-success" style={{ width: `${downWidth}%` }} /></div><div className="mt-2 flex justify-between text-xs text-muted-foreground"><span>{t("上涨占比", "Advancing")} {upWidth.toFixed(1)}%</span><span>{t("下跌占比", "Declining")} {downWidth.toFixed(1)}%</span></div></> : <p className="mt-4 rounded-lg bg-muted/30 p-3 text-sm text-muted-foreground">{loading ? t("涨跌家数加载中…", "Loading market breadth…") : t("涨跌家数暂不可用，等待数据源恢复；不以零值代替。", "Market breadth unavailable. Waiting for data source recovery.")}</p>}
      {breadthStatus?.detail && <p className="mt-2 text-xs text-muted-foreground">{breadthStatus.detail}</p>}
      <div className="mt-4 flex flex-wrap items-center gap-3 border-t border-border/50 pt-3 text-sm"><span>{t("今日沪深成交额", "SH & SZ Turnover")} <b className="font-mono">{amount(review?.liquidity.todayAmountYuan ?? null, isEn)}</b></span><span className={cn("font-mono", pctColor(review?.liquidity.changePct ?? null))}>{review?.liquidity.direction ? <>{isEn ? `${review.liquidity.direction === "expanded" ? "Expanded" : review.liquidity.direction === "contracted" ? "Contracted" : "Flat"} vs. prior session` : `较上一交易日同期${review.liquidity.direction === "expanded" ? "放量" : review.liquidity.direction === "contracted" ? "缩量" : "持平"}`} {amount(review.liquidity.changeAmountYuan == null ? null : Math.abs(review.liquidity.changeAmountYuan), isEn)}{isEn ? ` (${review.liquidity.changePct == null ? "—" : `${Math.abs(review.liquidity.changePct)}%`})` : `（${review.liquidity.changePct == null ? "—" : `${Math.abs(review.liquidity.changePct)}%`}）`}</> : t("上一交易日同期对比暂缺", "Prior-session comparison unavailable")}</span></div>
    </GlassCard>

    <div className="mb-6 grid grid-cols-1 items-stretch gap-4 lg:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
      <button type="button" disabled={!emotion?.date} onClick={() => emotion && setModal("emotion")} className="glass flex h-full w-full flex-col p-4 text-left transition-colors hover:border-primary/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">
        <div className="flex flex-wrap items-center gap-2"><Flame className="h-4 w-4 text-primary" /><h3 className="text-sm font-semibold">{t("涨停/跌停", "Limit Up / Down")}</h3><span className="ml-auto text-xs text-primary">{t("查看完整短线情绪", "Full Sentiment")}</span></div>
        <div className="mt-5 grid grid-cols-2 gap-3"><div className="rounded-xl bg-danger/5 p-3"><p className="text-xs text-muted-foreground">{t("涨停家数", "Limit Up")}</p><p className="mt-1 font-mono text-3xl font-bold text-danger">{emotion?.zt_count ?? "—"}</p></div><div className="rounded-xl bg-success/5 p-3"><p className="text-xs text-muted-foreground">{t("跌停家数", "Limit Down")}</p><p className="mt-1 font-mono text-3xl font-bold text-success">{emotion?.dt_count ?? "—"}</p></div></div>
        <p className="mt-4 text-sm">{isEn ? <>Max Streak <b className="font-mono">{emotion?.max_boards ?? "—"}</b>d · Consecutive <b className="font-mono">{emotion?.lianban_count ?? "—"}</b></> : <>最高连板 <b className="font-mono">{emotion?.max_boards ?? "—"}</b> 板 · 连板 <b className="font-mono">{emotion?.lianban_count ?? "—"}</b> 家</>}</p>
        <div className="mt-3 grid grid-cols-3 gap-2 border-t border-border/50 pt-3 text-xs text-muted-foreground">{[[t("封板率", "Seal Rate"), emotion?.seal_rate], [t("炸板率", "Break Rate"), emotion?.break_rate], [t("晋级率", "Advance Rate"), emotion?.promotion_rate]].map(([label, value]) => <div key={String(label)}>{label}<p className="mt-1 font-mono text-sm text-foreground">{rate(value as number | null | undefined)}</p></div>)}</div>
        <p className="mt-3 text-[11px] text-muted-foreground">{t("东财涨跌停池", "EastMoney Limit Pool")} · {emotion?.date || t("数据暂缺", "Data unavailable")}</p>
      </button>
      <GlassCard className="h-full min-w-0 p-4"><div className="flex flex-wrap items-center gap-2"><BarChart3 className="h-4 w-4 text-primary" /><h3 className="text-sm font-semibold">{t("成交额 Top5", "Top 5 Turnover")}</h3><button type="button" disabled={turnover.length === 0} onClick={() => setModal("turnover")} className="ml-auto rounded px-2 py-1 text-xs text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary">{t("查看完整榜单", "View Full List")}</button></div><div className="mt-3">{turnover.length ? <TurnoverRows rows={turnover.slice(0, 5)} /> : <p className="py-4 text-sm text-muted-foreground">{t("成交额榜数据缺失", "Turnover ranking unavailable")}</p>}</div></GlassCard>
    </div>

    <div className="mb-3 flex items-center gap-2"><TrendingUp className="h-4 w-4 text-primary" /><h3 className="text-sm font-semibold text-muted-foreground">{t("板块资金趋势", "Sector Capital Flows")}</h3></div><GlassCard className="mb-6">{sectors.length ? <SectorTable sectors={sectors} /> : <p className="py-4 text-center text-sm text-muted-foreground">{t("板块资金数据缺失", "Sector flow data unavailable")}</p>}</GlassCard>
    <div className="mb-3 flex items-center gap-2"><ArrowDownUp className="h-4 w-4 text-primary" /><h3 className="text-sm font-semibold text-muted-foreground">{t("资金轮动", "Sector Rotation")}</h3></div><div className="mb-2 grid gap-4 md:grid-cols-2">{rotation.map(({ title, icon: Icon, color, rows }) => <GlassCard key={title}><h4 className={cn("mb-3 flex items-center gap-1.5 text-sm font-semibold", color)}><Icon className="h-4 w-4" />{title}</h4>{rows.length ? <div className="space-y-1.5">{rows.map((sector, index) => <div key={sector.name} className="flex items-center gap-3 border-b border-border/30 pb-1.5 text-sm last:border-0"><span className="w-5 text-xs text-muted-foreground/50">{index + 1}</span><span className="flex-1 truncate">{sector.name}</span><span className={cn("font-mono text-xs", pctColor(sector.pct))}>{sector.pct > 0 ? "+" : ""}{fmt(sector.pct, isEn)}%</span><span className={cn("w-20 text-right font-mono text-xs", pctColor(sector.net))}>{sector.net > 0 ? "+" : ""}{isEn ? `${fmt(sector.net / 10, true)}B` : `${fmt(sector.net, false)} 亿`}</span></div>)}</div> : <p className="py-4 text-sm text-muted-foreground">{t("资金轮动数据缺失", "Sector rotation data unavailable")}</p>}</GlassCard>)}</div>
    <Disclaimer />
    <MarketReviewModal open={modal === "emotion"} title={t("完整短线情绪", "Short-Term Market Sentiment")} onClose={() => setModal(null)}>{emotion ? <EmotionDetails emotion={emotion} /> : <p>{t("数据缺失", "Data unavailable")}</p>}</MarketReviewModal>
    <MarketReviewModal open={modal === "turnover"} title={t("成交额 Top20", "Top 20 by Turnover")} onClose={() => setModal(null)}>{turnover.length ? <TurnoverRows rows={turnover.slice(0, 20)} /> : <p>{t("数据缺失", "Data unavailable")}</p>}</MarketReviewModal>
    {error && <p className="mt-4 text-center text-sm text-warning">{error} · {t("可点击上方刷新重试", "Click refresh above to retry")}</p>}
  </div>;
}
