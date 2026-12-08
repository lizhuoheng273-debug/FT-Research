import { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, RefreshCw } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import { EChart, type DataZoomEvent } from "@/components/ui/EChart";
import { api, type ChartPeriod, type MarketChart as MarketChartData } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import {
  mergeHistoryPoints, restoreZoomWindow, shouldLoadFullHistory, visibleWindowTimes,
} from "@/lib/marketChartHistory";
import { cn } from "@/lib/utils";

const periods: { key: ChartPeriod; label: string; labelEn: string }[] = [
  { key: "intraday", label: "分时", labelEn: "Intraday" },
  { key: "five_day", label: "五日", labelEn: "5D" },
  { key: "daily", label: "日K", labelEn: "Daily" },
  { key: "weekly", label: "周K", labelEn: "Weekly" },
  { key: "monthly", label: "月K", labelEn: "Monthly" },
];
const red = "#ef4444";
const green = "#22c55e";

const isTradingTime = () => {
  const now = new Date();
  const minutes = now.getHours() * 60 + now.getMinutes();
  return now.getDay() > 0 && now.getDay() < 6 && ((minutes >= 570 && minutes <= 690) || (minutes >= 780 && minutes <= 900));
};

function movingAverage(values: number[], size: number) {
  return values.map((_, index) => {
    if (index + 1 < size) return "-";
    const slice = values.slice(index + 1 - size, index + 1);
    return Number((slice.reduce((sum, value) => sum + value, 0) / size).toFixed(2));
  });
}

type ZoomWindow = { startValue: number; endValue: number };

function chartOption(data: MarketChartData, zoomWindow?: ZoomWindow, isEn = false) {
  const points = data.points;
  const labels = points.map((point) => data.period === "intraday" || data.period === "five_day" ? point.time.slice(5, 16) : point.time.slice(5, 10));
  if (data.period === "intraday" || data.period === "five_day") {
    const averages = points.map((point) => point.average);
    const validAverages = averages.filter((value) => Number.isFinite(value));
    const series: Array<Record<string, unknown>> = [
      { name: isEn ? "Price" : "现价", type: "line", data: points.map((point) => point.close), smooth: true, showSymbol: false, lineStyle: { color: red, width: 2 }, itemStyle: { color: red } },
    ];
    if (data.asset === "stock" && validAverages.length > 0) {
      series.push({ name: isEn ? "Avg" : "均价", type: "line", data: averages, smooth: true, showSymbol: false, lineStyle: { color: "#f59e0b", type: "dashed" } });
    }
    return {
      animation: false,
      grid: { left: 48, right: 18, top: 24, bottom: 30 },
      tooltip: { trigger: "axis", axisPointer: { type: "cross" }, valueFormatter: (value: number) => value?.toFixed?.(2) ?? "—" },
      xAxis: { type: "category", data: labels, boundaryGap: false, axisLabel: { color: "#94a3b8", hideOverlap: true } },
      yAxis: [{ type: "value", scale: true, axisLabel: { color: "#94a3b8" }, splitLine: { lineStyle: { color: "#33415555" } } }],
      series,
    };
  }
  const candles = points.map((point) => [point.open, point.close, point.low, point.high]);
  const closes = points.map((point) => point.close);
  const initialWindow = zoomWindow || (data.period === "daily" ? { startValue: Math.max(0, points.length - 30), endValue: Math.max(0, points.length - 1) } : {});
  return {
    animation: false,
    axisPointer: { link: [{ xAxisIndex: "all" }], label: { backgroundColor: "#64748b" } },
    grid: [{ left: 48, right: 18, top: 24, height: "62%" }, { left: 48, right: 18, top: "72%", height: "18%" }],
    tooltip: {
      trigger: "axis", axisPointer: { type: "cross" },
      formatter: (params: Array<{ dataIndex: number; seriesName: string; value: unknown }>) => {
        const index = params[0]?.dataIndex ?? 0;
        const point = points[index];
        if (!point) return "";
        return isEn
          ? `${point.time}<br/>O ${point.open.toFixed(2)}  H ${point.high.toFixed(2)}  L ${point.low.toFixed(2)}  C ${point.close.toFixed(2)}<br/>Vol ${point.volume.toLocaleString("en-US")}  Amt ${point.amount.toLocaleString("en-US")}`
          : `${point.time}<br/>开 ${point.open.toFixed(2)}　高 ${point.high.toFixed(2)}　低 ${point.low.toFixed(2)}　收 ${point.close.toFixed(2)}<br/>量 ${point.volume.toLocaleString()}　额 ${point.amount.toLocaleString()}`;
      },
    },
    xAxis: [
      { type: "category", data: labels, boundaryGap: true, axisLabel: { color: "#94a3b8", hideOverlap: true }, axisPointer: { show: true } },
      { type: "category", data: labels, gridIndex: 1, boundaryGap: true, axisLabel: { show: false } },
    ],
    yAxis: [
      { type: "value", scale: true, axisLabel: { color: "#94a3b8" }, splitLine: { lineStyle: { color: "#33415555" } } },
      { type: "value", gridIndex: 1, splitNumber: 2, axisLabel: { color: "#94a3b8" }, splitLine: { show: false } },
    ],
    dataZoom: [{ type: "inside", xAxisIndex: [0, 1], ...initialWindow }, { type: "slider", xAxisIndex: [0, 1], ...initialWindow, height: 16, bottom: 2, borderColor: "#334155" }],
    series: [
      { name: isEn ? "Candles" : "K线", type: "candlestick", data: candles, itemStyle: { color: red, color0: green, borderColor: red, borderColor0: green } },
      { name: "MA5", type: "line", data: movingAverage(closes, 5), showSymbol: false, lineStyle: { color: "#f59e0b", width: 1.2 } },
      { name: "MA10", type: "line", data: movingAverage(closes, 10), showSymbol: false, lineStyle: { color: "#38bdf8", width: 1.2 } },
      { name: "MA20", type: "line", data: movingAverage(closes, 20), showSymbol: false, lineStyle: { color: "#a78bfa", width: 1.2 } },
      { name: "MA60", type: "line", data: movingAverage(closes, 60), showSymbol: false, lineStyle: { color: "#f472b6", width: 1.2 } },
      { name: isEn ? "Volume" : "成交量", type: "bar", xAxisIndex: 1, yAxisIndex: 1, data: points.map((point) => ({ value: point.volume, itemStyle: { color: point.close >= point.open ? `${red}99` : `${green}99` } })) },
    ],
  };
}

