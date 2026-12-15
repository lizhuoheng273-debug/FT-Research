// Global singleton store for Bull vs. Bear Debate background jobs.
// Unmounting the Debate page only unsubscribes UI listeners — the server-side
// job and client stream continue running, and returning restores live progress.

import { ApiError, apiUrl, authHeaders } from "@/lib/api";
import { streamNdjsonGet, type NdjsonEvent } from "@/lib/ndjson";
import type { DebateStage } from "@/lib/agents";
import { getCurrentLang, tr } from "./lang.ts";

export interface DebateStageBox {
  stage: DebateStage;
  label: string;
  content: string;
  done: boolean;
  failed?: boolean;
}

export interface DebateProgressItem {
  title: string;
  ok: boolean;
}

export interface DebateJobSnapshot {
  jobId: string;
  code: string;
  stockName: string;
  rounds: number;
  lang: "zh" | "en";
  status: "queued" | "running" | "completed" | "failed" | "stopped";
  phase: "dossier" | "stage" | "done" | "error" | "stopped";
  currentStage: DebateStage | null;
  stagesPlan: DebateStage[];
  createdAt: number;
  startedAt: number;
  stageStartedAt: number;
  updatedAt: number;
  finishedAt: number | null;
  dossierLoaded: number;
  dossierTotal: number;
  statusText: string;
  progress: DebateProgressItem[];
  missing: string[];
  stages: DebateStageBox[];
  error: string;
  completed: boolean;
  lastSeq: number;
}

export interface DebateStoreState {
  jobId: string | null;
  code: string;
  stockName: string;
  rounds: number;
  running: boolean;
  hydrating: boolean;
  phase: "idle" | "dossier" | "stage" | "done" | "error" | "stopped";
  currentStage: DebateStage | null;
  stagesPlan: DebateStage[];
  startedAt: number | null;
  stageStartedAt: number | null;
  finishedAt: number | null;
  dossierLoaded: number;
  dossierTotal: number;
  status: string;
  progress: DebateProgressItem[];
  missing: string[];
  stages: DebateStageBox[];
  error: string;
  saved: boolean;
  completed: boolean;
  lastSeq: number;
}

const ACTIVE_JOB_STORAGE_KEY = "ft-research:active-debate-job-id";
const DELTA_FLUSH_MS = 60;
const MAX_RECONNECT_ATTEMPTS = 12;
const RECONNECT_DELAY_MS = 2000;

function defaultStagesPlan(rounds: number): DebateStage[] {
  return rounds >= 2 ? ["bull", "bear", "bull_rebut", "bear_rebut", "referee"] : ["bull", "bear", "referee"];
}

function initialState(): DebateStoreState {
  return {
    jobId: null,
    code: "",
    stockName: "",
    rounds: 1,
    running: false,
    hydrating: false,
    phase: "idle",
    currentStage: null,
    stagesPlan: defaultStagesPlan(1),
    startedAt: null,
    stageStartedAt: null,
    finishedAt: null,
    dossierLoaded: 0,
    dossierTotal: 13,
    status: "",
    progress: [],
    missing: [],
    stages: [],
    error: "",
    saved: false,
    completed: false,
    lastSeq: 0,
  };
}

function readStoredJobId(): string | null {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage.getItem(ACTIVE_JOB_STORAGE_KEY) : null;
  } catch {
    return null;
  }
}

function writeStoredJobId(jobId: string | null): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    if (jobId) sessionStorage.setItem(ACTIVE_JOB_STORAGE_KEY, jobId);
    else sessionStorage.removeItem(ACTIVE_JOB_STORAGE_KEY);
  } catch {
    /* ignore storage errors */
  }
}

