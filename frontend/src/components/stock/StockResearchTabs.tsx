import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { BarChart3, Building2, CalendarClock, Loader2, MessageSquare, Sparkles, Wallet } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { AskAiButton } from "@/components/ui/AskAiButton";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { EarningsSnapshot } from "@/components/ui/EarningsSnapshot";
import { GlassCard } from "@/components/ui/GlassCard";
import {
  api, type Announcement, type BlockTradeRow, type Blocks, type CompanyProfile,
  type DividendRow, type DragonTiger, type Financials, type FundFlowRow,
  type HolderRow, type HotConcept, type Lockup, type MarginRow, type NewsItem,
  type QaRow, type Report, type ValMetric, type ValPercentile, type Valuation,
} from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";

type PanelKey = "news" | "funds" | "company" | "finance" | "events";
type NewsKind = "news" | "announcements" | "reports";

const PANELS: { key: PanelKey; label: string; labelEn: string }[] = [
  { key: "news", label: "资讯", labelEn: "News" },
  { key: "funds", label: "资金筹码", labelEn: "Flows & Chips" },
  { key: "company", label: "公司简况", labelEn: "Company Profile" },
  { key: "finance", label: "财务估值", labelEn: "Financials & Valuation" },
  { key: "events", label: "事件互动", labelEn: "Events & Q&A" },
];

interface PanelData {
  news?: NewsItem[]; announcements?: Announcement[]; reports?: Report[];
  margin?: MarginRow[]; fundFlow?: FundFlowRow[]; holders?: HolderRow[];
  blockTrades?: BlockTradeRow[]; dragonTiger?: DragonTiger | null;
  profile?: CompanyProfile | null; blocks?: Blocks | null; hotConcepts?: HotConcept[];
  valuation?: Valuation | null; financials?: Financials | null; percentile?: ValPercentile | null;
  dividends?: DividendRow[]; lockup?: Lockup | null; qa?: QaRow[];
}

const fmt = (value: number | string | null | undefined, suffix = "") => value === null || value === undefined || value === "" ? "—" : `${value}${suffix}`;
const yi = (value: number, isEn: boolean) => isEn ? `${(value / 1e9).toFixed(2)}B` : `${(value / 1e8).toFixed(2)} 亿`;
const wan = (value: number, isEn: boolean) => isEn ? `${(value / 100).toFixed(2)}M` : `${value} 万`;
const percent = (value: number | null | undefined) => value == null || !Number.isFinite(Number(value)) ? "—" : `${Number(value).toFixed(2)}%`;

function Empty({ children }: { children?: string }) {
  const { t } = useI18n();
  return <div className="rounded-xl border border-dashed border-border/70 px-4 py-10 text-center text-sm text-muted-foreground">{children ?? t("暂无可用数据", "No data available")}</div>;
}

function Metric({ label, value, note }: { label: string; value: string; note?: string }) {
  return <div className="rounded-xl bg-muted/30 p-3"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 font-mono text-base font-bold">{value}</p>{note && <p className="mt-0.5 text-[11px] text-muted-foreground">{note}</p>}</div>;
}

function ListRow({ date, meta, title, href }: { date?: string; meta?: string; title: string; href?: string }) {
  return <div className="grid gap-1 border-b border-border/40 py-3 text-sm last:border-0 sm:grid-cols-[7rem_1fr_auto] sm:items-center">
    <span className="font-mono text-xs text-muted-foreground">{date || "—"}</span>
    {href ? <a href={href} target="_blank" rel="noreferrer" className="min-w-0 hover:text-primary">{title}</a> : <span>{title}</span>}
    {meta && <span className="text-xs text-muted-foreground">{meta}</span>}
  </div>;
}

function ValBand({ label, metric }: { label: string; metric: ValMetric }) {
  const { t } = useI18n();
  const zone = metric.percentile < 20 ? t("低估区", "Undervalued") : metric.percentile > 80 ? t("高估区", "Overvalued") : t("合理区", "Fair Value");
  const tone = metric.percentile < 20 ? "text-success" : metric.percentile > 80 ? "text-danger" : "text-muted-foreground";
  return <div className="space-y-2">
    <div className="flex items-center justify-between gap-3 text-sm"><b>{label}</b><span className="text-muted-foreground">{t("当前", "Current")} {metric.current} · <span className={tone}>{metric.percentile}% {zone}</span></span></div>
    <div className="relative h-2 overflow-hidden rounded-full bg-gradient-to-r from-success/35 via-muted to-danger/35"><span className="absolute top-1/2 h-4 w-0.5 -translate-y-1/2 bg-foreground" style={{ left: `${Math.min(100, Math.max(0, metric.percentile))}%` }} /></div>
  </div>;
}

