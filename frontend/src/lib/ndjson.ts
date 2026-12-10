// 通用 NDJSON 流读取器 —— 后端的 /api/debate、/api/reflect 都用「每行一个 JSON 事件」推送。
// 抽出来是因为多 agent 流程的事件类型比对话多（阶段、进度、分角色增量），
// 各页面只关心事件本身，不该各写一遍拆行/解码逻辑。

import { ApiError, apiUrl, authHeaders } from "@/lib/api";
import { tr } from "./lang.ts";

export type NdjsonEvent = Record<string, any>;

/**
 * POST 一个 JSON body，按行消费 NDJSON 事件流。
 * - 配置类错误（400/401）在流开始前抛 ApiError，调用方可直接提示用户去配置。
 * - 流内的 {type:"error"} 事件交给 onEvent 自行处理（单个角色失败不必中断整场）。
 */
export async function streamNdjson(
  url: string,
  body: unknown,
  onEvent: (ev: NdjsonEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  return _consumeNdjson(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...authHeaders("POST") },
    body: JSON.stringify(body),
    credentials: "include",
    signal,
  }, onEvent, signal);
}

/** GET 一个 NDJSON 事件流（用于后台任务续传）。 */
export async function streamNdjsonGet(
  url: string,
  onEvent: (ev: NdjsonEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  return _consumeNdjson(url, {
    method: "GET",
    headers: { ...authHeaders("GET") },
    credentials: "include",
    signal,
  }, onEvent, signal);
}

async function _consumeNdjson(
  url: string,
  init: RequestInit,
  onEvent: (ev: NdjsonEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  let resp: Response;
  try {
    resp = await fetch(apiUrl(url), init);
  } catch (e) {
    if (e instanceof DOMException && e.name === "AbortError") throw e;
    throw new ApiError(tr("连接不到后端，请先启动 backend（uvicorn app:app --port 8900）", "Unable to reach the backend service. Please make sure the server is running."), 0);
  }

  if (!resp.ok) {
    let detail: any = null;
    try { detail = await resp.json(); } catch { /* 无 JSON body 就用状态码兜底 */ }
    if (resp.status === 401) {
      throw new ApiError(tr("后端开启了访问鉴权（VR_API_KEY）：请在「接入 AI」页底部填写后端访问密钥", "Backend authentication is enabled (VR_API_KEY). Please enter the access key in Settings."), 401);
    }
    throw new ApiError(detail?.detail || `HTTP ${resp.status}`, resp.status);
  }
  if (!resp.body) throw new ApiError(tr("后端无响应流", "Backend returned an empty response stream."), 502);

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const abort = () => { void reader.cancel().catch(() => undefined); };
  const checkAbort = () => { if (signal?.aborted) throw new DOMException(tr("已中止", "Aborted"), "AbortError"); };
  const dispatch = (line: string) => {
    if (!line.trim()) return;
    let event: NdjsonEvent;
    try { event = JSON.parse(line); } catch { throw new ApiError(tr("响应流格式异常，请重试", "Malformed response stream. Please try again."), 502); }
    checkAbort();
    onEvent(event);
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    checkAbort();
    for (;;) {
      const { done, value } = await reader.read();
      checkAbort();
      if (done) { buf += decoder.decode(); dispatch(buf); break; }
      buf += decoder.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop() ?? "";
      for (const line of lines) dispatch(line);
    }
  } finally {
    signal?.removeEventListener("abort", abort);
    await reader.cancel().catch(() => undefined);
    try { reader.releaseLock(); } catch { /* already released */ }
  }
}
