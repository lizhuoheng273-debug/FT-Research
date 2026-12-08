import { useEffect, useState } from "react";
import { ArrowLeft, Sparkles, Star } from "lucide-react";
import { Link, useLocation, useNavigate, useParams } from "react-router-dom";
import { GlassCard } from "@/components/ui/GlassCard";
import { MarketChart } from "@/components/market/MarketChart";
import { StockResearchTabs } from "@/components/stock/StockResearchTabs";
import type { Quote } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { useLiveStockQuote } from "@/hooks/useLiveStockQuote";
import { addCodes, loadWatch, saveWatch } from "@/lib/watchlist";
import { cn } from "@/lib/utils";

const color = (value: number) => value > 0 ? "text-danger" : value < 0 ? "text-success" : "text-muted-foreground";
const money = (value: number, isEn: boolean) => isEn
  ? (value >= 1e9 ? `${(value / 1e9).toFixed(2)}B` : value >= 1e6 ? `${(value / 1e6).toFixed(2)}M` : value.toLocaleString("en-US"))
  : (value >= 1e8 ? `${(value / 1e8).toFixed(2)} 亿` : value >= 1e4 ? `${(value / 1e4).toFixed(2)} 万` : value.toLocaleString());
const volume = (hands: number, isEn: boolean) => isEn
  ? (hands >= 1e6 ? `${(hands / 1e6).toFixed(2)}M lots` : hands >= 1e3 ? `${(hands / 1e3).toFixed(1)}K lots` : `${hands.toLocaleString("en-US")} lots`)
  : (hands >= 1e4 ? `${(hands / 1e4).toFixed(2)} 万手` : `${hands.toLocaleString()} 手`);
const pct = (value: number) => `${value > 0 ? "+" : ""}${value.toFixed(2)}%`;

function DetailHeader({ liveQuote, quoteError, code, fallbackName, from, onBack, onWatch, watched }: { liveQuote: Quote | null; quoteError: boolean; code: string; fallbackName: string; from: string; onBack: () => void; onWatch: () => void; watched: boolean }) {
  const { isEn, t } = useI18n();
  const metrics = liveQuote ? [
    [t("开盘", "Open"), liveQuote.open],
    [t("最高", "High"), liveQuote.high],
    [t("最低", "Low"), liveQuote.low],
    [t("昨收", "Prev Close"), liveQuote.last_close],
    [t("成交量", "Volume"), volume(liveQuote.volume, isEn)],
    [t("成交额", "Turnover"), money(liveQuote.amount_wan * 10_000, isEn)],
    [t("换手率", "Turnover Rate"), `${liveQuote.turnover_pct}%`],
  ] : [];
  return <GlassCard glow className="mb-4">
    <div className="mb-4 grid grid-cols-[auto_1fr_auto] items-start gap-2 sm:items-center">
      <button onClick={onBack} className="inline-flex items-center gap-1 rounded-md border border-border/60 px-2.5 py-1.5 text-xs text-muted-foreground hover:text-foreground"><ArrowLeft className="h-3.5 w-3.5" /><span className="hidden sm:inline">{t("返回", "Back")}</span></button>
      <div className="min-w-0 text-center">
        <h1 className="truncate text-xl font-bold">{liveQuote?.name || fallbackName || code}</h1>
        <p className="font-mono text-xs text-muted-foreground">{code} · {t("A股", "A-Share")}</p>
        {liveQuote ? <p className={cn("mt-1 font-mono text-lg font-bold", color(liveQuote.change_pct))}>{liveQuote.price.toFixed(2)} <span className="ml-1 text-base">{pct(liveQuote.change_pct)}</span></p> : quoteError ? <p className="mt-1 text-xs text-warning">{t("实时行情暂不可用", "Live quote unavailable")}</p> : <p className="mt-1 text-xs text-muted-foreground">{t("实时行情加载中…", "Loading live quote…")}</p>}
      </div>
      <div className="flex items-center gap-1.5"><button onClick={onWatch} aria-label={watched ? t("取消自选股", "Remove from watchlist") : t("加入自选股", "Add to watchlist")} className={cn("inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs", watched ? "border-primary/50 bg-primary/10 text-primary" : "border-border/60 text-muted-foreground hover:text-primary")}><Star className={cn("h-3.5 w-3.5", watched && "fill-current")} /><span>{watched ? t("已加入自选股", "In Watchlist") : t("加入自选股", "Add to Watchlist")}</span></button><Link to={`/finance/ai?source=stock&code=${code}`} state={{ from }} className="inline-flex items-center gap-1.5 rounded-lg bg-primary/15 px-3 py-1.5 text-sm font-medium text-primary shadow-glow transition-colors hover:bg-primary/25"><Sparkles className="h-4 w-4" /><span className="hidden sm:inline">{t("让 AI 读这只", "Ask AI")}</span><span className="sm:hidden">{t("问 AI", "AI")}</span></Link></div>
    </div>
    {metrics.length > 0 && <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-7">{metrics.map(([label, value]) => <div key={label} className="min-w-0 rounded-lg bg-muted/30 p-3"><p className="truncate text-xs text-muted-foreground">{label}</p><p className="mt-0.5 truncate font-mono text-sm font-bold">{value}</p></div>)}</div>}
  </GlassCard>;
}

export function StockDetail() {
  const { t } = useI18n();
  const { code: routeCode = "" } = useParams();
  const code = routeCode.replace(/[^\d]/g, "").slice(0, 6);
  const navigate = useNavigate();
  const location = useLocation();
  const [chartName, setChartName] = useState("");
  const { quote: liveQuote, error: quoteError } = useLiveStockQuote(code);
  const [watch, setWatch] = useState(() => loadWatch().includes(code));
  useEffect(() => { setWatch(loadWatch().includes(code)); }, [code]);
  const toggleWatch = () => {
    const current = loadWatch();
    if (current.includes(code)) { const next = current.filter((item) => item !== code); saveWatch(next); setWatch(false); }
    else { const next = addCodes(current, code).next; saveWatch(next); setWatch(true); }
  };
  const back = () => navigate(-1);
  return <div className="min-w-0">
    <DetailHeader liveQuote={liveQuote} quoteError={quoteError} fallbackName={chartName} code={code} from={location.pathname + location.search} onBack={back} onWatch={toggleWatch} watched={watch} />
    <h2 className="sr-only">{chartName || code}{t("行情图表", " Price Chart")}</h2>
    <MarketChart asset="stock" code={code} onData={(data) => setChartName(data?.name || "")} />
    <StockResearchTabs key={code} code={code} stockName={liveQuote?.name || chartName || code} />
  </div>;
}