function NewsPanel({ data, kind, onKind }: { data: PanelData; kind: NewsKind; onKind: (kind: NewsKind) => void }) {
  const { t } = useI18n();
  const kinds: { key: NewsKind; label: string }[] = [
    { key: "news", label: t("新闻", "News") },
    { key: "announcements", label: t("公告", "Filings") },
    { key: "reports", label: t("研报", "Research") },
  ];
  return <>
    <div className="mb-4 flex gap-2">{kinds.map((item) => <button key={item.key} onClick={() => onKind(item.key)} className={cn("rounded-lg px-4 py-2 text-sm", kind === item.key ? "bg-primary text-primary-foreground" : "bg-muted/40 text-muted-foreground hover:text-foreground")}>{item.label}</button>)}</div>
    <GlassCard>
      {kind === "news" && ((data.news?.length || 0) > 0 ? data.news!.slice(0, 20).map((item, index) => <ListRow key={index} date={(item.发布时间 || "").slice(0, 16)} meta={item.文章来源} title={item.新闻标题 || t("未命名新闻", "Untitled news")} href={item.新闻链接} />) : <Empty>{t("暂无个股新闻", "No stock news available")}</Empty>)}
      {kind === "announcements" && ((data.announcements?.length || 0) > 0 ? data.announcements!.slice(0, 20).map((item, index) => <ListRow key={index} date={item.date} meta={item.type} title={item.title.replace(/^[^:：]*[:：]/, "")} href={item.url} />) : <Empty>{t("暂无近期公告", "No recent filings")}</Empty>)}
      {kind === "reports" && ((data.reports?.length || 0) > 0 ? data.reports!.slice(0, 20).map((item, index) => <ListRow key={index} date={(item.publishDate || "").slice(0, 10)} meta={item.orgSName} title={item.title} href={item.pdfUrl || undefined} />) : <Empty>{t("暂无近期研报", "No recent research reports")}</Empty>)}
    </GlassCard>
  </>;
}

function FundsPanel({ data }: { data: PanelData }) {
  const { isEn, t } = useI18n();
  const latestMargin = data.margin?.[0];
  const latestHolder = data.holders?.[0];
  const flow = (data.fundFlow || []).slice(-20).reduce((sum, item) => sum + item.main_net, 0);
  return <div className="space-y-4">
    <GlassCard><h3 className="mb-3 flex items-center gap-2 font-semibold"><Wallet className="h-4 w-4 text-primary" />{t("资金与筹码概览", "Capital Flows & Ownership Overview")}</h3><div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
      <Metric label={t("融资余额", "Margin Balance")} value={latestMargin ? yi(latestMargin.rzye, isEn) : "—"} note={latestMargin?.date} />
      <Metric label={t("融券余额", "Short Balance")} value={latestMargin ? yi(latestMargin.rqye, isEn) : "—"} />
      <Metric label={t("股东户数", "Shareholders")} value={latestHolder ? Number(latestHolder.holder_num).toLocaleString(isEn ? "en-US" : "zh-CN") : "—"} note={latestHolder ? `${t("环比", "QoQ")} ${percent(latestHolder.change_ratio)}` : undefined} />
      <Metric label={t("近20日主力净流入", "20D Main Net Inflow")} value={data.fundFlow?.length ? yi(flow, isEn) : "—"} />
    </div></GlassCard>
    <GlassCard><h3 className="mb-3 font-semibold">{t("近期大宗交易", "Recent Block Trades")}</h3>{data.blockTrades?.length ? data.blockTrades.slice(0, 8).map((item, index) => <ListRow key={index} date={item.date} meta={isEn ? `Prem/Disc ${item.premium_pct}%` : `折溢 ${item.premium_pct}%`} title={isEn ? `¥${item.price} · Buy: ${item.buyer} · Sell: ${item.seller}` : `${item.price} 元 · 买 ${item.buyer} · 卖 ${item.seller}`} />) : <Empty />}</GlassCard>
    <GlassCard><h3 className="mb-3 font-semibold">{t("龙虎榜", "Dragon-Tiger List")}</h3>{data.dragonTiger?.records?.length ? data.dragonTiger.records.slice(0, 8).map((item, index) => <ListRow key={index} date={item.date} meta={`${t("净买", "Net Buy")} ${wan(item.net_buy, isEn)}`} title={item.reason} />) : <Empty>{t("近30日暂无龙虎榜记录", "No Dragon-Tiger records in the past 30 days")}</Empty>}</GlassCard>
  </div>;
}

