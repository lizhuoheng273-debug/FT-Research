import { Link } from "react-router-dom";
import { Flame, ChevronRight } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { GlassCard } from "@/components/ui/GlassCard";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { useI18n } from "@/lib/i18n";
import sectorsData from "@/data/sectors.json";

export function Sectors() {
  const { isEn, t } = useI18n();
  const sectors = sectorsData.sectors;
  const hotCount = sectors.filter((s) => s.hot).length;

  return (
    <div>
      <PageHeader
        title={t("板块中心", "Sectors")}
        subtitle={t(
          `${sectors.length} 个热门赛道的产业链骨架 · 只有环节，不含标的`,
          `Supply-chain blueprints for ${sectors.length} key themes · value-chain nodes only, no stock picks`,
        )}
      />

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {sectors.map((s) => (
          <Link key={s.key} to={`/sectors/${s.key}`}>
            <GlassCard glow={s.hot} className="flex h-full flex-col justify-between">
              <div>
                <div className="mb-1 flex items-center gap-2">
                  <h3 className="text-base font-bold">{isEn ? (s.labelEn || s.label) : s.label}</h3>
                  {s.hot && (
                    <span className="inline-flex items-center gap-0.5 rounded-full bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                      <Flame className="h-3 w-3" /> {t("热门", "Hot")}
                    </span>
                  )}
                </div>
                <p className="text-xs leading-relaxed text-muted-foreground">{isEn ? (s.taglineEn || s.tagline) : s.tagline}</p>
              </div>
              <div className="mt-3 flex items-center justify-between border-t border-border/50 pt-3 text-xs">
                <span className="text-muted-foreground">
                  {s.verified ? t(`${s.nodes.length} 个环节`, `${s.nodes.length} nodes`) : t("环节梳理中", "Mapping nodes")}
                </span>
                <ChevronRight className="h-4 w-4 text-primary" />
              </div>
            </GlassCard>
          </Link>
        ))}
      </div>

      <p className="mt-4 text-center text-xs text-muted-foreground/60">
        {t(
          `共 ${sectors.length} 个板块，其中 ${hotCount} 个热门 · 环节持续实时核实补全`,
          `${sectors.length} sectors total, ${hotCount} trending · supply-chain nodes continuously verified`,
        )}
      </p>
      <Disclaimer />
    </div>
  );
}
