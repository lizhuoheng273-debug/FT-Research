import json
import sqlite3
import threading
import time

from fastapi.testclient import TestClient

import app
import debate_jobs
import i18n_translate as i18n
import route_policy


def test_debate_job_survives_subscriber_disconnect_and_replays_events():
    gate = threading.Event()

    def fake_stream(cfg, code, rounds, control=None, lang="zh"):
        yield {"type": "status", "message": "正在拉取客观事实底稿…"}
        yield {"type": "dossier_progress", "title": "实时行情", "ok": True, "loaded": 1, "total": 13}
        gate.wait(2.0)
        if control and control.stopped.is_set():
            return
        yield {"type": "stage", "stage": "bull", "label": "多方研究员"}
        yield {"type": "delta", "stage": "bull", "text": "多方核心观点"}
        yield {"type": "stage_done", "stage": "bull", "label": "多方研究员", "content": "多方核心观点", "failed": False}
        yield {"type": "stage", "stage": "bear", "label": "空方研究员"}
        yield {"type": "stage_done", "stage": "bear", "label": "空方研究员", "content": "空方核心质疑", "failed": False}
        yield {"type": "stage", "stage": "referee", "label": "中立主持"}
        yield {"type": "stage_done", "stage": "referee", "label": "中立主持", "content": "分歧汇总", "failed": False}
        yield {"type": "done", "code": code, "stages": []}

    manager = debate_jobs.DebateJobManager(stream_fn=fake_stream)
    try:
        job = manager.submit("user-a", {"apiKey": "k"}, "600519", 1, stock_name="贵州茅台")
        # First subscriber reads initial events and disconnects before completion
        sub1 = manager.iter_events("user-a", job["jobId"], after=0, heartbeat_seconds=0.2)
        ev1 = next(sub1)
        ev2 = next(sub1)
        assert ev1["type"] == "status"
        assert ev2["type"] == "dossier_progress"
        sub1.close()

        # Background job continues running even though subscriber disconnected
        gate.set()
        replayed = list(manager.iter_events("user-a", job["jobId"], after=ev2["seq"], heartbeat_seconds=0.2))
        assert any(ev["type"] == "done" and ev["completed"] is True for ev in replayed)

        snap = manager.get("user-a", job["jobId"])
        assert snap is not None
        assert snap["status"] == "completed"
        assert snap["completed"] is True
        assert snap["stockName"] == "贵州茅台"
        assert len(snap["stages"]) == 3
        # Principal isolation
        assert manager.get("user-b", job["jobId"]) is None
        assert manager.latest("user-b") is None
        assert manager.latest("user-a")["jobId"] == job["jobId"]
    finally:
        manager.shutdown()


def test_debate_job_cancel_stops_background_run():
    started = threading.Event()
    stopped_flag = threading.Event()

    def slow_stream(cfg, code, rounds, control=None, lang="zh"):
        started.set()
        yield {"type": "status", "message": "正在拉取客观事实底稿…"}
        for _ in range(50):
            if control and control.stopped.is_set():
                stopped_flag.set()
                return
            time.sleep(0.02)

    manager = debate_jobs.DebateJobManager(stream_fn=slow_stream)
    try:
        job = manager.submit("user-a", {"apiKey": "k"}, "600519", 1)
        assert started.wait(1.0)
        cancelled = manager.cancel("user-a", job["jobId"])
        assert cancelled is not None
        assert cancelled["status"] == "stopped"
        assert stopped_flag.wait(1.5)
    finally:
        manager.shutdown()