function CompanyPanel({ data }: { data: PanelData }) {
  const { isEn, t } = useI18n();
  const profile = data.profile;
  if (!profile) return <Empty>{t("公司资料暂不可用", "Company profile unavailable")}</Empty>;
  const fields = [
    [t("公司全称", "Full Name"), profile.fullName],
    [t("英文名称", "English Name"), profile.englishName],
    [t("所属市场", "Market"), profile.market],
    [t("所属行业", "Industry"), profile.industry],
    [t("法定代表人", "Legal Rep."), profile.legalRepresentative],
    [
      t("注册资本", "Registered Capital"),
      profile.registeredCapitalWan == null
        ? ""
        : isEn
          ? `${(profile.registeredCapitalWan / 100).toLocaleString("en-US", { maximumFractionDigits: 2 })}M CNY`
          : `${profile.registeredCapitalWan.toLocaleString()} 万元`,
    ],
    [t("成立日期", "Founded"), profile.establishedDate],
    [t("上市日期", "IPO Date"), profile.listedDate],
    [t("联系电话", "Phone"), profile.phone],
    [t("电子邮箱", "Email"), profile.email],
    [t("注册地址", "Registered Address"), profile.registeredAddress],
    [t("办公地址", "Office Address"), profile.officeAddress],
  ];
  return <div className="space-y-4">
    <GlassCard glow><div className="mb-4 flex flex-wrap items-center gap-2"><Building2 className="h-5 w-5 text-primary" /><h3 className="font-semibold">{t("公司资料", "Company Profile")}</h3><span className="ml-auto text-xs text-muted-foreground">{t("来源：", "Source: ")}{profile.source}{profile.partial ? t(" · 部分资料", " · Partial") : ""}</span></div><div className="grid gap-x-8 gap-y-3 sm:grid-cols-2">{fields.map(([label, value]) => <div key={label} className="border-b border-border/40 pb-2"><p className="text-xs text-muted-foreground">{label}</p><p className="mt-1 text-sm">{value || "—"}</p></div>)}</div>{profile.website && <a href={profile.website} target="_blank" rel="noreferrer" className="mt-4 inline-block text-sm text-primary hover:underline">{t("访问公司官网", "Visit Official Website")}</a>}</GlassCard>
    <GlassCard><h3 className="mb-2 font-semibold">{t("主营业务", "Core Business")}</h3><p className="text-sm leading-7 text-muted-foreground">{profile.mainBusiness || t("暂无资料", "No information available")}</p>{profile.businessScope && <details className="mt-4 border-t border-border/40 pt-3"><summary className="cursor-pointer text-sm font-medium">{t("展开经营范围", "Business Scope")}</summary><p className="mt-3 text-sm leading-7 text-muted-foreground">{profile.businessScope}</p></details>}{profile.companyHistory && <details className="mt-3 border-t border-border/40 pt-3"><summary className="cursor-pointer text-sm font-medium">{t("展开公司沿革", "Company History")}</summary><p className="mt-3 text-sm leading-7 text-muted-foreground">{profile.companyHistory}</p></details>}</GlassCard>
    <GlassCard><h3 className="mb-3 font-semibold">{t("行业、板块与热门概念", "Industry, Sectors & Trending Themes")}</h3><div className="flex flex-wrap gap-2">{[profile.industry, ...(data.blocks?.concept_tags || []), ...(data.hotConcepts || []).map((item) => item.concept)].filter(Boolean).slice(0, 30).map((label, index) => <span key={`${label}-${index}`} className="rounded-full border border-border/70 px-2.5 py-1 text-xs text-muted-foreground">{label}</span>)}</div></GlassCard>
  </div>;
}