async function jsonRequest<T>(path: string, method: "GET" | "POST", body?: unknown): Promise<T> {
  const headers: Record<string, string> = { ...authHeaders(method) };
  const init: RequestInit = { method, credentials: "include", headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let resp: Response;
  try {
    resp = await fetch(apiUrl(path), init);
  } catch {
    throw new ApiError(
      tr("连接不到后端，请先启动 backend（uvicorn app:app --port 8900）", "Unable to reach the backend service. Please make sure the server is running."),
      0,
    );
  }
  let payload: any = null;
  try { payload = await resp.json(); } catch { /* ignore */ }
  if (!resp.ok) {
    if (resp.status === 401) {
      throw new ApiError(tr("后端开启了访问鉴权（VR_API_KEY）：请在「接入 AI」页底部填写后端访问密钥", "Backend authentication is enabled. Please sign in again."), 401);
    }
    throw new ApiError(payload?.detail || `HTTP ${resp.status}`, resp.status);
  }
  return payload as T;
}

export interface DebateStoreDeps {
  createJob?: (body: { code: string; rounds: number; stockName: string; lang?: "zh" | "en" }) => Promise<{ job: DebateJobSnapshot }>;
  getLatestJob?: () => Promise<{ job: DebateJobSnapshot | null }>;
  getJob?: (jobId: string) => Promise<{ job: DebateJobSnapshot }>;
  cancelJob?: (jobId: string) => Promise<{ job: DebateJobSnapshot }>;
  streamEvents?: (jobId: string, after: number, onEvent: (ev: NdjsonEvent) => void, signal: AbortSignal) => Promise<void>;
}

export function createDebateStore(deps: DebateStoreDeps = {}) {
  const createJob = deps.createJob ?? ((body) => jsonRequest<{ job: DebateJobSnapshot }>("/debate/jobs", "POST", body));
  const getLatestJob = deps.getLatestJob ?? (() => jsonRequest<{ job: DebateJobSnapshot | null }>("/debate/jobs/latest", "GET"));
  const getJob = deps.getJob ?? ((jobId) => jsonRequest<{ job: DebateJobSnapshot }>(`/debate/jobs/${encodeURIComponent(jobId)}`, "GET"));
  const cancelJob = deps.cancelJob ?? ((jobId) => jsonRequest<{ job: DebateJobSnapshot }>(`/debate/jobs/${encodeURIComponent(jobId)}/cancel`, "POST"));
  const streamEvents = deps.streamEvents ?? ((jobId, after, onEvent, signal) =>
    streamNdjsonGet(`/debate/jobs/${encodeURIComponent(jobId)}/events?after=${after}`, onEvent, signal));

  let state: DebateStoreState = initialState();
  const listeners = new Set<() => void>();
  let snapshotCache: DebateStoreState = state;
  let streamAbort: AbortController | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let streamEpoch = 0;
  let identityEpoch = 0;
  let hydratedOnce = false;

  const emit = (immediate = true) => {
    if (!immediate) {
      if (flushTimer !== null) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        emit(true);
      }, DELTA_FLUSH_MS);
      return;
    }
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    snapshotCache = {
      ...state,
      stagesPlan: [...state.stagesPlan],
      progress: state.progress.map((p) => ({ ...p })),
      missing: [...state.missing],
      stages: state.stages.map((s) => ({ ...s })),
    };
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        /* isolate subscriber errors */
      }
    }
  };

  const clearTimersAndStream = () => {
    streamEpoch += 1;
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (streamAbort) {
      streamAbort.abort();
      streamAbort = null;
    }
  };

  const applyJobSnapshot = (job: DebateJobSnapshot) => {
    const running = job.status === "queued" || job.status === "running";
    const sameJob = state.jobId === job.jobId;
    state = {
      ...state,
      jobId: job.jobId,
      code: job.code,
      stockName: job.stockName || (sameJob ? state.stockName : ""),
      rounds: job.rounds,
      running,
      hydrating: false,
      phase: job.phase,
      currentStage: job.currentStage,
      stagesPlan: job.stagesPlan?.length ? job.stagesPlan : defaultStagesPlan(job.rounds),
      startedAt: job.startedAt,
      stageStartedAt: job.stageStartedAt,
      finishedAt: job.finishedAt,
      dossierLoaded: job.dossierLoaded,
      dossierTotal: job.dossierTotal || 13,
      status: job.statusText || "",
      progress: Array.isArray(job.progress) ? job.progress.map((p) => ({ ...p })) : [],
      missing: Array.isArray(job.missing) ? [...job.missing] : [],
      stages: Array.isArray(job.stages) ? job.stages.map((s) => ({ ...s })) : [],
      error: job.error || "",
      saved: sameJob ? state.saved : false,
      completed: Boolean(job.completed),
      lastSeq: job.lastSeq || 0,
    };
    writeStoredJobId(job.jobId);
    emit(true);
  };

  const applyEvent = (jobId: string, ev: NdjsonEvent) => {
    if (state.jobId !== jobId) return;
    if (ev.type === "heartbeat") return;
    const seq = typeof ev.seq === "number" ? ev.seq : 0;
    if (seq > 0 && seq <= state.lastSeq) return;
    if (seq > state.lastSeq) state.lastSeq = seq;
    const now = typeof ev.ts === "number" ? ev.ts : Date.now();
    const isEn = getCurrentLang() === "en";

    switch (ev.type) {
      case "status":
        state.status = String(ev.message || "");
        emit(true);
        break;
      case "dossier_progress": {
        const loaded = Number(ev.loaded ?? state.dossierLoaded + 1);
        const total = Number(ev.total ?? state.dossierTotal);
        state.phase = "dossier";
        state.dossierLoaded = loaded;
        state.dossierTotal = total;
        state.status = isEn
          ? `Fetching objective dossier… ${loaded}/${total}`
          : `正在拉取客观事实底稿… ${loaded}/${total}`;
        state.progress.push({ title: String(ev.title || ""), ok: Boolean(ev.ok) });
        emit(true);
        break;
      }
      case "dossier":
        state.missing = Array.isArray(ev.missing) ? ev.missing.map(String) : [];
        state.status = isEn ? "Dossier ready. Starting debate" : "底稿就绪，辩论开始";
        emit(true);
        break;
      case "stage": {
        const stage = ev.stage as DebateStage;
        const label = String(ev.label || stage);
        state.phase = "stage";
        state.currentStage = stage;
        state.stageStartedAt = now;
        state.status = isEn ? `${label} is analyzing…` : `${label}正在思考与撰写…`;
        if (!state.stages.some((b) => b.stage === stage && !b.done)) {
          state.stages.push({ stage, label, content: "", done: false, failed: false });
        }
        emit(true);
        break;
      }
      case "delta": {
        const stage = ev.stage as DebateStage;
        const text = String(ev.text || "");
        const box = state.stages.find((b) => b.stage === stage && !b.done);
        if (box && text) {
          const isFirstChunk = box.content.length === 0;
          box.content += text;
          emit(isFirstChunk);
        }
        break;
      }
      case "stage_done": {
        const stage = ev.stage as DebateStage;
        const content = String(ev.content || "");
        const failed = Boolean(ev.failed);
        const box = state.stages.find((b) => b.stage === stage && !b.done);
        if (box) {
          box.content = content;
          box.done = true;
          box.failed = failed;
        }
        emit(true);
        break;
      }
      case "error": {
        const message = String(ev.message || "");
        state.error = message;
        if (ev.terminal || !ev.stage) {
          state.running = false;
          state.phase = "error";
          state.currentStage = null;
          state.finishedAt = now;
          state.completed = false;
          state.status = message || (isEn ? "Debate did not finish. Please check and try again" : "辩论未完成，请检查后重试");
        }
        emit(true);
        break;
      }
      case "stopped": {
        state.running = false;
        state.phase = "stopped";
        state.currentStage = null;
        state.finishedAt = now;
        state.completed = false;
        state.status = String(
          ev.message || (isEn
            ? "Stopped. Generated text is for reading only; subsequent roles will not start."
            : "已中止，已生成内容仅供阅读；后续角色不会继续启动"),
        );
        emit(true);
        break;
      }
      case "done": {
        const expected = state.stagesPlan;
        const complete = typeof ev.completed === "boolean"
          ? ev.completed
          : (!state.error && expected.every((st) => state.stages.some((b) => b.stage === st && b.done && !b.failed && b.content.trim())));
        state.running = false;
        state.phase = "done";
        state.currentStage = null;
        state.finishedAt = now;
        state.completed = complete;
        state.status = complete
          ? (isEn ? "Debate complete" : "辩论完成")
          : (isEn ? "Some stages were incomplete or failed; no full result was produced" : "本轮有缺失或失败内容，未形成完整结果");
        emit(true);
        break;
      }
    }
  };

  const attachStream = (jobId: string, reconnectAttempt = 0) => {
    clearTimersAndStream();
    const myEpoch = streamEpoch;
    const myIdentity = identityEpoch;
    const ctrl = new AbortController();
    streamAbort = ctrl;
    let receivedEvent = false;

    void streamEvents(jobId, state.lastSeq, (ev) => {
      if (myEpoch !== streamEpoch || myIdentity !== identityEpoch || ctrl.signal.aborted) return;
      receivedEvent = true;
      applyEvent(jobId, ev);
    }, ctrl.signal).then(async () => {
      if (myEpoch !== streamEpoch || myIdentity !== identityEpoch || ctrl.signal.aborted) return;
      if (state.jobId === jobId && state.running) {
        const nextAttempt = receivedEvent ? 1 : reconnectAttempt + 1;
        // Stream closed cleanly before terminal event — resync snapshot and reconnect if still running
        try {
          const { job } = await getJob(jobId);
          if (myEpoch !== streamEpoch || myIdentity !== identityEpoch) return;
          applyJobSnapshot(job);
          if (job.status === "queued" || job.status === "running") {
            scheduleReconnect(jobId, nextAttempt, myEpoch, myIdentity);
          }
        } catch {
          scheduleReconnect(jobId, nextAttempt, myEpoch, myIdentity);
        }
      }
    }).catch((err: unknown) => {
      if (myEpoch !== streamEpoch || myIdentity !== identityEpoch || ctrl.signal.aborted) return;
      const statusCode = err instanceof ApiError ? err.status : 0;
      if ([401, 403, 404].includes(statusCode)) {
        state.running = false;
        state.phase = "error";
        state.error = err instanceof Error ? err.message : String(err);
        hydratedOnce = false;
        emit(true);
        return;
      }
      scheduleReconnect(jobId, receivedEvent ? 1 : reconnectAttempt + 1, myEpoch, myIdentity);
    });
  };

  const scheduleReconnect = (jobId: string, attempt: number, myEpoch: number, myIdentity: number) => {
    if (myEpoch !== streamEpoch || myIdentity !== identityEpoch || state.jobId !== jobId || !state.running) return;
    if (attempt > MAX_RECONNECT_ATTEMPTS) {
      state.running = false;
      state.phase = "error";
      state.error = tr("连接多次中断，请重新打开页面检查后台进度或重新发起", "Connection lost repeatedly. Reopen to check background progress or retry.");
      state.status = tr("连接中断", "Disconnected");
      hydratedOnce = false;
      emit(true);
      return;
    }
    reconnectTimer = setTimeout(async () => {
      reconnectTimer = null;
      if (myEpoch !== streamEpoch || myIdentity !== identityEpoch || state.jobId !== jobId || !state.running) return;
      try {
        const { job } = await getJob(jobId);
        if (myEpoch !== streamEpoch || myIdentity !== identityEpoch) return;
        applyJobSnapshot(job);
        if (job.status === "queued" || job.status === "running") {
          attachStream(jobId, attempt);
        }
      } catch {
        scheduleReconnect(jobId, attempt + 1, myEpoch, myIdentity);
      }
    }, RECONNECT_DELAY_MS);
  };

  const hydrateLatest = async (force = false) => {
    if (!force && (state.running || hydratedOnce)) return;
    const myIdentity = identityEpoch;
    hydratedOnce = true;
    state.hydrating = true;
    emit(true);
    try {
      const storedId = readStoredJobId();
      let job: DebateJobSnapshot | null = null;
      if (storedId) {
        try {
          const res = await getJob(storedId);
          if (myIdentity !== identityEpoch) return;
          job = res.job;
        } catch {
          if (myIdentity !== identityEpoch) return;
          writeStoredJobId(null);
        }
      }
      if (!job) {
        const latest = await getLatestJob();
        if (myIdentity !== identityEpoch) return;
        job = latest.job;
      }
      if (myIdentity !== identityEpoch) return;
      if (!job) {
        state.hydrating = false;
        emit(true);
        return;
      }
      applyJobSnapshot(job);
      if (job.status === "queued" || job.status === "running") {
        attachStream(job.jobId, 0);
      }
    } catch {
      if (myIdentity !== identityEpoch) return;
      hydratedOnce = false;
      state.hydrating = false;
      emit(true);
    }
  };

  const start = async (requestedCode?: string, requestedRounds?: number, requestedStockName?: string) => {
    if (state.running) return;
    const c = (requestedCode ?? state.code).trim();
    const r = requestedRounds ?? state.rounds;
    const name = requestedStockName ?? state.stockName;
    state.code = c;
    state.rounds = r;
    state.stockName = name;
    if (!/^\d{6}$/.test(c)) {
      state.error = tr("请选择股票名称候选，或输入完整 6 位 A 股代码", "Select a stock from suggestions or enter a 6-digit A-share code");
      emit(true);
      return;
    }

    clearTimersAndStream();
    const myIdentity = identityEpoch;
    const now = Date.now();
    state = {
      ...initialState(),
      code: c,
      stockName: name,
      rounds: r,
      running: true,
      phase: "dossier",
      stagesPlan: defaultStagesPlan(r),
      startedAt: now,
      stageStartedAt: now,
      status: tr("正在创建后台辩论任务…", "Creating background debate task…"),
    };
    emit(true);

    try {
      const lang = getCurrentLang();
      const { job } = await createJob({
        code: c,
        rounds: r,
        stockName: name,
        ...(lang === "en" ? { lang: "en" } : {}),
      });
      if (myIdentity !== identityEpoch) return;
      applyJobSnapshot(job);
      if (job.status === "queued" || job.status === "running") {
        attachStream(job.jobId, 0);
      }
    } catch (e) {
      if (myIdentity !== identityEpoch) return;
      state.running = false;
      state.phase = "error";
      state.error = e instanceof ApiError ? e.message : (e instanceof Error ? e.message : String(e));
      state.status = tr("辩论未完成，请检查后重试", "Debate did not finish. Please check and try again");
      emit(true);
    }
  };

  const stop = async () => {
    const activeJobId = state.jobId;
    const myIdentity = identityEpoch;
    clearTimersAndStream();
    state.running = false;
    state.completed = false;
    state.phase = "stopped";
    state.currentStage = null;
    state.finishedAt = Date.now();
    state.status = tr(
      "已中止，已生成内容仅供阅读；后续角色不会继续启动",
      "Stopped. Generated text is for reading only; subsequent roles will not start.",
    );
    emit(true);
    if (activeJobId) {
      try {
        const { job } = await cancelJob(activeJobId);
        if (myIdentity !== identityEpoch) return;
        applyJobSnapshot(job);
      } catch {
        /* local state already marked stopped */
      }
    }
  };

  const setDraft = (patch: { code?: string; stockName?: string; rounds?: number; clearResult?: boolean }) => {
    if (state.running) return;
    if (patch.clearResult) {
      state = {
        ...initialState(),
        code: patch.code ?? state.code,
        stockName: patch.stockName ?? "",
        rounds: patch.rounds ?? state.rounds,
        stagesPlan: defaultStagesPlan(patch.rounds ?? state.rounds),
      };
      writeStoredJobId(null);
    } else {
      if (patch.code !== undefined) state.code = patch.code;
      if (patch.stockName !== undefined) state.stockName = patch.stockName;
      if (patch.rounds !== undefined) {
        state.rounds = patch.rounds;
        if (!state.jobId) state.stagesPlan = defaultStagesPlan(patch.rounds);
      }
    }
    emit(true);
  };

  const markSaved = () => {
    state.saved = true;
    emit(true);
  };

  const resetIdentity = () => {
    identityEpoch += 1;
    clearTimersAndStream();
    hydratedOnce = false;
    writeStoredJobId(null);
    state = initialState();
    emit(true);
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getSnapshot = () => snapshotCache;

  return {
    subscribe,
    getSnapshot,
    hydrateLatest,
    start,
    stop,
    setDraft,
    markSaved,
    resetIdentity,
  };
}

export const debateStore = createDebateStore();