interface Props {
  asset: "stock" | "index" | "global_index";
  code: string;
  defaultPeriod?: ChartPeriod;
  onData?: (data: MarketChartData | null) => void;
}

export function MarketChart({ asset, code, defaultPeriod, onData }: Props) {
  const { lang, isEn, t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const availablePeriods = asset === "global_index" ? periods.filter((item) => item.key !== "intraday" && item.key !== "five_day") : periods;
  const fromUrl = searchParams.get("period");
  const fallbackPeriod: ChartPeriod = defaultPeriod && availablePeriods.some((item) => item.key === defaultPeriod)
    ? defaultPeriod
    : asset === "global_index"
      ? "daily"
      : "intraday";
  const initialPeriod: ChartPeriod = availablePeriods.some((item) => item.key === fromUrl) ? (fromUrl as ChartPeriod) : fallbackPeriod;
  const [period, setPeriod] = useState<ChartPeriod>(initialPeriod);
  const [data, setData] = useState<MarketChartData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [zoomWindow, setZoomWindow] = useState<ZoomWindow | undefined>();
  const [visible, setVisible] = useState(() => typeof document === "undefined" || document.visibilityState === "visible");
  const requestIdRef = useRef(0);
  const historyRequestRef = useRef(false);

  const load = async (reset = false, force = false, scope: "recent" | "full" = "recent") => {
    const requestId = ++requestIdRef.current;
    if (reset) {
      historyRequestRef.current = false;
      setData(null); setZoomWindow(undefined); setHistoryError(null); onData?.(null);
    }
    setLoading(true); setError(null);
    try {
      const next = await api.marketChart(asset, code, period, "qfq", force, scope);
      if (requestId !== requestIdRef.current) return;
      setData(next); onData?.(next);
    } catch (reason) {
      if (requestId === requestIdRef.current) setError(reason instanceof Error ? reason.message : t("图表数据暂不可用", "Chart data is temporarily unavailable"));
    } finally {
      if (requestId === requestIdRef.current) setLoading(false);
    }
  };

  const loadFullHistory = async (startTime?: string, endTime?: string, force = false) => {
    if (historyRequestRef.current || (!force && data?.history?.complete) || !data) return;
    const requestId = requestIdRef.current;
    historyRequestRef.current = true;
    setLoadingHistory(true);
    setHistoryError(null);
    try {
      const full = await api.marketChart(asset, code, period, "qfq", force, "full");
      if (requestId !== requestIdRef.current) return;
      const points = mergeHistoryPoints(data.points, full.points);
      const next = { ...full, points };
      setZoomWindow(restoreZoomWindow(points.map((point) => point.time), startTime, endTime));
      setData(next);
      onData?.(next);
    } catch (reason) {
      if (requestId === requestIdRef.current) {
        setHistoryError(reason instanceof Error ? reason.message : t("更早历史暂时不可用", "Earlier history is temporarily unavailable"));
      }
    } finally {
      if (requestId === requestIdRef.current) {
        historyRequestRef.current = false;
        setLoadingHistory(false);
      }
    }
  };

  const onZoom = (event: DataZoomEvent) => {
    if (!data) return;
    const detail = event.batch?.[0] || event;
    const start = Number(detail.start ?? 0);
    const end = Number(detail.end ?? 100);
    const anchors = visibleWindowTimes(data.points.map((point) => point.time), start, end);
    const restored = restoreZoomWindow(data.points.map((point) => point.time), anchors?.startTime, anchors?.endTime);
    if (restored) setZoomWindow(restored);
    if (shouldLoadFullHistory(period, start, Boolean(data.history?.complete), loadingHistory)) {
      void loadFullHistory(anchors?.startTime, anchors?.endTime);
    }
  };

  const refreshChart = () => {
    if (!data?.history?.complete) { void load(false, true); return; }
    const startTime = zoomWindow ? data.points[zoomWindow.startValue]?.time : data.points[0]?.time;
    const endTime = zoomWindow ? data.points[zoomWindow.endValue]?.time : data.points[data.points.length - 1]?.time;
    void loadFullHistory(startTime, endTime, true);
  };

  useEffect(() => {
    void load(true);
    return () => { requestIdRef.current += 1; historyRequestRef.current = false; };
  }, [asset, code, period, lang]);
  useEffect(() => {
    const next = searchParams.get("period");
    const restored: ChartPeriod = availablePeriods.some((item) => item.key === next) ? (next as ChartPeriod) : fallbackPeriod;
    setPeriod((current) => current === restored ? current : restored);
  }, [searchParams, asset, fallbackPeriod]);
  useEffect(() => {
    const onVisibility = () => setVisible(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, []);
  useEffect(() => {
    if (!visible || !["intraday", "five_day"].includes(period) || !isTradingTime()) return;
    const timer = window.setInterval(() => { if (document.visibilityState === "visible" && isTradingTime()) void load(); }, 15_000);
    return () => window.clearInterval(timer);
  }, [asset, code, period, visible]);

  const option = useMemo(() => data ? chartOption(data, zoomWindow, isEn) : null, [data, zoomWindow, isEn]);
  return <div className="rounded-xl border border-border/60 bg-muted/10 p-3 sm:p-4">
    <div className="flex flex-wrap items-center gap-2">
      <div className="flex min-w-0 flex-1 flex-wrap gap-1 rounded-lg bg-muted/30 p-1">
        {availablePeriods.map((item) => <button key={item.key} onClick={() => {
          const next = new URLSearchParams(searchParams);
          if (item.key === fallbackPeriod) next.delete("period"); else next.set("period", item.key);
          setSearchParams(next, { replace: true });
          setPeriod(item.key);
        }} className={cn("rounded-md px-3 py-1.5 text-xs", period === item.key ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground")}>{isEn ? item.labelEn : item.label}</button>)}
      </div>
      <button type="button" onClick={refreshChart} disabled={loading || loadingHistory} aria-busy={loading || loadingHistory} aria-label={loading || loadingHistory ? t("正在刷新图表", "Refreshing chart") : t("刷新图表", "Refresh chart")} className="rounded-md p-2 text-muted-foreground hover:text-primary disabled:opacity-50" title={t("刷新图表", "Refresh chart")}><RefreshCw className={cn("h-4 w-4", (loading || loadingHistory) && "animate-spin")} /></button>
    </div>
    {data?.stale && <p className="mt-2 text-xs text-warning">{t("当前为最近一次真实行情缓存，可能已过期。", "Showing the latest cached market data, which may be stale.")}</p>}
    {error && <p className="mt-3 flex items-center gap-1 text-xs text-warning"><AlertCircle className="h-3.5 w-3.5" />{error} · {t("可点击刷新重试", "Click refresh to retry")}</p>}
    {historyError && <p className="mt-3 flex items-center gap-1 text-xs text-warning"><AlertCircle className="h-3.5 w-3.5" />{t("更早历史暂时不可用 · 可再次向左拖动重试", "Earlier history unavailable · Drag left again to retry")}</p>}
    {loadingHistory && <p className="mt-2 text-xs text-muted-foreground">{t("正在加载更早历史数据…", "Loading earlier history…")}</p>}
    {option ? <EChart option={option} height={390} onDataZoom={onZoom} /> : <div className="flex h-[390px] items-center justify-center text-sm text-muted-foreground">{loading ? t("图表加载中…", "Loading chart…") : t("暂无图表数据", "No chart data available")}</div>}
    <p className="mt-2 text-[11px] text-muted-foreground/60">{t("来源：", "Source: ")}{data?.source || "—"} · {t("更新时间：", "Updated: ")}{data?.fetchedAt ? new Date(data.fetchedAt).toLocaleString(isEn ? "en-US" : "zh-CN") : "—"}{data?.stale ? t(" · 缓存/过期", " · Cached/Stale") : ""}</p>
  </div>;
}