function FinancePanel({ data }: { data: PanelData }) {
  const { isEn, t } = useI18n();
  const val = data.valuation;
  const fin = data.financials;
  const pctl = data.percentile;
  if (!val) return <Empty>{t("财务估值数据暂不可用", "Financial & valuation data unavailable")}</Empty>;
  const mcapText = val.mcap_yi == null ? "—" : isEn ? `${(val.mcap_yi / 10).toFixed(2)}B` : `${val.mcap_yi} 亿`;
  const metrics = [
    ["PE(TTM)", fmt(val.pe_ttm)],
    ["PB", fmt(val.pb)],
    [t("总市值", "Market Cap"), mcapText],
    [t("机构覆盖", "Analysts"), fmt(val.analyst_count, isEn ? "" : " 家")],
    ["26E EPS", fmt(val.eps_26e)],
    [t("前向 PE", "Forward PE"), fmt(val.pe_26e)],
    ["PEG", fmt(val.peg)],
    [t("消化年数", "Digestion Years"), fmt(val.digest_years, isEn ? "y" : " 年")],
  ];
  return <div className="space-y-4">
    <GlassCard glow><h3 className="mb-3 flex items-center gap-2 font-semibold"><BarChart3 className="h-4 w-4 text-primary" />{t("估值摘要", "Valuation Summary")}</h3><div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{metrics.map(([label, value]) => <Metric key={label} label={label} value={value} />)}</div>{val.forecast_note && <p className="mt-3 text-xs text-warning">{val.forecast_note}</p>}</GlassCard>
    <EarningsSnapshot val={val} fin={fin || null} pctl={pctl || null} />
    {fin && <GlassCard><h3 className="mb-3 font-semibold">{t("财务关键指标", "Key Financial Metrics")}{fin.period ? ` · ${fin.period}` : ""}</h3><div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{([
      [t("营业总收入", "Total Revenue"), fin.revenue],
      [t("归母净利润", "Net Profit (Attr.)"), fin.net_profit],
      [t("每股收益", "EPS"), fin.eps],
      ["ROE", fin.roe],
      [t("毛利率", "Gross Margin"), fin.gross_margin],
      [t("净利率", "Net Margin"), fin.net_margin],
      [t("每股净资产", "BVPS"), fin.bvps],
      [t("每股经营现金流", "Operating CF/Share"), fin.op_cf_ps],
    ] as Array<[string, string | null]>).map(([label, value]) => <Metric key={label} label={label} value={value || "—"} />)}</div></GlassCard>}
    {pctl && (pctl.metrics.pe_ttm || pctl.metrics.pb) && <GlassCard><h3 className="mb-4 font-semibold">{t("估值历史分位", "Valuation Percentile")} · {pctl.period}</h3><div className="space-y-5">{pctl.metrics.pe_ttm && <ValBand label="PE-TTM" metric={pctl.metrics.pe_ttm} />}{pctl.metrics.pb && <ValBand label={t("市净率 PB", "P/B Ratio")} metric={pctl.metrics.pb} />}</div></GlassCard>}
  </div>;
}

