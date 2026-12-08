import { useParams, Link } from "react-router-dom";
import { ArrowLeft, Plus, Wrench } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { GlassCard } from "@/components/ui/GlassCard";
import { AskAiButton } from "@/components/ui/AskAiButton";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { useI18n } from "@/lib/i18n";
import sectorsData from "@/data/sectors.json";

export function SectorDetail() {
  const { key } = useParams();
  const { isEn, t } = useI18n();
  const sector = sectorsData.sectors.find((s) => s.key === key);

  if (!sector) {
    return (
      <div className="py-20 text-center text-muted-foreground">
        {t("未找到该板块。", "Sector not found. ")}
        <Link to="/sectors" className="text-primary">{t("返回板块中心", "Back to Sectors")}</Link>
      </div>
    );
  }

  const sectorLabel = isEn ? (sector.labelEn || sector.label) : sector.label;
  const sectorTagline = isEn ? (sector.taglineEn || sector.tagline) : sector.tagline;
  const sectorNodes = isEn && sector.nodesEn?.length ? sector.nodesEn : sector.nodes;

  const aiContext = isEn
    ? `Sector: ${sectorLabel}\nFocus: ${sectorTagline}\nSupply-chain nodes: ` +
      (sectorNodes.length ? sectorNodes.join(", ") : "(mapping in progress)")
    : `板块：${sector.label}\n定位：${sector.tagline}\n产业链环节：` +
      (sector.nodes.length ? sector.nodes.join("、") : "（环节梳理中）");

  return (
    <div>
      <Link to="/sectors" className="mb-3 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="h-4 w-4" /> {t("板块中心", "Sectors")}
      </Link>

      <PageHeader
        title={sectorLabel}
        subtitle={sectorTagline}
        actions={
          <AskAiButton
            context={aiContext}
            analysisScope="sector"
            workspaceSource="stock-panel"
            workspacePanel={key}
            label={t("让 AI 拆这个板块", "Analyze Sector with AI")}
            suggestions={
              isEn
                ? ["Break down with the 7-dimension framework", "Map out this sector's supply chain", "Where are the key bottlenecks?", "What are the main risk signals?"]
                : ["按七维框架拆解", "这个板块的产业链地图", "哪个环节卡脖子", "有什么风险信号"]
            }
          />
        }
      />

      {sector.verified ? (
        <div>
          <h3 className="mb-3 text-sm font-semibold text-muted-foreground">
            {t(`核心环节（${sectorNodes.length}）`, `Core Nodes (${sectorNodes.length})`)}
          </h3>
          <div className="flex flex-wrap gap-2.5">
            {sectorNodes.map((n) => (
              <span key={n} className="rounded-full border border-primary/40 bg-primary/15 px-3.5 py-1.5 text-sm font-medium text-foreground shadow-glow transition-colors hover:bg-primary/25">
                {n}
              </span>
            ))}
          </div>
          <p className="mt-4 flex items-center gap-1.5 text-xs text-muted-foreground">
            <Plus className="h-3.5 w-3.5" /> {t("想在某个环节挂上自己关注的标的？数据存在你本地，不会上传、不进仓库。", "Want to attach your own tracked stocks to a node? All data stays local and is never uploaded.")}
          </p>
        </div>
      ) : (
        <GlassCard>
          <div className="flex flex-col items-center gap-3 py-8 text-center">
            <Wrench className="h-8 w-8 text-muted-foreground/50" />
            <p className="text-sm text-muted-foreground">
              {isEn ? (
                <>Supply-chain nodes for this sector are being <b className="text-foreground">verified in real time</b> (never fabricated from model memory) — see verified sectors in the directory.</>
              ) : (
                <>该板块的环节骨架尚在<b className="text-foreground">实时核实</b>补全中（不靠模型记忆）——已核实的板块见左侧。</>
              )}
            </p>
            <p className="max-w-md text-xs text-muted-foreground/70">
              {t(
                "也可以点右上角「让 AI 拆这个板块」，用你自己的 AI 按七维框架当场梳理它的产业链。",
                "You can also click \"Analyze Sector with AI\" above to map out its supply chain on the spot.",
              )}
            </p>
          </div>
        </GlassCard>
      )}

      <Disclaimer />
    </div>
  );
}
