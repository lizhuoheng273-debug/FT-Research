// 多 agent 能力的前端客户端：多空辩论 + 反思审计。
// 两者都走后端 NDJSON 流；辩论使用后台 GLM 配置，旧反思接口保持兼容。

import { ApiError } from "@/lib/api";
import { loadLlm } from "@/lib/llm";
import { streamNdjson, type NdjsonEvent } from "@/lib/ndjson";
import { getCurrentLang, tr } from "./lang.ts";

export type DebateStage = "bull" | "bear" | "bull_rebut" | "bear_rebut" | "referee";

export interface DebateHandlers {
  onStatus?: (message: string) => void;
  onDossierProgress?: (title: string, ok: boolean, loaded: number, total: number) => void;
  onDossierReady?: (sections: { title: string; tool: string }[], missing: string[]) => void;
  onStageStart?: (stage: DebateStage, label: string) => void;
  onDelta?: (stage: DebateStage, text: string) => void;
  onStageDone?: (stage: DebateStage, label: string, content: string, failed?: boolean) => void;
  onError?: (message: string, stage?: DebateStage) => void;
}

function dispatchDebate(ev: NdjsonEvent, h: DebateHandlers) {
  switch (ev.type) {
    case "status":
      h.onStatus?.(ev.message);
      break;
    case "dossier_progress":
      h.onDossierProgress?.(ev.title, ev.ok, ev.loaded, ev.total);
      break;
    case "dossier":
      h.onDossierReady?.(ev.sections || [], ev.missing || []);
      break;
    case "stage":
      h.onStageStart?.(ev.stage, ev.label);
      break;
    case "delta":
      h.onDelta?.(ev.stage, ev.text);
      break;
    case "stage_done":
      h.onStageDone?.(ev.stage, ev.label, ev.content, !!ev.failed);
      break;
    case "error":
      h.onError?.(ev.message, ev.stage);
      break;
  }
}

/** 跑一场多空辩论。rounds=2 时多空各多一轮交叉反驳。 */
export async function debateStream(
  code: string,
  rounds: number,
  handlers: DebateHandlers = {},
  signal?: AbortSignal,
): Promise<void> {
  let done = false;
  let fatal = "";
  await streamNdjson("/api/debate", { code, rounds, ...(getCurrentLang() === "en" ? { lang: "en" } : {}) }, (ev) => {
    if (ev.type === "done") done = true;
    if (ev.type === "error" && !ev.stage) fatal = ev.message;
    dispatchDebate(ev, handlers);
  }, signal);
  if (fatal) throw new ApiError(fatal, 502);
  if (!done) throw new ApiError(tr("辩论连接中断，未收到完整结束标记，请重试", "Debate stream disconnected before completion. Please try again."), 502);
}

export interface ReflectHandlers {
  onStatus?: (message: string) => void;
  onDelta?: (text: string) => void;
  onDone?: (content: string, truncated: boolean) => void;
  onError?: (message: string) => void;
}

/** 对一段已写好的分析做推理审计。 */
export async function reflectStream(
  source: string,
  title: string,
  handlers: ReflectHandlers = {},
  signal?: AbortSignal,
): Promise<void> {
  const llm = loadLlm();
  const payload = {
    source,
    title,
    ...(llm ? { llm } : {}),
    ...(getCurrentLang() === "en" ? { lang: "en" } : {}),
  };
  await streamNdjson("/api/reflect", payload, (ev) => {
    if (ev.type === "status") handlers.onStatus?.(ev.message);
    else if (ev.type === "delta") handlers.onDelta?.(ev.text);
    else if (ev.type === "done") handlers.onDone?.(ev.content, !!ev.truncated);
    else if (ev.type === "error") handlers.onError?.(ev.message);
  }, signal);
}