function EventsPanel({ data }: { data: PanelData }) {
  const { isEn, t } = useI18n();
  return <div className="space-y-4">
    <GlassCard><h3 className="mb-3 flex items-center gap-2 font-semibold"><Sparkles className="h-4 w-4 text-primary" />{t("分红", "Dividends")}</h3>{data.dividends?.length ? data.dividends.slice(0, 10).map((item, index) => <ListRow key={index} date={item.date} meta={isEn ? `¥${item.bonus_rmb} / 10 sh` : `每10股派 ${item.bonus_rmb} 元`} title={item.plan} />) : <Empty />}</GlassCard>
    <GlassCard><h3 className="mb-3 flex items-center gap-2 font-semibold"><CalendarClock className="h-4 w-4 text-primary" />{t("限售解禁", "Lock-up Expirations")}</h3>{data.lockup?.upcoming?.length ? data.lockup.upcoming.map((item, index) => <ListRow key={index} date={item.date} meta={`${t("占比", "Share")} ${percent(item.ratio)}`} title={item.type} />) : <Empty>{t("未来90天暂无待解禁记录", "No lock-up expirations in the next 90 days")}</Empty>}</GlassCard>
    <GlassCard><h3 className="mb-3 flex items-center gap-2 font-semibold"><MessageSquare className="h-4 w-4 text-primary" />{t("投资者互动易", "Investor Q&A")}</h3>{data.qa?.filter((item) => item.answer).length ? data.qa.filter((item) => item.answer).slice(0, 10).map((item, index) => <div key={index} className="border-b border-border/40 py-3 text-sm last:border-0"><p className="text-muted-foreground"><b className="mr-2 text-foreground">{t("问", "Q")}</b>{item.question}</p><p className="mt-2"><b className="mr-2 text-primary">{t("答", "A")}</b>{item.answer}</p><p className="mt-1 text-xs text-muted-foreground">{item.ask_time}</p></div>) : <Empty />}</GlassCard>
  </div>;
}

async function loadPanel(code: string, panel: PanelKey): Promise<PanelData> {
  if (panel === "news") {
    const [news, announcements, reports] = await Promise.all([api.news(code).catch(() => []), api.announcements(code).catch(() => []), api.reports(code).catch(() => [])]);
    return { news, announcements, reports };
  }
  if (panel === "funds") {
    const [margin, fundFlow, holders, blockTrades, dragonTiger] = await Promise.all([api.margin(code).catch(() => []), api.fundFlow(code).catch(() => []), api.holders(code).catch(() => []), api.blockTrade(code).catch(() => []), api.dragonTiger(code).catch(() => null)]);
    return { margin, fundFlow, holders, blockTrades, dragonTiger };
  }
  if (panel === "company") {
    const [profile, blocks, hotConcepts] = await Promise.all([api.companyInfo(code).catch(() => null), api.blocks(code).catch(() => null), api.hotConcepts(code).catch(() => [])]);
    return { profile, blocks, hotConcepts };
  }
  if (panel === "finance") {
    const [valuation, financials, percentile] = await Promise.all([api.valuation(code).catch(() => null), api.financials(code).catch(() => null), api.percentile(code).catch(() => null)]);
    return { valuation, financials, percentile };
  }
  const [dividends, lockup, qa] = await Promise.all([api.dividend(code).catch(() => []), api.lockup(code).catch(() => null), api.investorQa(code).catch(() => [])]);
  return { dividends, lockup, qa };
}

