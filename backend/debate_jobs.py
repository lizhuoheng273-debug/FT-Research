"""Background job runner for Bull vs. Bear debates.

Decouples multi-stage debate execution from any single browser HTTP stream so
navigating away from the Debate page never aborts an active run or loses
progress.  Each job is scoped to its creator principal and supports snapshot
hydration, cursor-based NDJSON replay, periodic heartbeats, and explicit cancel.
"""

from __future__ import annotations

import copy
import logging
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Callable, Iterator, Literal

from ai_limits import LimitExceeded
import debate as debate_layer

log = logging.getLogger(__name__)

TERMINAL_STATUSES = frozenset({"completed", "failed", "stopped"})
MAX_JOBS_PER_PRINCIPAL = 10
COMPLETED_TTL_SECONDS = 2 * 3600
DEFAULT_JOB_TIMEOUT_SECONDS = 10 * 60
EXTRA_ROUND_TIMEOUT_SECONDS = 5 * 60
DEFAULT_QUEUE_SIZE = 6


def _now_ms(clock: Callable[[], float]) -> int:
    return int(clock() * 1000)


class DebateJobManager:
    """In-process background debate job registry with per-principal isolation."""

    def __init__(
        self,
        stream_fn: Callable[..., Iterator[dict[str, Any]]] | None = None,
        *,
        max_workers: int = 2,
        queue_size: int = DEFAULT_QUEUE_SIZE,
        clock: Callable[[], float] | None = None,
        job_timeout_seconds: float | None = None,
    ) -> None:
        self._stream_fn = stream_fn or debate_layer.run_debate_stream
        self._executor = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="ft-debate")
        self._slots = threading.BoundedSemaphore(max(1, max_workers + max(0, queue_size)))
        self._clock = clock or time.time
        self._explicit_timeout_seconds = max(0.05, float(job_timeout_seconds)) if job_timeout_seconds is not None else None
        self._job_timeout_seconds = self._explicit_timeout_seconds or float(DEFAULT_JOB_TIMEOUT_SECONDS)
        self._lock = threading.RLock()
        self._jobs: dict[str, dict[str, Any]] = {}
        self._principal_jobs: dict[str, list[str]] = {}
        self._controls: dict[str, debate_layer.DebateControl] = {}
        self._conditions: dict[str, threading.Condition] = {}

    def _prune_all_locked(self) -> None:
        now_ms = _now_ms(self._clock)
        cutoff_ms = now_ms - int(COMPLETED_TTL_SECONDS * 1000)
        for pid in list(self._principal_jobs.keys()):
            ids = self._principal_jobs.get(pid, [])
            kept: list[str] = []
            for job_id in ids:
                job = self._jobs.get(job_id)
                if not job:
                    continue
                finished_at = job.get("finishedAt")
                if job["status"] in TERMINAL_STATUSES and finished_at and finished_at < cutoff_ms:
                    self._jobs.pop(job_id, None)
                    self._controls.pop(job_id, None)
                    self._conditions.pop(job_id, None)
                    continue
                kept.append(job_id)
            while len(kept) > MAX_JOBS_PER_PRINCIPAL:
                oldest_idx = next(
                    (idx for idx, jid in enumerate(kept) if self._jobs[jid]["status"] in TERMINAL_STATUSES),
                    None,
                )
                if oldest_idx is None:
                    break
                removed = kept.pop(oldest_idx)
                self._jobs.pop(removed, None)
                self._controls.pop(removed, None)
                self._conditions.pop(removed, None)
            if kept:
                self._principal_jobs[pid] = kept
            else:
                self._principal_jobs.pop(pid, None)

    def _snapshot_locked(self, job: dict[str, Any]) -> dict[str, Any]:
        return {
            "jobId": job["jobId"],
            "code": job["code"],
            "stockName": job["stockName"],
            "rounds": job["rounds"],
            "lang": job["lang"],
            "status": job["status"],
            "phase": job["phase"],
            "currentStage": job["currentStage"],
            "stagesPlan": list(job["stagesPlan"]),
            "createdAt": job["createdAt"],
            "startedAt": job["startedAt"],
            "stageStartedAt": job["stageStartedAt"],
            "updatedAt": job["updatedAt"],
            "finishedAt": job["finishedAt"],
            "dossierLoaded": job["dossierLoaded"],
            "dossierTotal": job["dossierTotal"],
            "statusText": job["statusText"],
            "progress": copy.deepcopy(job["progress"]),
            "missing": list(job["missing"]),
            "stages": copy.deepcopy(job["stages"]),
            "error": job["error"],
            "completed": job["completed"],
            "lastSeq": job["lastSeq"],
        }

    def _append_event_locked(self, job: dict[str, Any], event: dict[str, Any]) -> dict[str, Any]:
        job["lastSeq"] += 1
        now_ms = _now_ms(self._clock)
        job["updatedAt"] = now_ms
        enriched = {**event, "seq": job["lastSeq"], "jobId": job["jobId"], "ts": now_ms}
        job["events"].append(enriched)
        return enriched

    def submit(
        self,
        principal_id: str,
        cfg: dict[str, Any],
        code: str,
        rounds: int = 1,
        *,
        stock_name: str = "",
        lang: Literal["zh", "en"] = "zh",
        before_admit: Callable[[], None] | None = None,
    ) -> dict[str, Any]:
        clean_rounds = 2 if rounds >= 2 else 1
        job_id = uuid.uuid4().hex
        now_ms = _now_ms(self._clock)
        english = lang == "en"
        stages_plan = debate_layer._stage_plan(clean_rounds)
        control = debate_layer.DebateControl()
        condition = threading.Condition(self._lock)
        job: dict[str, Any] = {
            "jobId": job_id,
            "principalId": principal_id,
            "code": code,
            "stockName": (stock_name or "").strip(),
            "rounds": clean_rounds,
            "lang": lang,
            "status": "queued",
            "phase": "dossier",
            "currentStage": None,
            "stagesPlan": stages_plan,
            "createdAt": now_ms,
            "startedAt": now_ms,
            "stageStartedAt": now_ms,
            "updatedAt": now_ms,
            "finishedAt": None,
            "dossierLoaded": 0,
            "dossierTotal": len(debate_layer._DOSSIER_SPEC),
            "statusText": "Queued, preparing objective dossier…" if english else "任务已创建，准备拉取客观事实底稿…",
            "progress": [],
            "missing": [],
            "stages": [],
            "error": "",
            "completed": False,
            "lastSeq": 0,
            "events": [],
        }
        if not self._slots.acquire(blocking=False):
            raise LimitExceeded("任务队列已满")
        if before_admit is not None:
            try:
                before_admit()
            except Exception:
                self._slots.release()
                raise
        with self._lock:
            self._prune_all_locked()
            self._jobs[job_id] = job
            self._controls[job_id] = control
            self._conditions[job_id] = condition
            self._principal_jobs.setdefault(principal_id, []).append(job_id)
            snapshot = self._snapshot_locked(job)

        try:
            self._executor.submit(self._run_job, job_id, dict(cfg), control)
        except Exception:
            self._slots.release()
            raise
        return snapshot

    def _run_job(self, job_id: str, cfg: dict[str, Any], control: debate_layer.DebateControl) -> None:
        timeout_timer: threading.Timer | None = None
        try:
            with self._lock:
                job = self._jobs.get(job_id)
                if not job or job["status"] in TERMINAL_STATUSES:
                    return
                cond = self._conditions[job_id]
                english = job["lang"] == "en"
                code = job["code"]
                rounds = job["rounds"]
                now_ms = _now_ms(self._clock)
                job["status"] = "running"
                job["startedAt"] = now_ms
                job["stageStartedAt"] = now_ms
                job["updatedAt"] = now_ms
                cond.notify_all()

            timed_out = threading.Event()

            def _enforce_deadline() -> None:
                timed_out.set()
                timeout_msg = (
                    "Debate reached the time limit. Partial output has been preserved."
                    if english else "辩论已达最长时限，已保留目前已生成的内容。"
                )
                with self._lock:
                    if job["status"] not in TERMINAL_STATUSES:
                        job["status"] = "failed"
                        job["phase"] = "error"
                        job["currentStage"] = None
                        job["error"] = timeout_msg
                        job["statusText"] = timeout_msg
                        job["finishedAt"] = _now_ms(self._clock)
                        self._append_event_locked(job, {"type": "error", "message": timeout_msg, "terminal": True})
                        cond.notify_all()
                control.cancel(background=True)

            effective_timeout = (
                self._explicit_timeout_seconds
                if self._explicit_timeout_seconds is not None
                else float(DEFAULT_JOB_TIMEOUT_SECONDS + max(0, rounds - 1) * EXTRA_ROUND_TIMEOUT_SECONDS)
            )
            timeout_timer = threading.Timer(effective_timeout, _enforce_deadline)
            timeout_timer.daemon = True
            timeout_timer.start()

            failed_any = False
            finished_stages: set[str] = set()
            saw_done = False

            try:
                kwargs: dict[str, Any] = {"control": control}
                if english:
                    kwargs["lang"] = "en"
                stream = self._stream_fn(cfg, code, rounds, **kwargs)
                for ev in stream:
                    if timed_out.is_set() or control.stopped.is_set():
                        break

                    ev_type = ev.get("type")
                    with self._lock:
                        if job["status"] in TERMINAL_STATUSES:
                            return
                        now_ms = _now_ms(self._clock)
                        if ev_type == "status":
                            job["statusText"] = str(ev.get("message") or "")
                            self._append_event_locked(job, ev)
                        elif ev_type == "dossier_progress":
                            loaded = int(ev.get("loaded") or 0)
                            total = int(ev.get("total") or job["dossierTotal"])
                            job["phase"] = "dossier"
                            job["dossierLoaded"] = loaded
                            job["dossierTotal"] = total
                            job["statusText"] = (
                                f"Fetching objective dossier… {loaded}/{total}"
                                if english else f"正在拉取客观事实底稿… {loaded}/{total}"
                            )
                            job["progress"].append({"title": str(ev.get("title") or ""), "ok": bool(ev.get("ok"))})
                            self._append_event_locked(job, ev)
                        elif ev_type == "dossier":
                            job["missing"] = [str(m) for m in (ev.get("missing") or [])]
                            job["statusText"] = "Dossier ready. Starting debate" if english else "底稿就绪，辩论开始"
                            self._append_event_locked(job, ev)
                        elif ev_type == "stage":
                            stage_key = str(ev.get("stage") or "")
                            label = str(ev.get("label") or stage_key)
                            job["phase"] = "stage"
                            job["currentStage"] = stage_key
                            job["stageStartedAt"] = now_ms
                            job["statusText"] = f"{label} is analyzing…" if english else f"{label}正在思考与撰写…"
                            job["stages"].append({
                                "stage": stage_key,
                                "label": label,
                                "content": "",
                                "done": False,
                                "failed": False,
                            })
                            self._append_event_locked(job, ev)
                        elif ev_type == "delta":
                            stage_key = str(ev.get("stage") or "")
                            text = str(ev.get("text") or "")
                            for box in job["stages"]:
                                if box["stage"] == stage_key and not box["done"]:
                                    box["content"] += text
                                    break
                            self._append_event_locked(job, ev)
                        elif ev_type == "stage_done":
                            stage_key = str(ev.get("stage") or "")
                            content = str(ev.get("content") or "")
                            stage_failed = bool(ev.get("failed"))
                            failed_any = failed_any or stage_failed or not content.strip()
                            finished_stages.add(stage_key)
                            for box in job["stages"]:
                                if box["stage"] == stage_key and not box["done"]:
                                    box["content"] = content
                                    box["done"] = True
                                    box["failed"] = stage_failed
                                    break
                            self._append_event_locked(job, ev)
                        elif ev_type == "error":
                            msg = str(ev.get("message") or "")
                            failed_any = True
                            job["error"] = msg
                            if not ev.get("stage"):
                                job["status"] = "failed"
                                job["phase"] = "error"
                                job["statusText"] = msg or ("Debate did not finish." if english else "辩论未完成，请检查后重试")
                                job["finishedAt"] = now_ms
                                self._append_event_locked(job, {**ev, "terminal": True})
                                cond.notify_all()
                                return
                            self._append_event_locked(job, ev)
                        elif ev_type == "done":
                            saw_done = True
                            expected = job["stagesPlan"]
                            complete = (not failed_any) and all(st in finished_stages for st in expected)
                            job["completed"] = complete
                            job["status"] = "completed"
                            job["phase"] = "done"
                            job["currentStage"] = None
                            job["finishedAt"] = now_ms
                            job["statusText"] = (
                                ("Debate complete" if english else "辩论完成")
                                if complete else (
                                    "Some stages were incomplete or failed; no full result was produced"
                                    if english else "本轮有缺失或失败内容，未形成完整结果"
                                )
                            )
                            self._append_event_locked(job, {**ev, "completed": complete, "terminal": True})
                            cond.notify_all()
                            return
                        cond.notify_all()
            except Exception as exc:  # noqa: BLE001
                log.warning("Debate job %s failed (%s)", job_id, type(exc).__name__)
                if not control.stopped.is_set() and not timed_out.is_set():
                    msg = (
                        "The debate service is temporarily unavailable. Please try again."
                        if english else "辩论服务暂不可用，请稍后重试"
                    )
                    with self._lock:
                        if job["status"] not in TERMINAL_STATUSES:
                            job["status"] = "failed"
                            job["phase"] = "error"
                            job["error"] = msg
                            job["statusText"] = msg
                            job["finishedAt"] = _now_ms(self._clock)
                            self._append_event_locked(job, {"type": "error", "message": msg, "terminal": True})
                            cond.notify_all()
                    return
            finally:
                control.release()

            with self._lock:
                if job["status"] in TERMINAL_STATUSES:
                    return
                now_ms = _now_ms(self._clock)
                job["finishedAt"] = now_ms
                if timed_out.is_set():
                    timeout_msg = (
                        "Debate reached the time limit. Partial output has been preserved."
                        if english else "辩论已达最长时限，已保留目前已生成的内容。"
                    )
                    job["status"] = "failed"
                    job["phase"] = "error"
                    job["error"] = timeout_msg
                    job["statusText"] = timeout_msg
                    self._append_event_locked(job, {"type": "error", "message": timeout_msg, "terminal": True})
                elif control.stopped.is_set():
                    stop_msg = (
                        "Stopped. Generated text is for reading only; subsequent roles will not start."
                        if english else "已中止，已生成内容仅供阅读；后续角色不会继续启动"
                    )
                    job["status"] = "stopped"
                    job["phase"] = "stopped"
                    job["statusText"] = stop_msg
                    self._append_event_locked(job, {"type": "stopped", "message": stop_msg, "terminal": True})
                elif not saw_done:
                    err_msg = (
                        "Debate stream disconnected before completion. Please try again."
                        if english else "辩论连接中断，未收到完整结束标记，请重试"
                    )
                    job["status"] = "failed"
                    job["phase"] = "error"
                    job["error"] = err_msg
                    job["statusText"] = err_msg
                    self._append_event_locked(job, {"type": "error", "message": err_msg, "terminal": True})
                cond.notify_all()
        finally:
            if timeout_timer is not None:
                timeout_timer.cancel()
            self._slots.release()

    def get(self, principal_id: str, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            self._prune_all_locked()
            job = self._jobs.get(job_id)
            if not job or job["principalId"] != principal_id:
                return None
            return self._snapshot_locked(job)

    def latest(self, principal_id: str) -> dict[str, Any] | None:
        with self._lock:
            self._prune_all_locked()
            ids = self._principal_jobs.get(principal_id, [])
            if not ids:
                return None
            for job_id in reversed(ids):
                job = self._jobs.get(job_id)
                if job and job["status"] not in TERMINAL_STATUSES:
                    return self._snapshot_locked(job)
            for job_id in reversed(ids):
                job = self._jobs.get(job_id)
                if job:
                    return self._snapshot_locked(job)
            return None

    def cancel(self, principal_id: str, job_id: str) -> dict[str, Any] | None:
        with self._lock:
            job = self._jobs.get(job_id)
            if not job or job["principalId"] != principal_id:
                return None
            control = self._controls.get(job_id)
            cond = self._conditions.get(job_id)
            english = job["lang"] == "en"
            if job["status"] not in TERMINAL_STATUSES:
                if control:
                    control.cancel(background=True)
                stop_msg = (
                    "Stopped. Generated text is for reading only; subsequent roles will not start."
                    if english else "已中止，已生成内容仅供阅读；后续角色不会继续启动"
                )
                job["status"] = "stopped"
                job["phase"] = "stopped"
                job["currentStage"] = None
                job["statusText"] = stop_msg
                job["finishedAt"] = _now_ms(self._clock)
                self._append_event_locked(job, {"type": "stopped", "message": stop_msg, "terminal": True})
                if cond:
                    cond.notify_all()
            return self._snapshot_locked(job)

    def open_event_stream(
        self,
        principal_id: str,
        job_id: str,
        after: int = 0,
        *,
        heartbeat_seconds: float = 2.0,
    ) -> Iterator[dict[str, Any]]:
        """Atomically validate ownership and return a generator bound to the job."""
        cursor = max(0, int(after))
        with self._lock:
            self._prune_all_locked()
            job = self._jobs.get(job_id)
            if not job or job["principalId"] != principal_id:
                raise KeyError(job_id)
            cond = self._conditions[job_id]

        def _gen() -> Iterator[dict[str, Any]]:
            nonlocal cursor
            while True:
                batch: list[dict[str, Any]] = []
                terminal = False
                last_seq = cursor
                with self._lock:
                    events = job["events"]
                    if cursor < len(events):
                        batch = [copy.deepcopy(ev) for ev in events[cursor:]]
                        cursor = len(events)
                    terminal = job["status"] in TERMINAL_STATUSES and cursor >= len(events)
                    last_seq = job["lastSeq"]
                    if not batch and not terminal:
                        cond.wait(timeout=heartbeat_seconds)
                        events = job["events"]
                        if cursor < len(events):
                            batch = [copy.deepcopy(ev) for ev in events[cursor:]]
                            cursor = len(events)
                        terminal = job["status"] in TERMINAL_STATUSES and cursor >= len(events)
                        last_seq = job["lastSeq"]

                if batch:
                    for ev in batch:
                        yield ev
                elif not terminal:
                    yield {"type": "heartbeat", "seq": last_seq, "jobId": job_id, "ts": _now_ms(self._clock)}

                if terminal:
                    return

        return _gen()

    def iter_events(
        self,
        principal_id: str,
        job_id: str,
        after: int = 0,
        *,
        heartbeat_seconds: float = 5.0,
    ) -> Iterator[dict[str, Any]]:
        """Yield buffered and live events after `after` until the job reaches a terminal state."""
        return self.open_event_stream(principal_id, job_id, after=after, heartbeat_seconds=heartbeat_seconds)

    def shutdown(self) -> None:
        with self._lock:
            for control in self._controls.values():
                control.cancel(background=True)
            for cond in self._conditions.values():
                cond.notify_all()
        self._executor.shutdown(wait=False, cancel_futures=True)
