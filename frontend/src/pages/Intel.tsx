import { useState, useEffect, useCallback } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { TrendingUp, FileText, Newspaper, Rss, RefreshCw, Loader2, ExternalLink, AlertCircle, Sparkles, Lightbulb, Star } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { PageHeader } from "@/components/ui/PageHeader";
import { GlassCard } from "@/components/ui/GlassCard";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { SaveNoteButton } from "@/components/ui/SaveNoteButton";
import { api, ApiError, type RadarData, type Industry, type Announcement, type NewsItem } from "@/lib/api";
import { loadWatch } from "@/lib/watchlist";
import { hasLlm, chatStream } from "@/lib/llm";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";

// 顺序即侧栏子栏目顺序（Layout 的 INTEL_LINKS 与此一致）
const TABS = [
  {
    key: "investment-news",
    label: "Investment News",
    labelEn: "Investment News",
    icon: Rss,
    integrated: true,
    desc: "12 赛道全球公开 RSS 资讯（集成自 investment-news 仓库）",
    descEn: "Public global RSS feeds across 12 sectors (integrated from investment-news)",
  },
  {
    key: "news",
    label: "公开新闻",
    labelEn: "Public News",
    icon: Newspaper,
    integrated: false,
    desc: "汇总关注列表里各个股的近期新闻（公开源）",
    descEn: "Aggregated recent news for stocks in your watchlist (public sources)",
  },
  {
    key: "filings",
    label: "A股公告",
    labelEn: "A-Share Filings",
    icon: FileText,
    integrated: false,
    desc: "汇总关注列表里各个股的近期公告（东财公开披露）",
    descEn: "Aggregated recent corporate filings for your watchlist stocks (Eastmoney disclosures)",
  },
  {
    key: "events",
    label: "事件概率",
    labelEn: "Event Odds",
    icon: TrendingUp,
    integrated: false,
    desc: "全球宏观预期概率（公开数据、免登录只读），后续接入",
    descEn: "Global macro event probabilities (public read-only data), coming soon",
  },
];

interface Digest { loading?: boolean; text?: string; err?: string; needKey?: boolean }

