import { memo, useEffect, useState, useSyncExternalStore } from "react";
import { Link } from "react-router-dom";
import { Swords, Play, Square, Save, CheckCircle2, Circle, AlertTriangle, Loader2, Clock, Sparkles } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { PageHeader } from "@/components/ui/PageHeader";
import { GlassCard } from "@/components/ui/GlassCard";
import { Disclaimer } from "@/components/ui/Disclaimer";
import { ErrorBoundary } from "@/components/common/ErrorBoundary";
import { type DebateStage } from "@/lib/agents";
import { debateStore, type DebateStageBox } from "@/lib/debateStore";
import { addNote } from "@/lib/notes";
import { useI18n } from "@/lib/i18n";
import { StockSearchInput } from "@/components/stock/StockSearchInput";

const useSafeI18n = () => typeof useI18n === "function"
  ? useI18n()
  : { lang: "zh" as const, isEn: false, t: (zh: string, _en: string) => zh };

// 多方用品牌橙、空方用蓝灰、主持用中性——刻意不用红绿，
// 免得和 A 股「红涨绿跌」撞车被读成涨跌信号。
const STAGE_TONE: Record<DebateStage, string> = {
  bull: "border-primary/50 bg-primary/[0.06]",
  bull_rebut: "border-primary/30 bg-primary/[0.03]",
  bear: "border-sky-500/40 bg-sky-500/[0.06]",
  bear_rebut: "border-sky-500/25 bg-sky-500/[0.03]",
  referee: "border-border bg-background/40",
};

const STAGE_SHORT_ZH: Record<DebateStage, string> = {
  bull: "多方立论",
  bear: "空方质疑",
  bull_rebut: "多方反驳",
  bear_rebut: "空方反驳",
  referee: "中立主持",
};

const STAGE_SHORT_EN: Record<DebateStage, string> = {
  bull: "Bull Case",
  bear: "Bear Case",
  bull_rebut: "Bull Rebuttal",
  bear_rebut: "Bear Rebuttal",
  referee: "Moderator",
};

function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const StageCard = memo(function StageCard({
  box,
  running,
  isEn,
  t,
}: {
  box: DebateStageBox;
  running: boolean;
  isEn: boolean;
  t: (zh: string, en: string) => string;
}) {
  const fallbackBody = (
    <pre className="whitespace-pre-wrap break-words font-sans text-sm leading-relaxed text-foreground">
      {box.content || "…"}
    </pre>
  );

  return (
    <div className={`rounded-xl border p-4 ${STAGE_TONE[box.stage] || "border-border bg-background/40"}`}>
      <div className="mb-2 flex items-center gap-2">
        <Swords className="h-4 w-4 text-muted-foreground" />
        <span className="text-sm font-semibold">{box.label}</span>
        {!box.done && (
          <span className="inline-flex items-center gap-1 text-[11px] text-primary">
            {running && <Loader2 className="h-3 w-3 animate-spin" />}
            {running ? t("生成中…", "Generating…") : t("未完成", "Incomplete")}
          </span>
        )}
        {box.failed && <span className="text-[11px] text-destructive">{t("生成失败", "Failed")}</span>}
      </div>
      {!box.done && !box.content && running ? (
        <div className="flex items-center gap-2 py-2 text-xs text-muted-foreground">
          <Sparkles className="h-3.5 w-3.5 animate-pulse text-primary/70" />
          <span>
            {isEn
              ? "Reading the 13-item objective dossier and drafting arguments (typically 15–40s per role)…"
              : "正在阅读客观事实底稿并构思论点（单角色通常需 15–40 秒）…"}
          </span>
        </div>
      ) : (
        <ErrorBoundary fallback={fallbackBody}>
          <div className="prose prose-sm dark:prose-invert max-w-none text-foreground prose-table:text-sm">
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{box.content || "…"}</ReactMarkdown>
          </div>
        </ErrorBoundary>
      )}
    </div>
  );
});

