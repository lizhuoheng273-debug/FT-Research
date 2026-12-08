from __future__ import annotations

import logging
import threading
from concurrent.futures import ThreadPoolExecutor

from ai_limits import LimitExceeded
from i18n_messages import english_message
from session_store import RUN_TERMINAL, NotFound
from stream_runtime import buffered_events

log = logging.getLogger(__name__)


def _run_message(context, message: str) -> str:
    if context.get("_lang") == "en":
        return english_message(message, "The task could not be completed.")
    return message


class RunControl:
    def __init__(self, reserve):
        self._cancel = threading.Event()
        self._reserve = reserve

    @property
    def cancelled(self) -> bool:
        return self._cancel.is_set()

    def cancel(self) -> None:
        self._cancel.set()

    def wait(self, timeout: float) -> bool:
        return self._cancel.wait(timeout)

    def reserve(self) -> bool:
        if self.cancelled:
            raise LimitExceeded("任务已停止")
        return self._reserve()


class RunCleanupScheduler:
    def __init__(self, manager, interval: float = 30):
        self.manager = manager
        self.interval = interval
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def start(self) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        self._thread = threading.Thread(target=self._run, name="ft-guest-cleanup", daemon=True)
        self._thread.start()

    def _run(self) -> None:
        while not self._stop.wait(self.interval):
            try:
                self.manager.tick()
            except Exception:
                log.exception("guest cleanup tick failed")

    def stop(self) -> None:
        self._stop.set()
        if self._thread:
            self._thread.join(timeout=max(1, self.interval + 1))

    def is_alive(self) -> bool:
        return bool(self._thread and self._thread.is_alive())


class RunManager:
    def __init__(self, store, runner, limits, clock, max_workers: int = 2, queue_size: int = 8):
        self.store, self.runner, self.limits, self.clock = store, runner, limits, clock
        self.executor = ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="ft-ai")
        self.slots = threading.BoundedSemaphore(max_workers + queue_size)
        self.controls: dict[str, RunControl] = {}
        self.control_owners: dict[str, str] = {}
        self.lock = threading.RLock()
        self.store.recover_interrupted()

    def submit(self, principal, conversation_id, request_id, question, context, ip: str = "unknown") -> dict:
        run = self.store.create_run(principal, conversation_id, request_id, question, context)
        if not run["created"]:
            return run
        try:
            self.limits.reserve_question(principal)
        except LimitExceeded:
            self.store.finish_run(run["id"], "failed", {"code": "question_limit", "message": _run_message(context, "本次访客体验的提问额度已用尽")})
            raise
        if not self.slots.acquire(blocking=False):
            self.store.finish_run(run["id"], "failed", {"code": "queue_full", "message": _run_message(context, "任务队列已满")})
            raise LimitExceeded("任务队列已满")
        control = RunControl(lambda: self.limits.reserve(principal, ip, run["id"]))
        with self.lock:
            self.controls[run["id"]] = control
            self.control_owners[run["id"]] = principal.id
        self.executor.submit(self._execute, principal, run["id"], control, ip)
        return run

    def _execute(self, principal, run_id: str, control: RunControl, ip: str = "unknown") -> None:
        stream = None
        context = {}

        def finish(status, message, code=None):
            payload = {"message": _run_message(context, message)}
            if code is not None:
                payload["code"] = code
            self.store.finish_run(run_id, status, payload)

        try:
            run = self.store.run_for_principal(principal, run_id)
            context = run.get("context") or {}
            self.limits.reserve(principal, ip, run_id)
            if not self.store.transition_run(run_id, "queued", "running"):
                return
            stream = buffered_events(self.runner(run, control), control, run["deadline"], self.clock)
            for event in stream:
                if control.cancelled:
                    break
                if self.clock() >= run["deadline"]:
                    control.cancel()
                    finish("failed", "本次分析已达时限，已保留部分回答", "deadline")
                    return
                event_type = str(event.get("type", "error"))
                payload = dict(event.get("payload") or {})
                if "text" in event and "text" not in payload:
                    payload["text"] = event["text"]
                if event_type in {"done", "error", "stopped", "interrupted"}:
                    status = {"done": "completed", "error": "failed"}.get(event_type, event_type)
                    self.store.finish_run(run_id, status, payload)
                    return
                self.store.append_event(run_id, event_type, payload)
            finish("stopped" if control.cancelled else "failed",
                   "已停止" if control.cancelled else "模型流意外中断，已保留部分回答")
        except LimitExceeded as exc:
            finish("failed", str(exc), "limit")
        except TimeoutError:
            control.cancel()
            finish("failed", "分析已达总时限，已保留部分回答", "deadline")
        except Exception as exc:
            log.warning("AI run %s failed (%s)", run_id, type(exc).__name__)
            finish("failed", "模型服务连接中断，已保留部分回答", "runner_error")
        finally:
            try:
                if stream is not None and hasattr(stream, "close"):
                    stream.close()
            finally:
                with self.lock:
                    self.controls.pop(run_id, None)
                    self.control_owners.pop(run_id, None)
                self.slots.release()

    def cancel(self, principal, run_id: str) -> bool:
        run = self.store.run_for_principal(principal, run_id)
        if run["status"] in RUN_TERMINAL:
            return False
        with self.lock:
            control = self.controls.get(run_id)
            if control:
                control.cancel()
        message = _run_message(run.get("context") or {}, "已停止，已保留部分回答")
        return self.store.finish_run(run_id, "stopped", {"message": message}) or self.store.run_for_principal(principal, run_id)["status"] == "stopped"

    def purge_guest(self, principal_id: str) -> None:
        with self.lock:
            ids = [run_id for run_id, owner_id in self.control_owners.items() if owner_id == principal_id]
            for run_id in ids:
                control = self.controls.get(run_id)
                if control:
                    control.cancel()
        self.store.purge_guest(principal_id)

    def tick(self) -> None:
        now = float(self.clock())
        for session in self.store.guest_sessions(now):
            try:
                principal = self.store.principal_by_id(session["principal_id"])
            except NotFound:
                continue
            with self.store._connect() as conn:
                runs = conn.execute("SELECT id,status FROM run WHERE principal_id=? AND status IN ('queued','running')", (principal.id,)).fetchall()
            for run in runs:
                if session.get("revoked") or session["last_heartbeat"] + 90 <= now:
                    try:
                        self.cancel(principal, run["id"])
                    except NotFound:
                        pass
            if session.get("revoked") or session["expires_at"] <= now or session["last_heartbeat"] + 1800 <= now:
                self.purge_guest(principal.id)

    def shutdown(self) -> None:
        self.executor.shutdown(wait=True, cancel_futures=False)