export function StockResearchTabs({ code, stockName }: { code: string; stockName: string }) {
  const { lang, isEn, t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedPanel = searchParams.get("panel") as PanelKey | null;
  const panel = PANELS.some((item) => item.key === requestedPanel) ? requestedPanel! : "news";
  const requestedKind = searchParams.get("subpanel") as NewsKind | null;
  const newsKind: NewsKind = ["news", "announcements", "reports"].includes(requestedKind || "") ? requestedKind! : "news";
  const cacheRef = useRef<Partial<Record<PanelKey, PanelData>>>({});
  const loadedPanels = useRef(new Set<PanelKey>());
  const inFlightRef = useRef(new Set<PanelKey>());
  const codeRef = useRef(code);
  const langRef = useRef(lang);
  const [version, setVersion] = useState(0);
  const [errors, setErrors] = useState<Partial<Record<PanelKey, string>>>({});
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    codeRef.current = code;
    langRef.current = lang;
    cacheRef.current = {};
    loadedPanels.current = new Set();
    inFlightRef.current = new Set();
    setErrors({});
    setVersion((value) => value + 1);
  }, [code, lang]);

  useEffect(() => {
    if (loadedPanels.current.has(panel) || inFlightRef.current.has(panel)) return;
    inFlightRef.current.add(panel);
    loadPanel(code, panel).then((data) => {
      if (codeRef.current !== code || langRef.current !== lang) return;
      cacheRef.current[panel] = data;
      loadedPanels.current.add(panel);
      setVersion((value) => value + 1);
    }).catch(() => {
      if (codeRef.current === code && langRef.current === lang) {
        setErrors((current) => ({ ...current, [panel]: t("当前分类加载失败，请稍后重试", "Failed to load this section. Please try again.") }));
      }
    }).finally(() => inFlightRef.current.delete(panel));
  }, [code, panel, version, lang, t]);

  const selectPanel = (next: PanelKey) => {
    const params = new URLSearchParams(searchParams);
    params.set("panel", next);
    if (next !== "news") params.delete("subpanel");
    setSearchParams(params, { replace: true });
  };
  const selectNewsKind = (next: NewsKind) => {
    const params = new URLSearchParams(searchParams);
    params.set("panel", "news"); params.set("subpanel", next);
    setSearchParams(params, { replace: true });
  };
  const onTabsKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const index = PANELS.findIndex((item) => item.key === panel);
    const next = (index + (event.key === "ArrowRight" ? 1 : -1) + PANELS.length) % PANELS.length;
    selectPanel(PANELS[next].key); tabRefs.current[next]?.focus();
  };

  const data = cacheRef.current[panel];
  const loading = !data && !errors[panel];
  const currentPanel = PANELS.find((item) => item.key === panel);
  const currentPanelLabel = currentPanel ? (isEn ? currentPanel.labelEn : currentPanel.label) : "";
  const aiContext = data
    ? isEn
      ? `Stock: ${stockName} (${code})\nCurrent Section: ${currentPanelLabel}\nObjective Data: ${JSON.stringify(data)}`
      : `股票：${stockName}（${code}）\n当前分类：${currentPanelLabel}\n客观数据：${JSON.stringify(data)}`
    : isEn
      ? `Stock: ${stockName} (${code}), current section is loading`
      : `股票：${stockName}（${code}），当前分类正在加载`;

  return <section className="mt-6 border-t border-border/60 pt-5">
    <div className="sticky top-0 z-20 mb-5 rounded-xl border border-border/70 bg-background/90 p-1 shadow-sm backdrop-blur-xl">
      <div role="tablist" aria-label={t("个股研究分类", "Stock research sections")} onKeyDown={onTabsKeyDown} className="flex min-w-0 overflow-x-auto">
        {PANELS.map((item, index) => <button key={item.key} ref={(node) => { tabRefs.current[index] = node; }} role="tab" aria-selected={panel === item.key} tabIndex={panel === item.key ? 0 : -1} onClick={() => selectPanel(item.key)} className={cn("min-w-[7rem] flex-1 whitespace-nowrap rounded-lg px-4 py-2.5 text-sm font-medium transition-colors", panel === item.key ? "bg-primary text-primary-foreground shadow" : "text-muted-foreground hover:bg-muted/40 hover:text-foreground")}>{isEn ? item.labelEn : item.label}</button>)}
      </div>
    </div>
    <div className="mb-4 flex items-center justify-between gap-3"><div><h2 className="text-lg font-bold">{currentPanelLabel}</h2><p className="text-xs text-muted-foreground">{t("只加载并展示当前分类，切换后保留本只股票的已加载数据。", "Loads only the active section and caches loaded panels for this stock.")}</p></div><AskAiButton context={aiContext} scopeKey={`${code}:${panel}`} analysisScope="stock" workspaceSource="stock-panel" workspaceCode={code} workspacePanel={panel} label={t("让 AI 读本分类", "Ask AI About Section")} suggestions={isEn ? ["Summarize key changes", "What are the key risks?", "Give me a verification checklist"] : ["总结关键变化", "有哪些风险点", "给我一份验证清单"]} /></div>
    {loading && <GlassCard><div className="flex items-center justify-center gap-2 py-16 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" />{isEn ? `Loading ${currentPanelLabel}…` : `正在加载${currentPanelLabel}…`}</div></GlassCard>}
    {errors[panel] && <Empty>{errors[panel]}</Empty>}
    {data && panel === "news" && <NewsPanel data={data} kind={newsKind} onKind={selectNewsKind} />}
    {data && panel === "funds" && <FundsPanel data={data} />}
    {data && panel === "company" && <CompanyPanel data={data} />}
    {data && panel === "finance" && <FinancePanel data={data} />}
    {data && panel === "events" && <EventsPanel data={data} />}
    <div className="mt-5"><Disclaimer /></div>
  </section>;
}
