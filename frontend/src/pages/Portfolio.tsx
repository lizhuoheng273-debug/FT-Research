import { useState, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { Plus, ShieldCheck, RefreshCw, Loader2, Trash2, AlertCircle } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { GlassCard } from "@/components/ui/GlassCard";
import { AskAiButton } from "@/components/ui/AskAiButton";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { api, ApiError, type PortfolioData } from "@/lib/api";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { StockSearchInput } from "@/components/stock/StockSearchInput";

const REFRESH_MS = 30 * 60 * 1000; // 每半小时自动刷新
const pnlColor = (v: number) => (v > 0 ? "text-danger" : v < 0 ? "text-success" : "text-muted-foreground");

export function Portfolio() {
  const navigate = useNavigate();
  const { lang, isEn, t } = useI18n();
  const locale = isEn ? "en-US" : "zh-CN";
  const fmt = (v: number) => v.toLocaleString(locale, { maximumFractionDigits: 2 });
  // 单价类（现价/成本/清仓价）最多 4 位小数：ETF/基金常见 3-4 位，截断成 2 位会与市值/盈亏对不上账
  const fmtPx = (v: number) => v.toLocaleString(locale, { maximumFractionDigits: 4 });

  const [data, setData] = useState<PortfolioData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [code, setCode] = useState("");
  const [shares, setShares] = useState("");
  const [cost, setCost] = useState("");
  const [adding, setAdding] = useState(false);
  // 清仓录入
  const [cCode, setCCode] = useState("");
  const [cDate, setCDate] = useState("");
  const [cPrice, setCPrice] = useState("");
  const [cShares, setCShares] = useState("");
  const [cCost, setCCost] = useState("");
  const [closing, setClosing] = useState(false);

  const load = useCallback(async (manual = false) => {
    if (manual) setRefreshing(true);
    try {
      setData(manual ? await api.refreshPortfolio() : await api.portfolio());
      setErr(null);
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : t("加载失败", "Failed to load"));
    } finally {
      if (manual) setRefreshing(false);
    }
  }, [lang, t]);

  useEffect(() => {
    load();
    const timer = setInterval(() => load(), REFRESH_MS); // 每半小时自动刷新
    return () => clearInterval(timer);
  }, [load, lang]);

  const add = async (requestedCode = code) => {
    const normalizedCode = requestedCode.trim();
    if (!/^\d{6}$/.test(normalizedCode)) { setErr(t("请输入 6 位股票代码", "Please enter a 6-digit stock code")); return; }
    const s = parseFloat(shares), c = parseFloat(cost);
    if (!(s > 0) || !Number.isFinite(c)) {
      setErr(t("数量须大于 0，成本价请填数字（可为负）", "Shares must be > 0, and cost price must be a valid number (can be negative)"));
      return;
    }
    setAdding(true); setErr(null);
    try {
      setData(await api.addHolding(normalizedCode, s, c));
      setCode(""); setShares(""); setCost("");
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : t("添加失败", "Failed to add holding"));
    } finally {
      setAdding(false);
    }
  };

  const remove = async (c: string) => {
    try { setData(await api.removeHolding(c)); } catch { /* ignore */ }
  };

  const addClose = async (requestedCode = cCode) => {
    const normalizedCode = requestedCode.trim();
    if (!/^\d{6}$/.test(normalizedCode)) { setErr(t("清仓记录：请输入 6 位代码", "Closed position: please enter a 6-digit code")); return; }
    const p = parseFloat(cPrice), s = parseFloat(cShares), c = parseFloat(cCost);
    if (!cDate) { setErr(t("请选清仓日期", "Please select a close date")); return; }
    if (!(p > 0) || !(s > 0) || !Number.isFinite(c)) {
      setErr(t("清仓价 / 股数须大于 0，成本请填数字（可为负）", "Exit price and shares must be > 0; cost must be a valid number (can be negative)"));
      return;
    }
    setClosing(true); setErr(null);
    try {
      setData(await api.closePosition(normalizedCode, cDate, p, s, c));
      setCCode(""); setCDate(""); setCPrice(""); setCShares(""); setCCost("");
    } catch (e) {
      setErr(e instanceof ApiError ? e.message : t("添加清仓记录失败", "Failed to record closed position"));
    } finally {
      setClosing(false);
    }
  };

  const removeClosed = async (i: number) => {
    try { setData(await api.removeClosed(i)); } catch { /* ignore */ }
  };

  const holdings = data?.holdings || [];
  const totals = data?.totals;
  const closed = data?.closed || [];

  const aiContext = totals
    ? isEn
      ? `My Holdings (local data):\n` +
        holdings.map((h) => `${h.name}(${h.code}) ${h.shares} shares, cost ${h.cost}, price ${h.price}, P&L ${h.pnl} (${h.pnl_pct}%)`).join("\n") +
        `\nSummary: Market Value ${totals.market_value}, Total P&L ${totals.pnl} (${totals.pnl_pct}%)`
      : `我的持仓（本地数据）：\n` + holdings.map((h) => `${h.name}(${h.code}) ${h.shares}股 成本${h.cost} 现价${h.price} 浮盈${h.pnl}(${h.pnl_pct}%)`).join("\n") +
        `\n汇总：市值${totals.market_value} 总浮盈${totals.pnl}(${totals.pnl_pct}%)`
    : t("我的持仓：暂无记录。", "My Holdings: No records yet.");

  return (
    <div>
      <PageHeader
        title={t("我的持仓", "My Portfolio")}
        subtitle={t("自己录、存在本地，实时看浮动盈亏", "Log holdings locally and track unrealized P&L in real time")}
        actions={
          <div className="flex items-center gap-2">
            {holdings.length > 0 && (
              <AskAiButton
                context={aiContext}
                label={t("让 AI 看我的持仓", "Analyze Portfolio with AI")}
                suggestions={
                  isEn
                    ? ["Which sectors is my portfolio concentrated in?", "What structural risks exist?", "Help me review my allocation"]
                    : ["我的持仓集中在哪些方向", "结构上有什么风险", "帮我梳理一下"]
                }
              />
            )}
            <button onClick={() => load(true)} disabled={refreshing}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50">
              {refreshing ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
              {t("刷新", "Refresh")}
            </button>
          </div>
        }
      />

      <div className="mb-4 flex items-start gap-2 rounded-lg border border-success/25 bg-success/5 p-3 text-xs text-muted-foreground">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-success" />
        <span>
          {isEn ? (
            <>Holdings are <b className="text-foreground">stored locally only</b> — never uploaded or committed. Quotes auto-refresh every 30 minutes or on demand. This tool does not recommend stocks or give advice; it only keeps your own ledger clear.</>
          ) : (
            <>持仓<b className="text-foreground">只存在你本地</b>，不上传、不进仓库。行情每半小时自动刷新，也可手动刷新。本产品不提供标的、不给建议，只帮你把自己的账理清楚。</>
          )}
        </span>
      </div>

      {/* 汇总 */}
      {totals && holdings.length > 0 && (
        <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
          {[
            { k: t("总市值", "Market Value"), v: fmt(totals.market_value), c: "text-foreground" },
            { k: t("总成本", "Total Cost"), v: fmt(totals.cost), c: "text-foreground" },
            { k: t("浮动盈亏", "Unrealized P&L"), v: (totals.pnl > 0 ? "+" : "") + fmt(totals.pnl), c: pnlColor(totals.pnl) },
            { k: t("盈亏比例", "P&L %"), v: (totals.pnl_pct > 0 ? "+" : "") + totals.pnl_pct + "%", c: pnlColor(totals.pnl) },
          ].map((m) => (
            <GlassCard key={m.k} className="p-3">
              <p className="text-xs text-muted-foreground">{m.k}</p>
              <p className={cn("mt-1 font-mono text-lg font-bold", m.c)}>{m.v}</p>
            </GlassCard>
          ))}
        </div>
      )}

      {/* 录入 */}
      <GlassCard className="mb-4">
        <h3 className="mb-3 text-sm font-semibold">{t("添加持仓", "Add Holding")}</h3>
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">{t("股票代码", "Stock Code")}</label>
            <StockSearchInput
              value={code}
              onChange={setCode}
              onSelect={(result) => navigate(`/finance/stocks/${result.code}`)}
              onSubmitCode={(value) => void add(value)}
              placeholder={t("股票名称或 6 位代码", "Stock name or 6-digit code")}
              className="w-40"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">{t("数量（股）", "Shares")}</label>
            <input value={shares} onChange={(e) => setShares(e.target.value.replace(/[^\d.]/g, ""))} placeholder={t("如 100", "e.g. 100")}
              className="w-28 rounded-lg border border-border bg-input px-3 py-2 text-sm text-input-foreground outline-none placeholder:text-input-placeholder focus:border-primary/50" />
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">{t("成本价", "Cost Price")}</label>
            <input value={cost} onChange={(e) => setCost(e.target.value.replace(/[^\d.-]/g, "").replace(/(?!^)-/g, ""))} placeholder={t("如 12.5，可负", "e.g. 12.5 (neg. ok)")}
              className="w-28 rounded-lg border border-border bg-input px-3 py-2 text-sm text-input-foreground outline-none placeholder:text-input-placeholder focus:border-primary/50" />
          </div>
          <button onClick={() => void add()} disabled={adding}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary/15 px-4 py-2 text-sm font-medium text-primary shadow-glow hover:bg-primary/25 disabled:opacity-50">
            {adding ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} {t("添加", "Add")}
          </button>
        </div>
        <p className="mt-2 text-[11px] text-muted-foreground/60">
          {t("同一代码再次添加会按加权平均成本合并（加仓）。", "Adding the same code again merges positions by weighted average cost.")}
        </p>
      </GlassCard>

      {err && (
        <div className="mb-4 flex items-center gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          <AlertCircle className="h-4 w-4 shrink-0" /> {err}
        </div>
      )}

      {/* 持仓表 */}
      <GlassCard glow>
        <div className="mb-2 flex items-center justify-between">
          <h3 className="font-semibold">{t("持仓明细", "Holdings")}</h3>
          {data?.updated && <span className="text-xs text-muted-foreground/60">{t(`更新于 ${data.updated}`, `Updated ${data.updated}`)}</span>}
        </div>
        {holdings.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted-foreground/60">
            {t("还没有持仓记录，用上面的表单添加一笔。", "No holdings yet. Add your first position using the form above.")}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border/50 text-left text-xs text-muted-foreground">
                  {[
                    t("名称", "Name"),
                    t("现价", "Price"),
                    t("数量", "Shares"),
                    t("成本", "Cost"),
                    t("市值", "Mkt Value"),
                    t("浮动盈亏", "Unrealized P&L"),
                    t("盈亏%", "P&L %"),
                    "",
                  ].map((h, idx) => (
                    <th key={idx} className="whitespace-nowrap px-2 py-2 font-medium">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {holdings.map((h) => (
                  <tr key={h.code} className="border-b border-border/30">
                    <td className="px-2 py-2.5">
                      <span className="font-medium">{h.name}</span>
                      <span className="ml-1.5 font-mono text-xs text-muted-foreground/60">{h.code}</span>
                    </td>
                    <td className="px-2 py-2.5 font-mono">{fmtPx(h.price)}</td>
                    <td className="px-2 py-2.5 font-mono text-muted-foreground">{fmt(h.shares)}</td>
                    <td className="px-2 py-2.5 font-mono text-muted-foreground">{fmtPx(h.cost)}</td>
                    <td className="px-2 py-2.5 font-mono">{fmt(h.market_value)}</td>
                    <td className={cn("px-2 py-2.5 font-mono", pnlColor(h.pnl))}>{h.pnl > 0 ? "+" : ""}{fmt(h.pnl)}</td>
                    <td className={cn("px-2 py-2.5 font-mono", pnlColor(h.pnl))}>{h.pnl_pct > 0 ? "+" : ""}{h.pnl_pct}%</td>
                    <td className="px-2 py-2.5">
                      <button
                        onClick={() => remove(h.code)}
                        className="text-muted-foreground/50 hover:text-destructive"
                        title={t("删除", "Delete")}
                        aria-label={t("删除", "Delete")}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>

      {/* 清仓录入 */}
      <GlassCard className="mb-4 mt-6">
        <h3 className="mb-3 text-sm font-semibold">{t("添加清仓记录", "Record Closed Position")}</h3>
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">{t("股票代码", "Stock Code")}</label>
            <StockSearchInput
              value={cCode}
              onChange={setCCode}
              onSelect={(result) => navigate(`/finance/stocks/${result.code}`)}
              onSubmitCode={(value) => void addClose(value)}
              placeholder={t("股票名称或 6 位代码", "Stock name or 6-digit code")}
              className="w-36"
            />
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">{t("清仓日期", "Close Date")}</label>
            <input type="date" value={cDate} onChange={(e) => setCDate(e.target.value)}
              className="rounded-lg border border-border bg-input px-3 py-2 text-sm text-input-foreground outline-none placeholder:text-input-placeholder focus:border-primary/50" />
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">{t("清仓价", "Exit Price")}</label>
            <input value={cPrice} onChange={(e) => setCPrice(e.target.value.replace(/[^\d.]/g, ""))} placeholder={t("卖出价", "Sell price")}
              className="w-24 rounded-lg border border-border bg-input px-3 py-2 text-sm text-input-foreground outline-none placeholder:text-input-placeholder focus:border-primary/50" />
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">{t("股数", "Shares")}</label>
            <input value={cShares} onChange={(e) => setCShares(e.target.value.replace(/[^\d.]/g, ""))} placeholder={t("如 100", "e.g. 100")}
              className="w-24 rounded-lg border border-border bg-input px-3 py-2 text-sm text-input-foreground outline-none placeholder:text-input-placeholder focus:border-primary/50" />
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">{t("买入成本", "Entry Cost")}</label>
            <input value={cCost} onChange={(e) => setCCost(e.target.value.replace(/[^\d.-]/g, "").replace(/(?!^)-/g, ""))} placeholder={t("成本价，可负", "Cost (neg. ok)")}
              className="w-24 rounded-lg border border-border bg-input px-3 py-2 text-sm text-input-foreground outline-none placeholder:text-input-placeholder focus:border-primary/50" />
          </div>
          <button onClick={() => void addClose()} disabled={closing}
            className="inline-flex items-center gap-1.5 rounded-lg bg-primary/15 px-4 py-2 text-sm font-medium text-primary shadow-glow hover:bg-primary/25 disabled:opacity-50">
            {closing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />} {t("记录", "Record")}
          </button>
        </div>
      </GlassCard>

      {/* 已清仓列表 */}
      <div className="mb-2 flex items-center justify-between">
        <h3 className="text-sm font-semibold text-muted-foreground">{t("已清仓", "Closed Positions")}</h3>
        {closed.length > 0 && data && (
          <span className="text-sm">
            {t("已实现盈亏合计", "Total Realized P&L")}{" "}
            <b className={cn("font-mono", pnlColor(data.realized_pnl))}>{data.realized_pnl > 0 ? "+" : ""}{fmt(data.realized_pnl)}</b>
          </span>
        )}
      </div>
      <GlassCard>
        {closed.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground/60">
            {t("还没有清仓记录。卖出后在上面记一笔，作为已实现盈亏的历史。", "No closed positions yet. Record exits above to track realized P&L history.")}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-border/50 text-left text-xs text-muted-foreground">
                  {[
                    t("名称", "Name"),
                    t("清仓日期", "Close Date"),
                    t("清仓价", "Exit Price"),
                    t("股数", "Shares"),
                    t("成本", "Cost"),
                    t("已实现盈亏", "Realized P&L"),
                    t("盈亏%", "P&L %"),
                    "",
                  ].map((h, idx) => (
                    <th key={idx} className="whitespace-nowrap px-2 py-2 font-medium">{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {closed.map((c, i) => (
                  <tr key={i} className="border-b border-border/30">
                    <td className="px-2 py-2.5">
                      <span className="font-medium">{c.name}</span>
                      <span className="ml-1.5 font-mono text-xs text-muted-foreground/60">{c.code}</span>
                    </td>
                    <td className="px-2 py-2.5 font-mono text-muted-foreground">{c.date}</td>
                    <td className="px-2 py-2.5 font-mono">{fmtPx(c.price)}</td>
                    <td className="px-2 py-2.5 font-mono text-muted-foreground">{fmt(c.shares)}</td>
                    <td className="px-2 py-2.5 font-mono text-muted-foreground">{fmtPx(c.cost)}</td>
                    <td className={cn("px-2 py-2.5 font-mono", pnlColor(c.pnl))}>{c.pnl > 0 ? "+" : ""}{fmt(c.pnl)}</td>
                    <td className={cn("px-2 py-2.5 font-mono", pnlColor(c.pnl))}>{c.pnl_pct > 0 ? "+" : ""}{c.pnl_pct}%</td>
                    <td className="px-2 py-2.5">
                      <button
                        onClick={() => removeClosed(i)}
                        className="text-muted-foreground/50 hover:text-destructive"
                        title={t("删除", "Delete")}
                        aria-label={t("删除", "Delete")}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </GlassCard>

      <Disclaimer />
    </div>
  );
}
