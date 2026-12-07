"""Regression tests for critical & high-severity bugs caught during Codex collaborative review."""

from __future__ import annotations

import sqlite3
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import pytest

import aihot_api
import chat
import financial_daily_sources
import market_chart
import market_review
import market_review_brief
import route_policy
from ai_jobs import RunManager
from ai_limits import LimitExceeded, Limits
from financial_news_store import FinancialNewsStore
from session_store import SessionStore


def test_cancel_run_route_is_authenticated():
    assert route_policy.policy_for("POST", "/api/runs/run-123/cancel") == "authenticated"
    assert route_policy.policy_for("GET", "/api/runs/run-123/events") == "authenticated"


def test_purge_guest_does_not_crash_when_other_user_has_active_run(tmp_path):
    now = [1_700_000_000.0]
    store = SessionStore(tmp_path / "sessions.sqlite3", clock=lambda: now[0])
    owner = store.create_principal("owner")
    guest = store.create_principal("guest")
    owner_conv = store.create_conversation(owner, "chat", {"type": "news"}, title="owner-chat")
    guest_conv = store.create_conversation(guest, "chat", {"type": "news"}, title="guest-chat")
    limits = Limits(store, guest_calls=10, ip_calls=2, site_calls=10, guest_questions=5)

    started = __import__("threading").Event()
    release = __import__("threading").Event()

    def runner(run, control):
        started.set()
        release.wait(2.0)
        yield {"type": "done", "payload": {"trace": [], "rounds": 1}}

    mgr = RunManager(store, runner, limits, clock=lambda: now[0], max_workers=2)
    try:
        mgr.submit(owner, owner_conv["id"], "req-owner-1", "owner q", {}, ip="1.1.1.1")
        assert started.wait(1.0)
        # Must NOT raise NotFound when owner has an active run in mgr.controls
        mgr.purge_guest(guest.id)
        with pytest.raises(Exception):
            store.principal_by_id(guest.id)
        assert store.get_conversation(owner, owner_conv["id"])["id"] == owner_conv["id"]
    finally:
        release.set()
        mgr.shutdown()


def test_run_manager_charges_real_client_ip_not_hardcoded_worker(tmp_path):
    now = [1_700_000_000.0]
    store = SessionStore(tmp_path / "sessions.sqlite3", clock=lambda: now[0])
    guest1 = store.create_principal("guest")
    guest2 = store.create_principal("guest")
    c1 = store.create_conversation(guest1, "chat", {"type": "news"}, title="g1")
    c2 = store.create_conversation(guest2, "chat", {"type": "news"}, title="g2")
    limits = Limits(store, guest_calls=10, ip_calls=1, site_calls=10, guest_questions=5)

    def runner(run, control):
        yield {"type": "done", "payload": {"trace": [], "rounds": 1}}

    mgr = RunManager(store, runner, limits, clock=lambda: now[0], max_workers=1)
    try:
        r1 = mgr.submit(guest1, c1["id"], "r1", "q1", {}, ip="203.0.113.10")
        r2 = mgr.submit(guest2, c2["id"], "r2", "q2", {}, ip="203.0.113.20")
        mgr.shutdown()
        # Different client IPs must BOTH succeed under ip_calls=1 (would have failed if both billed to "worker")
        assert store.run_for_principal(guest1, r1["id"])["status"] == "completed"
        assert store.run_for_principal(guest2, r2["id"])["status"] == "completed"
    finally:
        mgr.shutdown()


def test_sse_stream_raises_on_premature_eof_without_done_or_finish_reason():
    class TruncatedResp:
        def iter_content(self, chunk_size=None):
            yield b'data: {"choices":[{"delta":{"content":"half answer"}}]}\n'

    gen = chat._iter_sse_deltas(TruncatedResp())
    assert next(gen) == {"content": "half answer"}
    with pytest.raises(RuntimeError, match="中断"):
        list(gen)

    class NormalResp:
        def iter_content(self, chunk_size=None):
            yield b'data: {"choices":[{"delta":{"content":"full"},"finish_reason":"stop"}]}\n'
            yield b"data: [DONE]\n"

    assert list(chat._iter_sse_deltas(NormalResp())) == [{"content": "full"}]

    class TrailingNoNewlineResp:
        def iter_content(self, chunk_size=None):
            yield b'data: {"choices":[{"delta":{"content":"final"},"finish_reason":"stop"}]}'

    assert list(chat._iter_sse_deltas(TrailingNoNewlineResp())) == [{"content": "final"}]


def test_save_events_skips_pruned_report_ids_and_leaves_clean_transaction(tmp_path):
    now = datetime(2026, 11, 27, 10, 0, tzinfo=timezone.utc)
    store = FinancialNewsStore(tmp_path / "news.sqlite3", now_fn=lambda: now)
    try:
        rid = store.upsert_reports([
            {"title": "valid report", "publishedAt": now.isoformat(), "originalUrl": "https://example.com/1"}
        ])[0]
        store.save_events([{"id": "ev-1", "title": "event one", "reportIds": [rid, "pruned-nonexistent-id"]}])
        assert not store._conn.in_transaction
        loaded = store.load_events()
        assert len(loaded) == 1
        assert len(loaded[0]["reports"]) == 1
    finally:
        store.close()