def test_debate_jobs_http_routes_and_policy(monkeypatch):
    def fake_stream(cfg, code, rounds, control=None, lang="zh"):
        yield {"type": "status", "message": "Collecting…" if lang == "en" else "拉取中…"}
        yield {"type": "stage", "stage": "bull", "label": "Bull" if lang == "en" else "多方"}
        yield {"type": "stage_done", "stage": "bull", "label": "Bull", "content": "Case", "failed": False}
        yield {"type": "stage", "stage": "bear", "label": "Bear"}
        yield {"type": "stage_done", "stage": "bear", "label": "Bear", "content": "Risk", "failed": False}
        yield {"type": "stage", "stage": "referee", "label": "Mod"}
        yield {"type": "stage_done", "stage": "referee", "label": "Mod", "content": "Summary", "failed": False}
        yield {"type": "done", "code": code, "stages": []}

    manager = debate_jobs.DebateJobManager(stream_fn=fake_stream)
    monkeypatch.setattr(app.app.state, "auth", None)
    monkeypatch.setattr(app.app.state, "debate_jobs", manager)
    monkeypatch.setattr(app.glm_config, "load_glm_config", lambda: {"provider": "glm", "apiKey": "k", "baseURL": "https://example.test", "model": "glm-5.3-flash"})

    try:
        with TestClient(app.app) as client:
            res = client.post("/api/debate/jobs", json={"code": "600519", "rounds": 1, "stockName": "Kweichow Moutai", "lang": "en"})
            assert res.status_code == 202
            job_id = res.json()["job"]["jobId"]

            events_res = client.get(f"/api/debate/jobs/{job_id}/events?after=0")
            assert events_res.status_code == 200
            lines = [json.loads(line) for line in events_res.text.splitlines() if line.strip()]
            assert any(ev["type"] == "done" for ev in lines)

            latest = client.get("/api/debate/jobs/latest")
            assert latest.status_code == 200
            assert latest.json()["job"]["jobId"] == job_id
            assert latest.json()["job"]["completed"] is True

        assert route_policy.policy_for("POST", "/api/debate/jobs") == "authenticated"
        assert route_policy.policy_for("GET", "/api/debate/jobs/latest") == "authenticated"
        assert route_policy.policy_for("GET", "/api/debate/jobs/abc123") == "authenticated"
        assert route_policy.policy_for("GET", "/api/debate/jobs/abc123/events") == "authenticated"
        assert route_policy.policy_for("POST", "/api/debate/jobs/abc123/cancel") == "authenticated"
    finally:
        manager.shutdown()


def test_i18n_rejects_unparenthesized_cjk_and_heals_dirty_cache(tmp_path):
    cache = tmp_path / "dirty.sqlite"
    src = "贵州茅台发布三季度业绩报告"
    # Seed a dirty legacy cache entry with stray CJK outside parentheses
    i18n._write_cache({src: "贵州茅台 releases Q3 earnings report"}, "news", cache)
    # _read_cache must reject dirty entry so it gets re-translated
    assert i18n._read_cache([src], "news", cache) == {}

    # Stray CJK outside parentheses must not be accepted or cached
    assert i18n.translate_texts_to_en(
        [src], domain="news", cache_path=cache, llm_fn=lambda batch: ["贵州茅台 releases Q3 earnings report"]
    ) == [src]

    # Clean translation heals and overwrites the cache
    clean = "Kweichow Moutai releases Q3 earnings report"
    assert i18n.translate_texts_to_en(
        [src], domain="news", cache_path=cache, llm_fn=lambda batch: [clean]
    ) == [clean]
    with sqlite3.connect(cache) as conn:
        row = conn.execute("SELECT en_text FROM translations WHERE src_text = ?", (src,)).fetchone()
        assert row == (clean,)


def test_i18n_deterministic_terms_and_relative_time_patterns():
    samples = ["证监会", "国家统计局", "海外公司事件与财报", "刚刚", "5分钟前", "2小时前", "3天前", "今天 09:30", "近5年"]
    translated = i18n.translate_texts_to_en(samples, llm_fn=lambda _: (_ for _ in ()).throw(AssertionError("should be deterministic")))
    assert translated == [
        "CSRC", "NBS China", "Global Companies & Earnings",
        "Just now", "5m ago", "2h ago", "3d ago", "Today 09:30", "Past 5 Years",
    ]