function InvestmentNewsPanel() {
  const { lang, isEn, t } = useI18n();
  const [data, setData] = useState<RadarData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [active, setActive] = useState("ai");
  const [refreshing, setRefreshing] = useState(false);
  const [digests, setDigests] = useState<Record<string, Digest>>({});
  const [bulk, setBulk] = useState<{ running: boolean; done: number; total: number }>({ running: false, done: 0, total: 0 });

  useEffect(() => {
    api.radar().then(setData).catch((e) => setErr(e instanceof ApiError ? e.message : t("加载失败", "Failed to load")));
  }, [lang, t]);

  const refresh = async () => {
    setRefreshing(true); setErr(null);
    try { setData(await api.radarRefresh()); }
    catch (e) { setErr(e instanceof ApiError ? e.message : t("刷新失败", "Refresh failed")); }
    finally { setRefreshing(false); }
  };

  const industries: Industry[] = data?.industries || [];
  const cur = industries.find((i) => i.key === active) || industries[0];
  const hasData = !!data?.generated_at;

  const genDigest = async (ind: Industry) => {
    if (!hasLlm()) { setDigests((d) => ({ ...d, [ind.key]: { needKey: true } })); return; }
    setDigests((d) => ({ ...d, [ind.key]: { loading: true } }));
    const ctx = ind.items
      .slice(0, 25)
      .map((it) => `[${it.time}] ${it.source}｜${isEn ? (it.title || it.zh) : (it.zh || it.title)}`)
      .join("\n");
    const prompt = isEn
      ? `Below are recent news items in the "${ind.name}" sector. Distill 3-5 "Key Takeaways": one concise sentence each (<=25 words), objectively stating key events or trends only—do not recommend stocks, predict prices, or give investment advice. Output bullet points starting with "- " with no extra intro or outro.\n\n${ctx}`
      : `以下是「${ind.name}」赛道近期资讯。请提炼「今日要点」3-5 条：每条一句话（≤40 字），` +
        `只客观陈述重要事件 / 趋势，不推荐标的、不预测涨跌、不构成建议。直接用「- 」列点，不要多余前后缀。\n\n${ctx}`;
    try {
      let acc = "";
      await chatStream([{ role: "user", content: prompt }], t(`${ind.name}赛道资讯`, `${ind.name} sector news`), {
        onDelta: (chunk) => { acc += chunk; setDigests((d) => ({ ...d, [ind.key]: { text: acc } })); },
      });
    } catch (e) {
      setDigests((d) => ({ ...d, [ind.key]: { err: e instanceof ApiError ? e.message : t("生成失败", "Generation failed") } }));
    }
  };

  // 一键提炼全部赛道要点（串行，带进度；单赛道按需的按钮仍保留）
  const genAll = async () => {
    if (!hasLlm()) { if (cur) setDigests((d) => ({ ...d, [cur.key]: { needKey: true } })); return; }
    const targets = industries.filter((i) => i.items.length > 0);
    setBulk({ running: true, done: 0, total: targets.length });
    for (const ind of targets) {
      await genDigest(ind);
      setBulk((b) => ({ ...b, done: b.done + 1 }));
    }
    setBulk((b) => ({ ...b, running: false }));
  };

  const dg = cur ? digests[cur.key] : undefined;

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground">
          {hasData
            ? t(
                `${data!.stats.total_sources} 个公开源 · 近 ${data!.recent_days} 天 · 更新于 ${data!.generated_at}`,
                `${data!.stats.total_sources} public sources · Past ${data!.recent_days}d · Updated ${data!.generated_at}`,
              )
            : t("12 赛道 · 106 个公开源", "12 sectors · 106 public sources")}
        </span>
        <div className="flex items-center gap-2">
          {hasData && (
            <button onClick={genAll} disabled={bulk.running || refreshing}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary/15 px-3 py-1.5 text-sm font-medium text-primary shadow-glow hover:bg-primary/25 disabled:opacity-50">
              {bulk.running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
              {bulk.running
                ? t(`提炼中 ${bulk.done}/${bulk.total}`, `Summarizing ${bulk.done}/${bulk.total}`)
                : t("一键提炼全部要点", "Summarize All Sectors")}
            </button>
          )}
          <button onClick={refresh} disabled={refreshing || bulk.running}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50">
            {refreshing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {refreshing ? t("抓取中…", "Fetching…") : t("刷新", "Refresh")}
          </button>
        </div>
      </div>

      {err && (
        <div className="mb-3 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" /> {err}
        </div>
      )}

      {!hasData && !err ? (
        <div className="rounded-lg border border-dashed border-border/70 p-8 text-center text-sm text-muted-foreground/70">
          {isEn ? (
            <>No feeds fetched yet. Click <b className="text-foreground">Refresh</b> above to pull data (~20–40s).</>
          ) : (
            <>还没有抓取资讯，点上方<b className="text-foreground">「刷新」</b>拉取（约 20-40 秒）。</>
          )}
        </div>
      ) : (
        <>
          {/* 赛道筛选 —— 暖橙边框 pill */}
          <div className="mb-4 flex flex-wrap gap-2">
            {industries.map((ind) => (
              <button key={ind.key} onClick={() => setActive(ind.key)}
                className={cn(
                  "inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs transition-colors",
                  active === ind.key
                    ? "border-primary bg-primary/15 font-medium text-primary shadow-glow"
                    : "border-primary/25 text-muted-foreground hover:border-primary/60 hover:text-foreground",
                )}>
                <span className="h-2 w-2 rounded-full" style={{ background: ind.accent }} />
                {ind.name}<span className="text-muted-foreground/50">{ind.items.length}</span>
              </button>
            ))}
          </div>

          {cur && (
            <>
              {/* 今日要点总结框（暖橙框） */}
              <div className="mb-4 rounded-xl border border-primary/30 bg-primary/5 p-4">
                <div className="mb-2 flex items-center justify-between">
                  <span className="flex items-center gap-1.5 text-sm font-semibold text-primary">
                    <Lightbulb className="h-4 w-4" /> {t("今日要点", "Key Takeaways")} · {cur.name}
                  </span>
                  {(dg?.text || dg?.err || dg?.needKey) && (
                    <button onClick={() => genDigest(cur)} className="text-xs text-muted-foreground hover:text-primary">
                      {t("重新提炼", "Regenerate")}
                    </button>
                  )}
                </div>
                {dg?.loading ? (
                  <p className="flex items-center gap-2 text-sm text-muted-foreground">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" /> {t("AI 正在读这个赛道的资讯…", "AI is reading news in this sector…")}
                  </p>
                ) : dg?.text ? (
                  <>
                    <div className="prose prose-sm dark:prose-invert max-w-none text-foreground"><ReactMarkdown remarkPlugins={[remarkGfm]}>{dg.text}</ReactMarkdown></div>
                    <div className="mt-2"><SaveNoteButton kind="今日要点" title={t(`${cur.name} 今日要点`, `${cur.name} Key Takeaways`)} content={dg.text} /></div>
                  </>
                ) : dg?.needKey ? (
                  <p className="text-sm text-muted-foreground">
                    {isEn ? (
                      <>GLM is not configured yet. <Link to="/settings" className="text-primary">Check AI Settings</Link> to generate key takeaways for this sector.</>
                    ) : (
                      <>还没配置 GLM。<Link to="/settings" className="text-primary">查看 AI 配置状态</Link>，即可一键提炼本赛道今日要点。</>
                    )}
                  </p>
                ) : dg?.err ? (
                  <p className="text-sm text-destructive">{dg.err}</p>
                ) : (
                  <button onClick={() => genDigest(cur)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-primary/15 px-3 py-1.5 text-sm font-medium text-primary hover:bg-primary/25">
                    <Sparkles className="h-4 w-4" /> {t("让 AI 提炼今日要点", "Generate Key Takeaways with AI")}
                  </button>
                )}
              </div>

              {/* 资讯列表 */}
              <div className="space-y-2">
                {cur.items.length === 0 ? (
                  <p className="py-6 text-center text-sm text-muted-foreground/60">
                    {t(`近 ${data!.recent_days} 天该赛道暂无更新`, `No updates in this sector over the past ${data!.recent_days} days`)}
                  </p>
                ) : (
                  cur.items.map((it, i) => (
                    <a key={i} href={it.url} target="_blank" rel="noreferrer"
                      className="group flex items-baseline gap-3 border-b border-border/30 pb-2 text-sm last:border-0">
                      <span className="w-24 shrink-0 font-mono text-xs text-muted-foreground/70">{it.time}</span>
                      <span className="w-20 shrink-0 truncate text-xs text-muted-foreground">{it.source}</span>
                      <span className="flex-1 group-hover:text-primary">{isEn ? (it.title || it.zh) : (it.zh || it.title)}</span>
                      <ExternalLink className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground/0 group-hover:text-primary/60" />
                    </a>
                  ))
                )}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

// 关注股公告 / 新闻聚合：从本地关注列表取代码，复用个股接口批量拉取、按时间倒序合并。
// 只做公开信息聚合，标的均为用户自己关注列表里的，不预置、不推荐。
interface FeedRow { code: string; name: string; when: string; title: string; meta?: string; url?: string }
const MAX_ROWS = 60;

function WatchlistFeed({ kind }: { kind: "filings" | "news" }) {
  const { lang, isEn, t } = useI18n();
  const [codes, setCodes] = useState<string[]>(loadWatch);
  const [rows, setRows] = useState<FeedRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [depNote, setDepNote] = useState<string | null>(null);

  const load = useCallback(async (cs: string[]) => {
    if (!cs.length) { setRows([]); return; }
    setLoading(true); setErr(null); setDepNote(null);
    try {
      // 股名（一次批量），失败则退回显示代码
      const nameOf: Record<string, string> = {};
      try {
        const quotes = await api.quote(cs.join(","));
        for (const c of cs) if (quotes[c]?.name) nameOf[c] = quotes[c].name;
      } catch { /* 忽略：无股名不影响公告/新闻 */ }

      const out: FeedRow[] = [];
      if (kind === "filings") {
        const res = await Promise.all(
          cs.map((c) => api.announcements(c).then((a) => ({ c, a })).catch(() => ({ c, a: [] as Announcement[] }))),
        );
        for (const { c, a } of res)
          for (const x of a)
            out.push({ code: c, name: nameOf[c] || c, when: x.date, title: x.title.replace(/^[^:：]*[:：]/, ""), meta: x.type, url: x.url });
      } else {
        let dep: string | null = null;
        const res = await Promise.all(
          cs.map((c) =>
            api.news(c).then((n) => ({ c, n })).catch((e) => {
              if (e instanceof ApiError && e.status === 501) dep = e.message;
              return { c, n: [] as NewsItem[] };
            }),
          ),
        );
        for (const { c, n } of res)
          for (const x of n)
            out.push({ code: c, name: nameOf[c] || c, when: x.发布时间 || "", title: x.新闻标题 || "", url: x.新闻链接 });
        if (dep && out.length === 0) setDepNote(dep);
      }
      // 按真实时间倒序：多新闻源的时间字符串格式不统一（有无秒/斜杠日期），字典序会排乱
      const ts = (s: string) => {
        const raw = (s || "").trim();
        let parsed = Date.parse(raw);
        if (Number.isNaN(parsed)) parsed = Date.parse(raw.replace(" ", "T"));
        return Number.isNaN(parsed) ? 0 : parsed;
      };
      out.sort((p, q) => ts(q.when) - ts(p.when));
      setRows(out.slice(0, MAX_ROWS));
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : t("加载失败", "Failed to load"));
    } finally {
      setLoading(false);
    }
  }, [kind, lang, t]);

  useEffect(() => { const cs = loadWatch(); setCodes(cs); load(cs); }, [load, lang]);

  const refresh = () => { const cs = loadWatch(); setCodes(cs); load(cs); };

  if (!codes.length) {
    return (
      <div className="rounded-lg border border-dashed border-border/70 p-8 text-center text-sm text-muted-foreground/70">
        {isEn ? (
          <>No watchlist stocks yet. Search for stocks in <Link to="/finance/watchlist" className="text-primary">Watchlist</Link> and add them on their detail page to see their {kind === "filings" ? "filings" : "news"} here.</>
        ) : (
          <>还没有关注股票。先到<Link to="/finance/watchlist" className="text-primary">「自选股」</Link>搜索股票，进入详情页加入自选股，这里会汇总它们的{kind === "filings" ? "公告" : "新闻"}。</>
        )}
      </div>
    );
  }

  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <Star className="h-3.5 w-3.5 text-primary/70" />
          {t(
            `关注 ${codes.length} 只 · 共 ${rows.length} 条${kind === "filings" ? "公告" : "新闻"}（近期）`,
            `${codes.length} watched · ${rows.length} recent ${kind === "filings" ? "filings" : "news items"}`,
          )}
        </span>
        <button onClick={refresh} disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50">
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          {loading ? t("拉取中…", "Loading…") : t("刷新", "Refresh")}
        </button>
      </div>

      {err && (
        <div className="mb-3 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" /> {err}
        </div>
      )}

      {depNote ? (
        <p className="py-6 text-center text-xs text-warning">{depNote}{t("（安装后新闻即可用）", " (install to enable news)")}</p>
      ) : loading && rows.length === 0 ? (
        <p className="flex items-center justify-center gap-2 py-8 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 animate-spin" />
          {t(
            `正在汇总关注股的${kind === "filings" ? "公告" : "新闻"}…`,
            `Aggregating ${kind === "filings" ? "filings" : "news"} for watchlist stocks…`,
          )}
        </p>
      ) : rows.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted-foreground/60">
          {t(
            `关注列表里的个股近期暂无${kind === "filings" ? "公告" : "新闻"}。`,
            `No recent ${kind === "filings" ? "filings" : "news"} for your watchlist stocks.`,
          )}
        </p>
      ) : (
        <div className="space-y-2">
          {rows.map((r, i) => (
            <a key={i} href={r.url || undefined} target={r.url ? "_blank" : undefined} rel="noreferrer"
              className={cn("group flex items-baseline gap-3 border-b border-border/30 pb-2 text-sm last:border-0", r.url && "cursor-pointer")}>
              <span className="w-20 shrink-0 font-mono text-xs text-muted-foreground/70">{(r.when || "").slice(kind === "filings" ? 0 : 5, kind === "filings" ? 10 : 16)}</span>
              <span className="w-16 shrink-0 truncate text-xs text-primary/90" title={r.code}>{r.name}</span>
              {kind === "filings" && r.meta && <span className="hidden w-20 shrink-0 truncate text-xs text-muted-foreground sm:block">{r.meta}</span>}
              <span className="flex-1 group-hover:text-primary">{r.title}</span>
              {r.url && <ExternalLink className="mt-0.5 h-3 w-3 shrink-0 text-muted-foreground/0 group-hover:text-primary/60" />}
            </a>
          ))}
        </div>
      )}
    </div>
  );
}

export function Intel() {
  // 当前 Tab 由路由驱动（/intel/:tab），与侧栏子栏目联动；不认识的参数回落到第一个
  const { tab: tabParam } = useParams();
  const navigate = useNavigate();
  const { t } = useI18n();
  const tab = TABS.some((item) => item.key === tabParam) ? tabParam! : TABS[0].key;
  const cur = TABS.find((item) => item.key === tab)!;

  return (
    <div>
      <PageHeader
        title={t("资讯雷达", "Intel Radar")}
        subtitle={t(
          "多来源资讯中心：AI 帮你跨源捞资讯、提炼要点",
          "Multi-source intelligence hub: aggregate feeds and distill takeaways with AI",
        )}
      />

      <div className="mb-4 flex flex-wrap gap-2">
        {TABS.map(({ key, label, labelEn, icon: Icon, integrated }) => (
          <button key={key} onClick={() => navigate(`/finance/news/${key}`)}
            className={cn("inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm transition-colors",
              tab === key ? "bg-primary/15 font-medium text-primary shadow-glow" : "text-muted-foreground hover:bg-muted/50")}>
            <Icon className="h-4 w-4" /> {t(label, labelEn)}
            {integrated && <span className="rounded-full bg-primary/20 px-1.5 py-0.5 text-[9px] font-medium text-primary">{t("集成", "Integrated")}</span>}
          </button>
        ))}
      </div>

      <GlassCard glow>
        <div className="mb-3 flex items-center gap-2">
          <cur.icon className="h-5 w-5 text-primary" />
          <h3 className="font-semibold">{t(cur.label, cur.labelEn)}</h3>
          {cur.integrated && <span className="rounded-full bg-primary/15 px-2 py-0.5 text-[10px] text-primary">investment-news</span>}
        </div>
        {cur.key === "investment-news" ? (
          <InvestmentNewsPanel />
        ) : cur.key === "filings" ? (
          <WatchlistFeed kind="filings" />
        ) : cur.key === "news" ? (
          <WatchlistFeed kind="news" />
        ) : (
          <>
            <p className="text-sm text-muted-foreground">{t(cur.desc, cur.descEn)}</p>
            <div className="mt-4 rounded-lg border border-dashed border-border/70 p-8 text-center text-sm text-muted-foreground/70">
              {t(
                "该数据源规划中——可先用右侧「Investment News」看 12 赛道公开资讯，或用「A 股公告 / 公开新闻」看关注股动态。",
                "This data source is planned — use Investment News for 12-sector public feeds, or A-Share Filings / Public News for your watchlist.",
              )}
            </div>
          </>
        )}
      </GlassCard>

      <p className="mt-3 text-[11px] text-muted-foreground/60">
        {t(
          "只做公开信息聚合、不做推荐、不预测涨跌。公告 / 新闻均来自你关注列表里个股的公开披露与公开源；赛道资讯已按合规词表过滤。今日要点由你自己配置的 AI 提炼。",
          "Public information aggregation only — no stock recommendations or price predictions. Filings and news come from public disclosures for your watchlist; sector feeds are filtered. Key takeaways are summarized by your configured AI.",
        )}
      </p>
      <Disclaimer />
    </div>
  );
}