export function Debate() {
  const { isEn, t } = useSafeI18n();
  const snap = useSyncExternalStore(debateStore.subscribe, debateStore.getSnapshot, debateStore.getSnapshot);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    void debateStore.hydrateLatest();
  }, []);

  useEffect(() => {
    if (!snap.running) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [snap.running]);

  const {
    code,
    stockName,
    rounds,
    running,
    phase,
    currentStage,
    stagesPlan,
    startedAt,
    stageStartedAt,
    finishedAt,
    dossierLoaded,
    dossierTotal,
    status,
    progress,
    missing,
    stages,
    error,
    saved,
    completed,
  } = snap;

  function changeCode(value: string) {
    if (running) return;
    debateStore.setDraft({ code: value, stockName: "", clearResult: true });
  }

  function save() {
    if (!finished || running || saved) return;
    const body = stages.map((s) => `## ${s.label}\n\n${s.content}`).join("\n\n---\n\n");
    addNote(t("多空辩论", "Bull/Bear Debate"), t(`多空辩论 · ${code.trim()}`, `Bull/Bear Debate · ${code.trim()}`), body);
    debateStore.markSaved();
  }

  const finished = completed && stages.length >= 3 && stages.every((s) => s.done && !s.failed);

  // Calculate overall progress percentage (25% dossier + 75% model stages)
  const dossierRatio = dossierTotal > 0 ? Math.min(1, dossierLoaded / dossierTotal) : 0;
  const totalStages = stagesPlan.length || (rounds === 2 ? 5 : 3);
  const doneStagesCount = stages.filter((s) => s.done).length;
  const activeStageHasText = stages.some((s) => !s.done && s.content.length > 0);
  const stageFraction = doneStagesCount + (running && phase === "stage" ? (activeStageHasText ? 0.55 : 0.2) : 0);
  const progressPct = completed
    ? 100
    : phase === "dossier"
      ? Math.round(5 + dossierRatio * 20)
      : Math.min(96, Math.round(25 + (stageFraction / totalStages) * 75));

  const elapsedMs = startedAt ? (running ? nowMs : (finishedAt ?? nowMs)) - startedAt : 0;
  const stageElapsedMs = stageStartedAt && running ? nowMs - stageStartedAt : 0;

  const dossierDone = phase !== "dossier" && (stages.length > 0 || dossierLoaded >= dossierTotal);
  const stepItems = [
    {
      key: "dossier",
      label: t("拉取底稿", "Dossier"),
      state: dossierDone ? "done" : phase === "dossier" && running ? "active" : "pending",
    },
    ...stagesPlan.map((st) => {
      const box = stages.find((b) => b.stage === st);
      const stState = box?.done ? (box.failed ? "failed" : "done") : currentStage === st && running ? "active" : "pending";
      return {
        key: st,
        label: isEn ? STAGE_SHORT_EN[st] : STAGE_SHORT_ZH[st],
        state: stState,
      };
    }),
  ];

  const activeStepNumber = stepItems.findIndex((item) => item.state === "active") + 1;
  const completedStepsCount = stepItems.filter((item) => item.state === "done").length;

  return (
    <div>
      <PageHeader
        title={t("多空辩论", "Bull vs. Bear Debate")}
        subtitle={t("同一份客观数据，多方与空方各自立论、互相质疑，最后由中立主持归纳分歧点与验证清单——不给买卖结论，判断留给你自己。", "Using the same objective dataset, Bull and Bear make their cases and cross-examine each other before a neutral moderator synthesizes key divergences and a verification checklist—no buy/sell advice.")}
      />

      <GlassCard>
        <div className="flex flex-wrap items-end gap-3">
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">{t("股票名称 / 代码", "Stock Name / Code")}</label>
            <StockSearchInput
              value={code}
              onChange={changeCode}
              onSelect={(result) => {
                if (!running) debateStore.setDraft({ code: result.code, stockName: result.name, clearResult: true });
              }}
              onSubmitCode={(value) => { if (!running) void debateStore.start(value, rounds, stockName); }}
              placeholder={t("输入名称或代码，如 贵州茅台 / 600519", "Enter name or code, e.g. 600519")}
              disabled={running}
              className="w-72 max-w-full focus:border-sky-500"
            />
            {stockName && <p className="mt-1 text-xs text-muted-foreground">{stockName} · {code}</p>}
          </div>
          <div>
            <label className="mb-1 block text-xs text-muted-foreground">{t("辩论深度", "Debate Depth")}</label>
            <select
              value={rounds}
              onChange={(e) => debateStore.setDraft({ rounds: Number(e.target.value) })}
              disabled={running}
              className="rounded-lg border border-border/60 bg-input px-3 py-2 text-sm text-input-foreground outline-none focus:border-primary/60"
            >
              <option value={1}>{t("一轮 · 各自陈述（约 1–2 分钟）", "1 Round · Opening Statements (~1–2 min)")}</option>
              <option value={2}>{t("两轮 · 加交叉反驳（约 2–4 分钟）", "2 Rounds · With Rebuttals (~2–4 min)")}</option>
            </select>
          </div>
          {running ? (
            <button onClick={() => void debateStore.stop()}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-4 py-2 text-sm hover:text-destructive">
              <Square className="h-4 w-4" /> {t("中止", "Stop")}
            </button>
          ) : (
            <button onClick={() => void debateStore.start(code, rounds, stockName)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-primary/90 px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary">
              <Play className="h-4 w-4" /> {t("开始辩论", "Start Debate")}
            </button>
          )}
          {finished && !running && (
            <button onClick={save} disabled={saved}
              className="inline-flex items-center gap-1.5 rounded-lg border border-border/60 px-4 py-2 text-sm text-muted-foreground hover:text-foreground disabled:opacity-50">
              <Save className="h-4 w-4" /> {saved ? t("已保存", "Saved") : t("保存完整结果", "Save Full Report")}
            </button>
          )}
        </div>
        <Link to="/notes" className="mt-3 inline-block text-xs text-primary hover:underline">{t("查看已保存记录", "View saved notes")}</Link>

        {/* 开销与后台运行提示 */}
        {!running && !status && (
          <p className="mt-3 text-[11px] leading-relaxed text-muted-foreground/75">
            ⏱ {rounds === 2
              ? t("两轮共 5 次模型推演，预计耗时 2–4 分钟", "2 rounds · 5 model calls, typically 2–4 min")
              : t("一轮共 3 次模型推演，预计耗时 1–2 分钟", "1 round · 3 model calls, typically 1–2 min")}
            {t("（先拉取 13 项客观底稿，再由各角色依次推演）。辩论在服务端后台运行，开始后可随时切去浏览其他板块，回来会自动恢复进度。", " (fetches a 13-item objective dossier first, then runs each role in turn). Debates run in the background on the server—you can freely switch pages and return anytime without losing progress.")}
          </p>
        )}

        {/* 运行中/已运行的步骤与实时耗时进度面板 */}
        {(running || stages.length > 0 || progress.length > 0) && (
          <div className="mt-4 rounded-xl border border-border/50 bg-muted/20 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2 font-medium text-foreground">
                {running ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-primary" />
                ) : completed ? (
                  <CheckCircle2 className="h-3.5 w-3.5 text-primary" />
                ) : (
                  <Clock className="h-3.5 w-3.5 text-muted-foreground" />
                )}
                <span role="status">{status || t("准备中…", "Preparing…")}</span>
              </div>
              <div className="flex items-center gap-3 font-mono text-[11px] text-muted-foreground">
                <span>
                  {running && activeStepNumber > 0
                    ? t(`步骤 ${activeStepNumber}/${stepItems.length}`, `Step ${activeStepNumber}/${stepItems.length}`)
                    : t(`已完成 ${completedStepsCount}/${stepItems.length}`, `Completed ${completedStepsCount}/${stepItems.length}`)}
                </span>
                {startedAt && (
                  <span>
                    {t("已耗时", "Elapsed")} {formatElapsed(elapsedMs)}
                  </span>
                )}
                <span>{progressPct}%</span>
              </div>
            </div>

            <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div
                className="h-full rounded-full bg-primary transition-all duration-500"
                style={{ width: `${progressPct}%` }}
              />
            </div>

            <div className="mt-3 flex flex-wrap gap-2">
              {stepItems.map((step, idx) => (
                <span
                  key={step.key}
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] ${
                    step.state === "active"
                      ? "border-primary/50 bg-primary/10 font-medium text-primary"
                      : step.state === "done"
                        ? "border-primary/25 bg-primary/[0.04] text-foreground/80"
                        : step.state === "failed"
                          ? "border-destructive/40 bg-destructive/5 text-destructive"
                          : "border-border/50 text-muted-foreground/70"
                  }`}
                >
                  {step.state === "active" ? (
                    <Loader2 className="h-3 w-3 animate-spin" />
                  ) : step.state === "done" ? (
                    <CheckCircle2 className="h-3 w-3 text-primary" />
                  ) : step.state === "failed" ? (
                    <AlertTriangle className="h-3 w-3" />
                  ) : (
                    <span className="font-mono text-[10px] opacity-70">{idx + 1}</span>
                  )}
                  {step.label}
                </span>
              ))}
            </div>

            {running && (
              <p className="mt-2.5 text-[11px] leading-relaxed text-muted-foreground">
                {phase === "dossier"
                  ? t(
                      `正在依次采集 13 项公开数据（通常约 15–45 秒）；任务已在后台运行，离开本页不会中断。`,
                      `Collecting 13 public data points (typically 15–45s). Running in the background—you can navigate away safely.`,
                    )
                  : t(
                      `预计总耗时 ${rounds === 2 ? "2–4" : "1–2"} 分钟（当前阶段已耗时 ${formatElapsed(stageElapsedMs)}）。任务在后台持续运行，可随时切去浏览其他板块再回来查看。`,
                      `Estimated total ${rounds === 2 ? "2–4" : "1–2"} min (current stage ${formatElapsed(stageElapsedMs)}). Running in the background—feel free to browse other tabs and return anytime.`,
                    )}
              </p>
            )}
          </div>
        )}

        {!running && stages.length === 0 && progress.length === 0 && status && (
          <p role="status" className="mt-3 text-xs text-muted-foreground">
            {phase === "error"
              ? t("辩论未完成，请检查后重试", "Debate did not finish. Please check and try again")
              : phase === "stopped"
                ? t("已中止，已生成内容仅供阅读；后续角色不会继续启动", "Stopped. Generated text is for reading only; subsequent roles will not start.")
                : status}
          </p>
        )}
        {error && (
          <p role="alert" className="mt-3 flex items-start gap-1.5 text-xs text-destructive">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {error}
          </p>
        )}

        {progress.length > 0 && (
          <div className="mt-4 border-t border-border/40 pt-3">
            <p className="mb-2 text-[11px] text-muted-foreground">{t("多空共用同一份数据底稿；来源可能延迟或缺失，观点仍需核实。", "Both sides share the same objective dossier; sources may be delayed or incomplete—verify claims independently.")}</p>
            <div className="flex flex-wrap gap-x-4 gap-y-1.5">
              {progress.map((p, idx) => (
                <span key={`${p.title}-${idx}`} className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
                  {p.ok
                    ? <CheckCircle2 className="h-3 w-3 text-primary/70" />
                    : <Circle className="h-3 w-3 text-muted-foreground/40" />}
                  {p.title}
                </span>
              ))}
            </div>
            {missing.length > 0 && (
              <p className="mt-2 text-[11px] text-warning">
                {isEn
                  ? `Unavailable: ${missing.join(", ")} (neither side may speculate on missing data)`
                  : `未取到：${missing.join("、")}（双方立论时不得臆测这部分）`}
              </p>
            )}
          </div>
        )}
      </GlassCard>

      <div className="mt-4 space-y-4">
        {stages.map((s) => (
          <StageCard key={s.stage} box={s} running={running} isEn={isEn} t={t} />
        ))}
      </div>

      {stages.length === 0 && !running && (
        <GlassCard className="mt-4">
          <div className="flex flex-col items-center gap-2 py-10 text-center text-sm text-muted-foreground">
            <Swords className="h-8 w-8 text-muted-foreground/40" />
            {t("选择股票后开始。后端会先拉取数据底稿，再由多方、空方和中立主持依次流式输出。", "Select a stock to begin. The server fetches an objective dossier, then streams Bull, Bear, and Moderator outputs in turn.")}
            <span className="text-xs">{t("产出的是「分歧点 + 验证清单」，不是买卖建议；开始后可放心切页，进度自动保留。", "Output is a divergence summary and verification checklist—not investment advice. Runs in the background so switching tabs never loses progress.")}</span>
          </div>
        </GlassCard>
      )}

      <Disclaimer variant="debate" />
    </div>
  );
}