def test_aihot_report_edition_validates_before_overwriting_cache(tmp_path):
    client = aihot_api.AihotClient(base_url="https://aihot.test", cache_dir=str(tmp_path))
    responses = [
        {"report": {"date": "2026-11-27", "title": "Valid Daily"}},
        {"error": "temporary upstream issue"},
    ]

    class FakeResp:
        def __init__(self, data):
            self._data = data
            self.status_code = 200
            self.headers = {}

        def raise_for_status(self):
            return None

        def json(self):
            return self._data

    idx = [0]
    client._session.get = lambda *a, **kw: FakeResp(responses[min(idx[0], len(responses) - 1)])

    first = client.report_edition("daily", "2026-11-27")
    assert first["report"]["title"] == "Valid Daily"
    assert first["stale"] is False

    # Force re-fetch and return malformed HTTP 200 payload -> must NOT overwrite valid cache!
    client._checked.clear()
    idx[0] = 1
    second = client.report_edition("daily", "2026-11-27")
    assert second["report"]["title"] == "Valid Daily"
    assert second["stale"] is True


def test_market_chart_weekly_cross_year_iso_week_and_shanghai_trading_ttl():
    bars = [
        {"time": "2024-12-30", "open": 10.0, "high": 11.0, "low": 9.5, "close": 10.5, "average": 10.2, "volume": 100.0, "amount": 1000.0},
        {"time": "2024-12-31", "open": 10.5, "high": 11.5, "low": 10.0, "close": 11.0, "average": 10.8, "volume": 120.0, "amount": 1200.0},
        {"time": "2025-01-02", "open": 11.0, "high": 12.0, "low": 10.8, "close": 11.8, "average": 11.4, "volume": 150.0, "amount": 1600.0},
    ]
    weekly = market_chart._aggregate(bars, "weekly")
    assert len(weekly) == 1
    assert weekly[0]["open"] == 10.0
    assert weekly[0]["close"] == 11.8
    assert weekly[0]["volume"] == 370.0

    # 01:31 UTC on Tuesday == 09:31 Asia/Shanghai -> active A-share trading session -> 60s TTL for daily
    utc_open = datetime(2026, 11, 24, 1, 31, tzinfo=timezone.utc)
    assert market_chart.cache_ttl("daily", now=utc_open) == 60


def test_sse_official_stock_amount_ignores_market_cap_and_volume_rows():
    sse_rows = [
        {"单日情况": "总市值", "股票": 500000.0, "主板A": 450000.0},
        {"单日情况": "成交量", "股票": 3000.0, "主板A": 2500.0},
        {"单日情况": "成交金额", "股票": 300.0, "主板A": 280.0},
    ]
    assert market_review.extract_official_stock_amount(sse_rows) == 30_000_000_000


def test_market_review_brief_retries_after_failure_cooldown(tmp_path):
    now = [datetime(2026, 11, 27, 16, 0, tzinfo=market_review.BEIJING)]
    calls = [0]

    def llm(_prompt):
        calls[0] += 1
        if calls[0] == 1:
            raise RuntimeError("transient glm outage")
        return "沪指放量收涨，科技板块领涨。"

    svc = market_review_brief.MarketReviewBriefService(cache_dir=tmp_path, now_fn=lambda: now[0], llm_call=llm)
    snap = {
        "tradingDate": "2026-11-27",
        "generatedAt": "2026-11-27T15:30:00+08:00",
        "final": True,
        "partial": False,
        "indices": [
            {"code": "000001", "name": "上证指数", "price": 3400, "changePct": 1.2},
            {"code": "399001", "name": "深证成指", "price": 11000, "changePct": 1.5},
            {"code": "399006", "name": "创业板指", "price": 2300, "changePct": 2.1},
        ],
        "breadth": {"up": 3500, "down": 1200},
        "liquidity": {"todayAmountYuan": 1_500_000_000_000, "previousAmountYuan": 1_300_000_000_000},
    }
    first = svc.generate(snap)
    assert first["status"] == "unavailable"
    # After cooldown (6 minutes), same snapshot retries and succeeds!
    now[0] = now[0] + timedelta(minutes=6)
    second = svc.generate(snap)
    assert second["status"] == "generated"
    assert "沪指" in second["text"]


def test_parse_json_source_rejects_unrecognized_structure():
    spec = financial_daily_sources.DAILY_SOURCES[0]
    with pytest.raises(ValueError, match="unrecognized"):
        financial_daily_sources._parse_json_source({"error": "rate_limited"}, spec, now=datetime.now(timezone.utc))