def test_debate_job_enforces_real_timeout_on_stalled_stream_and_bounds_queue():
    released = threading.Event()
    blocked_calls = 0

    def stalled_stream(cfg, code, rounds, control=None, lang="zh"):
        nonlocal blocked_calls
        blocked_calls += 1
        # Simulate a hung upstream read that never yields until cancelled
        if control:
            control.stopped.wait(2.0)
        released.set()
        if False:
            yield {}

    manager = debate_jobs.DebateJobManager(
        stream_fn=stalled_stream,
        max_workers=1,
        queue_size=1,
        job_timeout_seconds=0.12,
    )
    try:
        j1 = manager.submit("u1", {"apiKey": "k"}, "600519", 1)
        j2 = manager.submit("u1", {"apiKey": "k"}, "000858", 1)
        # Queue is now full (1 worker + 1 queued)
        import pytest
        from ai_limits import LimitExceeded
        with pytest.raises(LimitExceeded):
            manager.submit("u1", {"apiKey": "k"}, "300750", 1)

        # Wait for the real timer deadline to fire and free the worker even though stream never yielded
        assert released.wait(1.5)
        deadline = time.time() + 1.5
        while time.time() < deadline:
            s1 = manager.get("u1", j1["jobId"])
            s2 = manager.get("u1", j2["jobId"])
            if s1 and s1["status"] == "failed" and s2 and s2["status"] == "failed":
                break
            time.sleep(0.03)
        assert manager.get("u1", j1["jobId"])["status"] == "failed"
        assert manager.get("u1", j2["jobId"])["status"] == "failed"
    finally:
        manager.shutdown()


def test_debate_principal_does_not_swallow_csrf_error_when_not_public_demo(monkeypatch, tmp_path):
    from auth import AuthService, hash_password
    from session_store import SessionStore

    store = SessionStore(tmp_path / "sessions.sqlite3")
    auth_svc = AuthService(store, hash_password("secret-pass"))
    monkeypatch.setenv("FT_PUBLIC_DEMO", "false")
    monkeypatch.setattr(app.app.state, "auth", auth_svc)
    monkeypatch.setattr(app.glm_config, "load_glm_config", lambda: {"provider": "glm", "apiKey": "k", "baseURL": "https://example.test", "model": "glm-5.3-flash"})

    with TestClient(app.app) as client:
        # Unauthenticated request must get 401, never fall back to shared "local"
        assert client.get("/api/debate/jobs/latest").status_code == 401
        assert client.post("/api/debate/jobs", json={"code": "600519", "rounds": 1}).status_code == 401

        login = client.post("/api/auth/login", json={"password": "secret-pass"})
        assert login.status_code == 200
        # Authenticated owner session missing X-CSRF-Token must receive 403, never fall back to "local"
        res = client.post("/api/debate/jobs", json={"code": "600519", "rounds": 1})
        assert res.status_code == 403


def test_debate_two_round_context_scoping_and_stream_disable_thinking_fallback(monkeypatch):
    import chat
    import debate
    from types import SimpleNamespace

    # Verify _build_messages scopes rebuttal context and trims oversized utterances
    long_text = "论据" * 2000
    transcript = [
        {"stage": "bull", "content": "BULL_" + long_text},
        {"stage": "bear", "content": "BEAR_" + long_text},
        {"stage": "bull_rebut", "content": "BULL_REBUT_" + long_text},
    ]
    bull_rebut_msgs = debate._build_messages("bull_rebut", "FACTS", transcript[:2])
    assert "BEAR_" in bull_rebut_msgs[1]["content"]
    assert "BULL_" not in bull_rebut_msgs[1]["content"]
    assert len(bull_rebut_msgs[1]["content"]) < 2400

    bear_rebut_msgs = debate._build_messages("bear_rebut", "FACTS", transcript)
    assert "BULL_" in bear_rebut_msgs[1]["content"]
    assert "BULL_REBUT_" in bear_rebut_msgs[1]["content"]
    assert "BEAR_" not in bear_rebut_msgs[1]["content"]

    # Verify _call_llm_stream sends thinking=disabled for GLM and retries cleanly on HTTP 400
    payloads = []

    def fake_post(url, headers=None, json=None, timeout=None, stream=None):
        payloads.append(dict(json))
        if len(payloads) == 1:
            return SimpleNamespace(status_code=400, text="unsupported thinking", close=lambda: None)
        return SimpleNamespace(status_code=200, text="", close=lambda: None)

    monkeypatch.setattr(chat.requests, "post", fake_post)
    resp = chat._call_llm_stream(
        {"baseURL": "https://open.bigmodel.cn/api/paas/v4", "apiKey": "k", "model": "glm-5.3-flash", "disableThinking": True, "maxTokens": 2400},
        [{"role": "user", "content": "hi"}],
        use_tools=False,
    )
    assert resp.status_code == 200
    assert payloads[0]["thinking"] == {"type": "disabled"}
    assert payloads[0]["max_tokens"] == 2400
    assert "thinking" not in payloads[1]


