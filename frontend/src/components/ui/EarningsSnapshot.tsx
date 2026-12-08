// 财报速览：把最新财报 + 前向一致预期 + 估值分位，用「结论先行」的结构收拢成一张速览卡。
// 纯前端计算（数据都已在个股页 state 里）。合规：只客观机械分档陈述事实，不推荐、不预测、不评级。
// 「结论先行 + 信号标签」的排版纪律借鉴自 anthropics/financial-services 的 equity-research skill，
// 但剔除其评级/目标价，只保留 A 股客观指标。

import { ClipboardList } from "lucide-react";
import { GlassCard } from "@/components/ui/GlassCard";
import { useI18n } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import type { Valuation, Financials, ValPercentile } from "@/lib/api";

// 从含单位/符号的字符串里取数（"+15.2%" → 15.2；取不到 → null）。
const num = (s: string | number | null | undefined): number | null => {
  if (s == null) return null;
  const n = parseFloat(String(s).replace(/[^0-9.\-]/g, ""));
  return Number.isNaN(n) ? null : n;
};

// A股红涨绿跌：正=红 负=绿。
const yoyColor = (s: string | null | undefined) => {
  const n = num(s);
  return n == null ? "text-muted-foreground" : n > 0 ? "text-danger" : n < 0 ? "text-success" : "text-muted-foreground";
};

interface Props {
  val: Valuation;
  fin: Financials | null;
  pctl: ValPercentile | null;
}

export function EarningsSnapshot({ val, fin, pctl }: Props) {
  const { isEn, t } = useI18n();
  if (!fin || (!fin.revenue && !fin.net_profit)) return null;

  const revYoy = num(fin.revenue_yoy);
  const npYoy = num(fin.net_profit_yoy);
  const roe = num(fin.roe);
  const pePctile = pctl?.metrics.pe_ttm?.percentile ?? null;

  // 信号标签（客观机械分档，不含买卖倾向）。
  const tags: string[] = [];
  if (revYoy != null) {
    tags.push(
      revYoy >= 30
        ? t("营收高增长", "High Revenue Growth")
        : revYoy >= 0
          ? t("营收正增长", "Positive Revenue Growth")
          : t("营收下滑", "Revenue Decline"),
    );
  }
  if (revYoy != null && npYoy != null) {
    tags.push(
      npYoy >= revYoy
        ? t("利润增速快于营收", "Profit Outpacing Revenue")
        : t("利润增速慢于营收", "Profit Lagging Revenue"),
    );
  }
  if (roe != null) {
    tags.push(
      isEn
        ? `${roe >= 15 ? "High" : roe >= 8 ? "Mid" : "Low"} ROE ${roe}%`
        : `${roe >= 15 ? "高" : roe >= 8 ? "中" : "偏低"} ROE ${roe}%`,
    );
  }
  if (pePctile != null) {
    tags.push(
      isEn
        ? `PE ${pePctile < 30 ? "Low" : pePctile <= 70 ? "Mid" : "High"} Pct ${Math.round(pePctile)}%`
        : `PE ${pePctile < 30 ? "低" : pePctile <= 70 ? "中" : "高"}分位 ${Math.round(pePctile)}%`,
    );
  }
  if (val.peg != null) tags.push(`PEG ${val.peg}`);

  // 前向一致预期（有几项拼几项）。
  const fwd: string[] = [];
  if (val.eps_26e != null) fwd.push(t(`一致预期 26E EPS ${val.eps_26e}`, `Consensus 26E EPS ${val.eps_26e}`));
  if (val.pe_26e != null) fwd.push(t(`前向 PE ${val.pe_26e}`, `Forward PE ${val.pe_26e}`));
  if (val.digest_years != null && val.digest_years > 0) fwd.push(t(`估值消化 ${val.digest_years} 年`, `Valuation Digestion ${val.digest_years}y`));
  if (val.analyst_count > 0) fwd.push(t(`${val.analyst_count} 家机构覆盖`, `${val.analyst_count} Analysts`));

  return (
    <GlassCard glow className="mb-4">
      <h3 className="mb-1 flex items-center gap-1.5 text-sm font-semibold">
        <ClipboardList className="h-4 w-4 text-primary" /> {t("财报速览", "Earnings Snapshot")}
        {fin.period && <span className="text-xs font-normal text-muted-foreground/60">· {fin.period}</span>}
      </h3>
      <p className="mb-3 text-[11px] text-muted-foreground/60">
        {t("最新财报 + 前向一致预期 + 估值位置一眼看全。客观数据机械分档，不构成买卖建议。", "Latest earnings, consensus estimates, and valuation percentile at a glance. Rule-based objective data only, not investment advice.")}
      </p>

      {/* 结论先行：两大头条数字 */}
      <div className="grid grid-cols-2 gap-3">
        <div className="rounded-lg bg-muted/30 p-3">
          <p className="text-xs text-muted-foreground">{t("营业总收入", "Total Revenue")}</p>
          <p className="mt-0.5 font-mono text-lg font-bold">{fin.revenue ?? "—"}</p>
          {fin.revenue_yoy && <p className={cn("text-xs", yoyColor(fin.revenue_yoy))}>{t("同比", "YoY")} {fin.revenue_yoy}</p>}
        </div>
        <div className="rounded-lg bg-muted/30 p-3">
          <p className="text-xs text-muted-foreground">{t("归母净利润", "Net Profit (Attr.)")}</p>
          <p className="mt-0.5 font-mono text-lg font-bold">{fin.net_profit ?? "—"}</p>
          {fin.net_profit_yoy && <p className={cn("text-xs", yoyColor(fin.net_profit_yoy))}>{t("同比", "YoY")} {fin.net_profit_yoy}</p>}
        </div>
      </div>

      {/* 信号标签（关键观察） */}
      {tags.length > 0 && (
        <div className="mt-3 flex flex-wrap gap-1.5">
          {tags.map((tag) => (
            <span key={tag} className="rounded-full border border-primary/25 bg-primary/10 px-2.5 py-1 text-xs text-primary">{tag}</span>
          ))}
        </div>
      )}

      {/* 前向一致预期 */}
      {fwd.length > 0 && (
        <p className="mt-3 text-xs text-muted-foreground">
          <span className="text-muted-foreground/60">{t("前向预期：", "Forward Estimates: ")}</span>{fwd.join(" · ")}
        </p>
      )}
    </GlassCard>
  );
}
