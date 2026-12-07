"""FT-Research 后端 —— A股数据层 HTTP 接口（FastAPI）。

端点全部在 /api 下，前端 vite 代理 /api → localhost:8900。
只读、无状态、按用户传入代码返回客观数据。不预置标的、不建议。

启动：
    uvicorn app:app --host 127.0.0.1 --port 8900
"""

from __future__ import annotations

import json
import math
import os
from pathlib import Path
import sys
import threading
import time
from contextlib import asynccontextmanager
from typing import Literal

import requests
from fastapi import FastAPI, HTTPException, Query, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

import astock
import chat as chat_layer
import cli_runtime
import debate as debate_layer
import gstock
import newsradar
import portfolio as pf
import market
import market_chart
import market_review
import company_profile
import myreports as mr
import reflection as reflect_layer
import signals
import glm_config
from financial_news import FinancialNewsScheduler, FinancialNewsService
from financial_daily import FinancialDailyScheduler, FinancialDailyService
from aihot_api import AihotClient, REPORT_BASE_URL
from aihot_reports import AihotReportClient
from report_archive import ReportArchive
from report_scheduler import DailyReportScheduler
from market_review_brief import MarketReviewBriefService
from market_review_scheduler import PostCloseReviewScheduler
from rss import RssFetchError, RssSecurityError, rss_catalog
from ai_jobs import RunCleanupScheduler, RunManager
from ai_limits import LimitExceeded, Limits
from auth import AuthService
from auth_routes import enforce_write_csrf, install_auth_routes, require_owner, require_principal
from conversation_routes import install_conversation_routes
from route_policy import allowed_tools, policy_for
from session_store import SessionStore, NotFound


from version import read_version

__version__ = read_version()

# Global headlines do not need the retired A-share reverse-market scan. Its
# per-stock network calls could hold the news lock and delay RSS for minutes.
# Legacy injection support stays in FinancialNewsService for explicit callers.
financial_news_service = FinancialNewsService()
financial_news_scheduler = FinancialNewsScheduler(financial_news_service)
_calendar_refresh_lock = threading.Lock()
_calendar_refresh_clock = time.monotonic
_calendar_refresh_last_attempt: float | None = None
_CALENDAR_REFRESH_COOLDOWN_SECONDS = 60
market_review_service = market_review.market_review_service
market_review_brief_service = MarketReviewBriefService()
market_review_scheduler = PostCloseReviewScheduler(market_review_service, market_review_brief_service)
financial_daily_service = FinancialDailyService(
    financial_news_service,
    market_review_service=market_review_service,
    global_indices_fn=market.get_global_indices_snapshot,
)
financial_daily_scheduler = FinancialDailyScheduler(financial_daily_service, refresh_upstream=True)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    if "pytest" not in sys.modules:
        astock.prewarm_a_stock_universe()
        market_review_service.prewarm()
        financial_news_scheduler.start()
        financial_daily_scheduler.start()
        market_review_scheduler.start()
        rss_catalog.start_scheduler(1800)
        getattr(_app.state, "run_cleanup_scheduler", None) and _app.state.run_cleanup_scheduler.start()
    try:
        yield
    finally:
        getattr(_app.state, "run_cleanup_scheduler", None) and _app.state.run_cleanup_scheduler.stop()
        getattr(_app.state, "run_manager", None) and _app.state.run_manager.shutdown()
        financial_daily_scheduler.stop()
        financial_news_scheduler.stop()
        market_review_scheduler.stop()
        rss_catalog.stop_scheduler()


app = FastAPI(title="FT-Research API", version=__version__, lifespan=lifespan)

# The session database is deliberately separate from market/RSS caches.  A
# missing password hash keeps local single-user development backwards
# compatible, while FT_PUBLIC_DEMO refuses to expose private APIs without it.
_session_data_dir = os.environ.get("VR_DATA_DIR", str(Path.home() / ".vibe-research"))
session_store = SessionStore(Path(_session_data_dir) / "sessions.sqlite3")
app.state.store = session_store
_owner_hash = (
    os.environ.get("FT_OWNER_PASSWORD_HASH", "").strip()
    or glm_config._read_env_file().get("FT_OWNER_PASSWORD_HASH", "").strip()
)
app.state.auth = AuthService(session_store, _owner_hash) if _owner_hash else None
app.state.secure_cookie = os.environ.get("FT_AUTH_SECURE_COOKIE", "false").lower() in {"1", "true", "yes"}
app.state.allowed_origins = {item.strip() for item in os.environ.get("FT_ALLOWED_ORIGINS", "").split(",") if item.strip()}


def _background_runner(run, control):
    principal = session_store.principal_by_id(run["principal_id"])
    cfg = glm_config.load_glm_config()
    if not cfg.get("apiKey"):
        yield {"type": "error", "payload": {"code": "model_unconfigured", "message": "后台模型尚未配置"}}
        return
    context_data = dict(run.get("context") or {})
    effort = context_data.pop("_reasoningEffort", "max")
    cfg = {**cfg, "reasoningEffort": effort if effort in {"low", "high", "max"} else "max"}
    context = json.dumps(context_data, ensure_ascii=False)
    history = session_store.history_for_model(principal, run["conversation_id"], 20)
    history.append({"role": "user", "content": run["question"]})
    requested_scope = (run.get("context") or {}).get("analysisScope", "general")
    analysis_scope = requested_scope if requested_scope in {"general", "market", "index", "sector", "stock"} else "general"
    first_call = True

    def _charge_call():
        nonlocal first_call
        # First upstream call is already reserved in RunManager._execute; charge each subsequent tool/synthesis round
        if first_call:
            first_call = False
            return
        control.reserve()

    for event in chat_layer.run_chat_stream(cfg, history, context, analysis_scope=analysis_scope, allowed_tool_names=allowed_tools(principal), on_llm_call=_charge_call):
        if control.cancelled:
            return
        payload = dict(event.get("payload") or {})
        payload.update({k: v for k, v in event.items() if k not in {"type", "payload"}})
        yield {"type": event.get("type", "error"), "payload": payload}


app.state.run_manager = RunManager(session_store, _background_runner, Limits(session_store), clock=session_store.clock)
app.state.run_cleanup_scheduler = RunCleanupScheduler(app.state.run_manager)
install_auth_routes(app)
install_conversation_routes(app)
aihot_client = AihotClient()
aihot_edition_client = AihotClient(base_url=os.environ.get("AIHOT_BASE_URL") or REPORT_BASE_URL)
report_archive = ReportArchive()
aihot_reports = AihotReportClient(report_archive)

# 每半小时后台刷新持仓数据
pf.start_scheduler(1800)
DailyReportScheduler(report_archive, aihot_client).start()

# CORS：默认放开（本地自托管友好）；公网部署时用 VR_ALLOW_ORIGINS 收紧成白名单。
#   例：VR_ALLOW_ORIGINS="https://myhost"  （逗号分隔多个）
_ORIGINS = [o.strip() for o in os.environ.get("VR_ALLOW_ORIGINS", "*").split(",") if o.strip()] or ["*"]
app.add_middleware(
    CORSMiddleware,
    allow_origins=_ORIGINS,
    allow_methods=["GET", "POST", "DELETE", "OPTIONS"],
    allow_headers=["*"],
)

# 可选鉴权：设了 VR_API_KEY 就要求所有 /api/* 带 `Authorization: Bearer <key>`
#   （本地自托管不设=开放；公网部署务必设，否则别人能读你的持仓/调你的后端）。
_API_KEY = os.environ.get("VR_API_KEY", "").strip()


@app.middleware("http")
async def _require_api_key(request: Request, call_next):
    if (
        _API_KEY
        and request.method != "OPTIONS"
        and request.url.path.startswith("/api/")
        and request.url.path != "/api/health"
    ):
        if request.headers.get("authorization", "") != f"Bearer {_API_KEY}":
            return JSONResponse({"detail": "未授权：缺少或错误的 API Key（VR_API_KEY）"}, status_code=401)
    return await call_next(request)


@app.middleware("http")
async def _enforce_demo_policy(request: Request, call_next):
    if os.environ.get("FT_PUBLIC_DEMO", "false").lower() not in {"1", "true", "yes"} or request.method == "OPTIONS" or not request.url.path.startswith("/api/"):
        return await call_next(request)
    policy = policy_for(request.method, request.url.path)
    if policy == "deny":
        return JSONResponse({"detail": "接口不存在"}, status_code=404)
    try:
        if policy == "owner":
            require_owner(request)
        elif policy == "authenticated":
            require_principal(request)
    except HTTPException as exc:
        return JSONResponse({"detail": exc.detail}, status_code=exc.status_code)
    return await call_next(request)

_CODE_RE = r"^\d{6}$"


def _validate(code: str) -> str:
    code = (code or "").strip()
    if not code.isdigit() or len(code) != 6:
        raise HTTPException(400, "代码必须是 6 位数字")
    return code


@app.get("/api/health")
def health():
    return {"ok": True, "service": "ft-research-api", "version": __version__}


class LLMConfig(BaseModel):
    provider: str = ""       # cli-* = 订阅接入（调本机 CLI）；其余 = API 接入
    baseURL: str = ""        # 订阅接入时留空
    apiKey: str = ""         # 订阅接入时留空
    model: str


class ChatReq(BaseModel):
    messages: list[dict]
    context: str = ""
    analysis_scope: Literal["general", "market", "index", "sector", "stock"] = "general"
    # V1 uses the server-side GLM configuration.  The optional legacy field is
    # accepted so old clients fail gracefully, but is never used for API calls.
    llm: LLMConfig | None = None


@app.get("/api/ai/status")
def ai_status():
    """Return redacted GLM configuration status; never expose the API key."""
    return glm_config.public_status()


@app.get("/api/ai/news")
def ai_news(mode: str = "selected", window: str = "24h", limit: int = Query(50, ge=1, le=100)):
    """AI HOT selected feed, normalized for the FT-Research frontend."""
    try:
        return aihot_client.items(mode=mode, window=window, limit=limit)
    except Exception as exc:  # noqa: BLE001 - translate upstream failure
        raise HTTPException(502, f"AI HOT 暂时不可用：{exc}") from exc


class RssResolveReq(BaseModel):
    url: str


class RssRefreshReq(BaseModel):
    sourceId: str = Field(min_length=1)
    url: str | None = None


RSS_REFRESH_COOLDOWN_SECONDS = 30
_rss_refresh_attempts: dict[str, float] = {}
_rss_refresh_results: dict[str, dict[str, object]] = {}


class _RssRefreshFlight:
    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: dict[str, object] | None = None
        self.error: tuple[int, object, dict[str, str] | None] | None = None


_rss_refresh_inflight: dict[str, _RssRefreshFlight] = {}
_rss_refresh_attempts_lock = threading.Lock()
_rss_refresh_clock = time.monotonic
_RSS_REFRESH_OUTCOMES = {"updated", "current", "cached"}


def _normalize_rss_refresh_result(result: dict[str, object]) -> dict[str, object]:
    outcome = result.get("outcome")
    if outcome not in _RSS_REFRESH_OUTCOMES:
        outcome = "current"
    try:
        added_count = max(0, int(result.get("addedCount", 0)))
    except (TypeError, ValueError):
        added_count = 0
    return {"source": result["source"], "outcome": outcome, "addedCount": added_count}


class FinancialNewsFollowingReq(BaseModel):
    codes: list[str] = Field(default_factory=list)
    page: int = 1
    pageSize: int = 20


@app.get("/api/ai/rss/sources")
def ai_rss_sources(urls: list[str] = Query(default=[])):
    """Return built-in and explicitly requested custom source snapshots.

    The URL list is only a cache lookup hint from the visitor's browser; it is
    not persisted as a server-side subscription relationship.
    """
    return {"sources": rss_catalog.sources(urls), "refreshing": rss_catalog.is_refreshing_builtins()}


@app.post("/api/ai/rss/refresh-all")
def ai_rss_refresh_all():
    """Refresh only the fixed built-in RSS allowlist in the background."""
    return rss_catalog.request_refresh_builtins()


@app.post("/api/ai/rss/resolve")
def ai_rss_resolve(request: RssResolveReq):
    """Validate, fetch and preview one RSS/Atom URL without saving a relation."""
    try:
        return {"source": rss_catalog.resolve(request.url)}
    except RssSecurityError as exc:
        raise HTTPException(400, str(exc)) from exc
    except RssFetchError as exc:
        raise HTTPException(502, str(exc)) from exc
    except Exception as exc:  # noqa: BLE001 - translate malformed feed boundary
        raise HTTPException(422, f"RSS/Atom 解析失败：{exc}") from exc


@app.post("/api/ai/rss/refresh")
def ai_rss_refresh(request: RssRefreshReq, http_request: Request):
    """Fetch exactly one whitelisted built-in or id-verified custom RSS URL.

    Public-demo guests may refresh the fixed built-in allowlist, as they can
    already do with refresh-all. Custom network URLs remain owner-only.
    """
    try:
        source_id = rss_catalog.refresh_identity(request.sourceId, request.url)
    except KeyError as exc:
        raise HTTPException(404, "RSS 信源不存在") from exc
    except (RssSecurityError, ValueError) as exc:
        raise HTTPException(400, str(exc)) from exc

    if request.url is not None and os.environ.get("FT_PUBLIC_DEMO", "false").lower() in {"1", "true", "yes"}:
        require_owner(http_request)

    now = _rss_refresh_clock()
    with _rss_refresh_attempts_lock:
        last_attempt = _rss_refresh_attempts.get(source_id)
        refresh_flight = _rss_refresh_inflight.get(source_id)
        if refresh_flight is not None:
            remaining = RSS_REFRESH_COOLDOWN_SECONDS - (now - last_attempt) if last_attempt is not None else 0
            retry_after = max(1, math.ceil(remaining))
            should_refresh = False
        elif last_attempt is not None:
            remaining = RSS_REFRESH_COOLDOWN_SECONDS - (now - last_attempt)
            if remaining > 0:
                retry_after = max(1, math.ceil(remaining))
                return {
                    "source": _rss_refresh_results[source_id]["source"],
                    "outcome": "current",
                    "addedCount": 0,
                    "retryAfter": retry_after,
                }

        if refresh_flight is None:
            _rss_refresh_attempts[source_id] = now
            refresh_flight = _RssRefreshFlight()
            _rss_refresh_inflight[source_id] = refresh_flight
            should_refresh = True

    if not should_refresh:
        refresh_flight.event.wait()
        if refresh_flight.error is not None:
            status_code, detail, headers = refresh_flight.error
            raise HTTPException(status_code=status_code, detail=detail, headers=headers)
        assert refresh_flight.result is not None
        if refresh_flight.result["outcome"] == "cached":
            return refresh_flight.result
        return {
            "source": refresh_flight.result["source"],
            "outcome": "current",
            "addedCount": 0,
            "retryAfter": retry_after,
        }

    result = None
    failure = None
    try:
        result = _normalize_rss_refresh_result(rss_catalog.refresh_source(request.sourceId, request.url))
    except HTTPException as exc:
        failure = (exc.status_code, exc.detail, exc.headers)
        raise
    except KeyError as exc:
        failure = (404, "RSS 信源不存在", None)
        raise HTTPException(404, "RSS 信源不存在") from exc
    except (RssSecurityError, ValueError) as exc:
        failure = (400, str(exc), None)
        raise HTTPException(400, str(exc)) from exc
    finally:
        with _rss_refresh_attempts_lock:
            if result is not None:
                _rss_refresh_results[source_id] = result
                refresh_flight.result = result
            else:
                _rss_refresh_attempts.pop(source_id, None)
                refresh_flight.error = failure
            _rss_refresh_inflight.pop(source_id)
            refresh_flight.event.set()
    assert result is not None
    return result


@app.get("/api/ai/news/hot-topics")
def ai_hot_topics():
    try:
        return aihot_client.hot_topics()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"AI HOT 热点榜暂时不可用：{exc}") from exc


@app.get("/api/ai/news/stories/{public_id}")
def ai_story(public_id: str):
    try:
        return aihot_client.story(public_id)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"AI HOT 事件详情暂时不可用：{exc}") from exc


@app.get("/api/ai/news/snapshot")
def ai_selected_snapshot():
    try:
        return aihot_client.selected_snapshot()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"AI HOT 快照暂时不可用：{exc}") from exc


@app.get("/api/ai/news/changes")
def ai_selected_changes():
    try:
        return aihot_client.selected_changes()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"AI HOT 增量暂时不可用：{exc}") from exc


@app.get("/api/ai/dailies/latest")
def ai_daily_latest():
    try:
        return aihot_client.daily()
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"AI HOT 日报暂时不可用：{exc}") from exc


@app.get("/api/ai/dailies/{date}")
def ai_daily(date: str):
    try:
        return aihot_client.daily(date)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"AI HOT 日报暂时不可用：{exc}") from exc


@app.get("/api/ai/reports/index")
def ai_reports_index(kind: str = Query("daily"), refresh: bool = Query(False), force: bool = Query(False)):
    if kind not in {"daily", "weekly", "monthly"}:
        raise HTTPException(400, "kind 必须是 daily、weekly 或 monthly")
    if kind == "daily":
        items = report_archive.list_periods(kind)
    else:
        items = aihot_reports.list_periods(kind, force=refresh or force)
    return {"kind": kind, "items": items}


@app.get("/api/ai/reports/items/{item_id}")
def ai_reports_item_detail(item_id: str, lang: Literal["zh", "original"] = Query("zh")):
    try:
        return aihot_edition_client.item_detail(item_id, lang=lang)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    except requests.HTTPError as exc:
        if exc.response is not None and exc.response.status_code == 404:
            raise HTTPException(404, "该资讯详情不存在") from exc
        raise HTTPException(502, "资讯详情暂不可用") from exc
    except Exception as exc:
        raise HTTPException(502, "资讯详情暂不可用") from exc


@app.get("/api/ai/reports/editions/{kind}")
def ai_reports_editions(kind: Literal["daily", "weekly", "monthly"]):
    try:
        return aihot_edition_client.report_editions(kind)
    except Exception as exc:
        raise HTTPException(502, "报告归档暂不可用") from exc


@app.get("/api/ai/reports/editions/{kind}/{period}")
def ai_reports_edition(kind: Literal["daily", "weekly", "monthly"], period: str):
    try:
        return aihot_edition_client.report_edition(kind, period)
    except requests.HTTPError as exc:
        if exc.response is not None and exc.response.status_code == 404:
            raise HTTPException(404, "该期报告暂无内容") from exc
        raise HTTPException(502, "报告暂不可用") from exc
    except Exception as exc:
        raise HTTPException(502, "报告暂不可用") from exc


@app.get("/api/ai/reports/editions/{kind}/{period}/headline-image")
def ai_reports_headline_image(kind: Literal["daily", "weekly", "monthly"], period: str):
    try:
        return aihot_edition_client.edition_headline_image(kind, period)
    except ValueError as exc:
        raise HTTPException(400, "报告期格式不正确") from exc


@app.get("/api/ai/reports/daily/latest")
def ai_report_daily_latest():
    periods = report_archive.list_periods("daily")
    if not periods:
        raise HTTPException(404, "暂无日报快照")
    return {"kind": "daily", "period": periods[0]["period"], "report": report_archive.load_daily(periods[0]["period"]), "stale": False}


@app.get("/api/ai/reports/daily/{date}")
def ai_report_daily(date: str):
    report = report_archive.load_daily(date)
    if not report:
        raise HTTPException(404, "该日期暂无日报快照")
    return {"kind": "daily", "period": date, "report": report, "stale": False}


@app.get("/api/ai/reports/{kind}/latest")
def ai_report_period_latest(kind: str, refresh: bool = Query(False), force: bool = Query(False)):
    if kind not in {"weekly", "monthly"}:
        raise HTTPException(400, "kind 必须是 weekly 或 monthly")
    try:
        return aihot_reports.fetch_period(kind, force=refresh or force)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"AI HOT {kind} 暂时不可用：{exc}") from exc


@app.get("/api/ai/reports/{kind}/{period}")
def ai_report_period(kind: str, period: str, refresh: bool = Query(False), force: bool = Query(False)):
    if kind not in {"weekly", "monthly"}:
        raise HTTPException(400, "kind 必须是 weekly 或 monthly")
    try:
        return aihot_reports.fetch_period(kind, period, force=refresh or force)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"AI HOT {kind} 暂时不可用：{exc}") from exc


@app.post("/api/chat")
def chat(req: ChatReq, request: Request = None):  # type: ignore[assignment]
    """系统 AI 对话，**流式** NDJSON（每行一个事件 {type: tool|delta|done|error}）。

    - API 接入：OpenAI 兼容 function-calling，边流答案边推工具调用事件。
    - 订阅接入（provider=cli-*）：调本机已登录的 CLI，stdout 边出边流（数据靠 context）。
    配置错误（缺 key / 未装 CLI）走 HTTP 400；运行时错误走流内 error 事件。用户配置随请求传入，后端不持久化。
    """
    if not req.messages:
        raise HTTPException(400, "messages 不能为空")
    cfg = glm_config.load_glm_config()
    if not cfg["apiKey"]:
        raise HTTPException(400, "GLM 尚未配置：请在 backend/.env 设置 GLM_API_KEY")
    allowed_tool_names: set[str] | None = None
    on_llm_call = None
    public_demo = os.environ.get("FT_PUBLIC_DEMO", "false").lower() in {"1", "true", "yes"}
    if public_demo and request is not None and getattr(request.app.state, "auth", None) is not None:
        enforce_write_csrf(request)
        principal = require_principal(request)
        client_ip = request.client.host if request.client else "unknown"
        limiter = Limits(request.app.state.auth.store)
        try:
            limiter.reserve_question(principal)
            limiter.reserve(principal, client_ip)
        except LimitExceeded as exc:
            raise HTTPException(429, str(exc)) from exc
        allowed_tool_names = allowed_tools(principal)
        first_round = True

        def _charge_legacy():
            nonlocal first_round
            if first_round:
                first_round = False
                return
            limiter.reserve(principal, client_ip)

        on_llm_call = _charge_legacy

    def gen():
        try:
            if allowed_tool_names is not None:
                if req.analysis_scope != "general":
                    events = chat_layer.run_chat_stream(cfg, req.messages, req.context, req.analysis_scope, allowed_tool_names=allowed_tool_names, on_llm_call=on_llm_call)
                else:
                    events = chat_layer.run_chat_stream(cfg, req.messages, req.context, allowed_tool_names=allowed_tool_names, on_llm_call=on_llm_call)
            elif req.analysis_scope != "general":
                events = chat_layer.run_chat_stream(cfg, req.messages, req.context, req.analysis_scope)
            else:
                events = chat_layer.run_chat_stream(cfg, req.messages, req.context)
            for ev in events:
                yield json.dumps(ev, ensure_ascii=False) + "\n"
        except Exception as e:  # noqa: BLE001 — 运行时错误以流内事件上报，不中断连接
            yield json.dumps({"type": "error", "message": f"对话失败：{e}"}, ensure_ascii=False) + "\n"

    return StreamingResponse(gen(), media_type="application/x-ndjson")


def _check_llm(llm: LLMConfig) -> dict:
    """校验模型配置并返回 cfg（chat / debate / reflect 三个流式端点共用）。

    配置问题走 HTTP 400（前端能弹提示引导去「接入 AI」页），运行时错误留给流内 error 事件。
    """
    if not llm.model:
        raise HTTPException(400, "缺少模型配置，请先在「接入 AI」里选择")
    if llm.provider.startswith("cli-"):
        kind = llm.provider[4:]
        if not cli_runtime.detect_cli(kind):
            raise HTTPException(400, f"未检测到「{kind}」对应的本机命令。请先安装并登录该 CLI，或改用「API 接入」。")
    elif not llm.apiKey or not llm.baseURL:
        raise HTTPException(400, "缺少 Base URL 或 API Key，请先在「接入 AI」里填写")
    return llm.model_dump()


def _ndjson(events):
    """把事件生成器包成 NDJSON 流；运行时异常转成流内 error 事件，不中断连接。"""
    def gen():
        try:
            for ev in events():
                yield json.dumps(ev, ensure_ascii=False) + "\n"
        except Exception as e:  # noqa: BLE001
            yield json.dumps({"type": "error", "message": str(e)}, ensure_ascii=False) + "\n"

    return StreamingResponse(gen(), media_type="application/x-ndjson")


class DebateReq(BaseModel):
    code: str
    rounds: int = 1


@app.post("/api/debate")
def debate(req: DebateReq, request: Request = None):  # type: ignore[assignment]
    """多空辩论：后端先拉客观事实底稿，再让多方 / 空方 / 中立主持依次发言，**流式** NDJSON。

    刻意不产出买卖结论——终点是「分歧点 + 验证清单」，判断留给用户自己。
    """
    code = _validate(req.code)
    cfg = glm_config.load_glm_config()
    if not cfg.get("apiKey"):
        raise HTTPException(400, "尚未配置后台 GLM，请先在后端配置 GLM_API_KEY")
    public_demo = os.environ.get("FT_PUBLIC_DEMO", "false").lower() in {"1", "true", "yes"}
    if public_demo and request is not None and getattr(request.app.state, "auth", None) is not None:
        enforce_write_csrf(request)
        principal = require_principal(request)
        client_ip = request.client.host if request.client else "unknown"
        limiter = Limits(request.app.state.auth.store)
        try:
            limiter.reserve_question(principal)
            limiter.reserve(principal, client_ip)
        except LimitExceeded as exc:
            raise HTTPException(429, str(exc)) from exc
    rounds = 2 if req.rounds >= 2 else 1
    control = debate_layer.DebateControl()
    events = debate_layer.run_debate_stream(cfg, code, rounds, control=control)

    async def stream():
        import asyncio
        end = object()
        try:
            while True:
                event = await asyncio.to_thread(next, events, end)
                if event is end:
                    break
                yield json.dumps(event, ensure_ascii=False) + "\n"
        except Exception:
            yield json.dumps({"type": "error", "message": "辩论服务暂不可用，请稍后重试"}, ensure_ascii=False) + "\n"
        finally:
            control.cancel(background=True)

    return StreamingResponse(stream(), media_type="application/x-ndjson")


class ReflectReq(BaseModel):
    source: str
    title: str = ""
    llm: LLMConfig


@app.post("/api/reflect")
def reflect(req: ReflectReq):
    """反思：对一段已写好的分析做推理审计（哪些有数据支撑、最脆弱一环、验证清单），流式 NDJSON。"""
    if not (req.source or "").strip():
        raise HTTPException(400, "source 不能为空")
    cfg = _check_llm(req.llm)
    return _ndjson(lambda: reflect_layer.run_reflection_stream(cfg, req.source, req.title))


class HoldingIn(BaseModel):
    code: str
    shares: float
    cost: float


@app.get("/api/portfolio")
def portfolio_get():
    """持仓 + 实时盈亏（浮动盈亏红涨绿跌）。"""
    try:
        return {"data": pf.get_portfolio()}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"持仓读取异常：{e}") from e


@app.post("/api/portfolio/holding")
def portfolio_add(h: HoldingIn):
    """加一笔持仓（同代码按加权平均成本合并）。存本地，不上传。"""
    code = (h.code or "").strip()
    if not code.isdigit() or len(code) != 6:
        raise HTTPException(400, "代码必须是 6 位数字")
    if h.shares <= 0:
        raise HTTPException(400, "数量必须大于 0")
    # 成本价不限正负：融券 / 返息 / 摊薄后为负成本等情形按结果计算，用户想怎么输就怎么输。
    return {"data": pf.add_holding(code, h.shares, h.cost)}


@app.delete("/api/portfolio/holding")
def portfolio_remove(code: str = Query(...)):
    return {"data": pf.remove_holding(code.strip())}


# ---- 我的研报（用户上传自己的研报，存本地、不上传、不进开源仓库）----

class ReportIn(BaseModel):
    name: str
    content_b64: str


@app.get("/api/myreports")
def myreports_list():
    return {"data": mr.list_reports()}


@app.post("/api/myreports")
def myreports_upload(r: ReportIn):
    """上传一份研报（base64）→ 存本地 + 按文件名自动打行业标签。"""
    try:
        return {"data": mr.save_report(r.name, r.content_b64)}
    except mr.ReportError as e:
        raise HTTPException(400, str(e)) from e


@app.get("/api/myreports/file/{rid}")
def myreports_file(rid: str):
    """下载/预览某份研报原文件。"""
    hit = mr.report_path(rid)
    if not hit:
        raise HTTPException(404, "研报不存在")
    path, name = hit
    return FileResponse(str(path), filename=name)


@app.delete("/api/myreports/{rid}")
def myreports_delete(rid: str):
    return {"data": {"ok": mr.delete_report(rid)}}


class CloseIn(BaseModel):
    code: str
    date: str
    price: float
    shares: float
    cost: float


@app.post("/api/portfolio/close")
def portfolio_close(c: CloseIn):
    """记一笔已清仓（已实现盈亏）。存本地。"""
    code = (c.code or "").strip()
    if not code.isdigit() or len(code) != 6:
        raise HTTPException(400, "代码必须是 6 位数字")
    if c.price <= 0 or c.shares <= 0:
        raise HTTPException(400, "清仓价与股数必须大于 0")
    # 买入成本不限正负（同持仓录入）：按 (清仓价 - 成本) × 股数 的结果计算已实现盈亏。
    date = (c.date or "").strip()
    if not date:
        raise HTTPException(400, "请填清仓日期")
    from datetime import datetime
    try:
        datetime.strptime(date, "%Y-%m-%d")
    except ValueError:
        raise HTTPException(400, "清仓日期格式应为 YYYY-MM-DD") from None
    return {"data": pf.close_position(code, date, c.price, c.shares, c.cost)}


@app.delete("/api/portfolio/close")
def portfolio_close_remove(index: int = Query(...)):
    return {"data": pf.remove_closed(index)}


@app.post("/api/portfolio/refresh")
def portfolio_refresh():
    """手动刷新：立即重拉行情算盈亏。"""
    try:
        return {"data": pf.get_portfolio()}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"刷新失败：{e}") from e


@app.get("/api/radar")
def radar():
    """资讯雷达：12 赛道公开 RSS 资讯（读缓存，无缓存返回赛道骨架）。"""
    try:
        return {"data": newsradar.get_radar(force=False)}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"资讯雷达异常：{e}") from e


@app.post("/api/radar/refresh")
def radar_refresh():
    """强制重抓全部 RSS 源（耗时约 20-40s），更新缓存。"""
    try:
        return {"data": newsradar.fetch_radar()}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"资讯雷达刷新失败：{e}") from e


@app.get("/api/finance/news/overview")
def financial_news_overview(compact: bool = Query(False)):
    """紧要快讯、热门事件与来源状态；只读取后台缓存。"""
    overview = financial_news_service.overview()
    if compact:
        # The board does not render the rolling event library. Keep the
        # complete response available to existing API callers, but avoid
        # transferring thousands of reports on every page poll.
        overview = {key: value for key, value in overview.items() if key != "feed"}
    return {"data": overview}


@app.post("/api/finance/news/refresh")
def financial_news_refresh():
    """Refresh public financial feeds; AI review remains event-driven and rate-limited."""
    try:
        return {"data": financial_news_service.request_refresh()}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"金融资讯刷新失败：{exc}") from exc


@app.get("/api/finance/news/feed")
def financial_news_feed(category: str = Query("all"), source: str = Query(""), limit: int = Query(60, ge=1, le=200)):
    return {"data": financial_news_service.feed(category=category, source=source, limit=limit)}


@app.get("/api/finance/news/events/{event_id}")
def financial_news_event(event_id: str):
    event = financial_news_service.event(event_id)
    if not event:
        raise HTTPException(404, "金融资讯事件不存在或缓存已更新")
    return {"data": event}


@app.get("/api/finance/news/status")
def financial_news_status():
    return {"data": financial_news_service.status()}


@app.get("/api/finance/news/calendar")
def financial_news_calendar():
    """Official future events: cache-only read, filtered to the next fourteen days."""
    return {"data": financial_news_service.calendar.overview()}


@app.post("/api/finance/news/calendar/refresh")
def financial_news_calendar_refresh():
    """Immediately refresh public official calendars with a shared cooldown."""
    global _calendar_refresh_last_attempt
    with _calendar_refresh_lock:
        now = _calendar_refresh_clock()
        if _calendar_refresh_last_attempt is not None:
            remaining = _CALENDAR_REFRESH_COOLDOWN_SECONDS - (now - _calendar_refresh_last_attempt)
            if remaining > 0:
                return {"data": {"calendar": financial_news_service.calendar.overview(), "outcome": "cooldown", "retryAfter": max(1, int(remaining + 0.999))}}
        data = financial_news_service.calendar.refresh(blocking=True)
        _calendar_refresh_last_attempt = _calendar_refresh_clock()
        return {"data": {"calendar": data, "outcome": "partial" if data.get("partial") else "updated", "retryAfter": 0}}


@app.post("/api/finance/news/following")
def financial_news_following(request: FinancialNewsFollowingReq):
    return {"data": financial_news_service.following(request.codes, page=request.page, page_size=request.pageSize)}


@app.get("/api/finance/daily/editions")
def financial_daily_editions(limit: int = Query(60, ge=1, le=120)):
    return {"data": financial_daily_service.list_editions(limit=limit)}


@app.get("/api/finance/daily/latest")
def financial_daily_latest(edition: str | None = Query(None)):
    edition_type = edition if edition in {"morning", "evening"} else None
    return {"data": financial_daily_service.latest_edition(edition_type=edition_type)}


@app.get("/api/finance/daily/{edition_key}")
def financial_daily_edition(edition_key: str):
    item = financial_daily_service.get_edition(edition_key)
    if not item:
        raise HTTPException(404, "该期金融日报暂未生成")
    return {"data": item}


@app.post("/api/finance/daily/refresh")
def financial_daily_refresh(edition: str | None = Query(None)):
    edition_type = edition if edition in {"morning", "evening"} else None
    try:
        return {"data": financial_daily_service.request_refresh(edition_type=edition_type)}
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"金融日报刷新失败：{exc}") from exc


@app.get("/api/finance/news/reports/{report_key}")
def financial_news_report_detail(report_key: str):
    detail = financial_daily_service.get_report_detail(report_key)
    if not detail:
        raise HTTPException(404, "该金融资讯报道不存在或已过期")
    return {"data": detail}


@app.get("/api/finance/news/tracked-events/{story_id}")
def financial_news_tracked_event(story_id: str):
    event = financial_daily_service.get_tracked_event(story_id)
    if not event:
        raise HTTPException(404, "该金融事件脉络不存在或已超出追踪周期")
    return {"data": event}


@app.get("/api/signals/gpu-rent")
def signals_gpu_rent():
    """GPU 租金信号（算力温度计）：读缓存，无缓存返回结构骨架。"""
    try:
        return {"data": signals.get_gpu_rent(force=False)}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"GPU 租金信号异常：{e}") from e


@app.post("/api/signals/gpu-rent/refresh")
def signals_gpu_rent_refresh():
    """强制重抓 Vast 现货 + Kalshi 远期（约 10-20s：远期逐档串行限流），更新缓存。"""
    try:
        return {"data": signals.fetch_gpu_rent()}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"GPU 租金信号刷新失败：{e}") from e


@app.get("/api/market/overview")
def market_overview():
    """市场情绪 + 板块资金流（板块/大盘级，全站共享缓存 5 分钟）。"""
    try:
        return {"data": market.get_overview()}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"市场总览异常：{e}") from e


@app.get("/api/market/review")
def market_review_endpoint(refresh: bool = False):
    """统一每日市场复盘快照；组件缺失通过 partial/stale 字段表达。"""
    try:
        return market_review_service.get_review(refresh=True) if refresh else market_review_service.get_review()
    except Exception as e:  # noqa: BLE001 - the service normally degrades per component
        raise HTTPException(502, f"市场复盘快照异常：{e}") from e


@app.get("/api/market/emotion")
def market_emotion():
    """短线情绪：连板梯队 / 最高连板 / 炸板率 / 封板率 / 晋级率 / 涨跌停家数。

    含连板梯队个股清单（code/name/连板数等）——2026-07-05 起如实展示客观公开榜单（东财同款），
    只呈现事实，不附推荐/评分/预测/买卖时机。全站共享缓存 5 分钟。
    """
    try:
        return {"data": market.get_short_term_emotion()}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"短线情绪异常：{e}") from e


@app.get("/api/market/turnover-top")
def market_turnover_top():
    """全市场成交额榜 Top20（客观公开榜单数据，非推荐/非预测/不评分）。全站共享缓存 5 分钟。"""
    try:
        return {"data": market.get_turnover_top()}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"成交额榜异常：{e}") from e


@app.get("/api/global/indices")
def global_indices():
    """全球指数快照（道指 / 标普500 / 纳斯达克 / 恒生 / 恒生科技）—— A 股看隔夜外围脸色。缓存 5 分钟。"""
    try:
        return {"data": market.get_global_indices_snapshot()}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"全球指数异常：{e}") from e


@app.get("/api/global/stock")
def global_stock(symbol: str = Query(..., min_length=1, max_length=16)):
    """美股 / 港股个股聚合：行情 + 关键财务指标（东财域内源）。symbol 如 AAPL / BABA / 00700。"""
    try:
        data = gstock.us_hk_stock(symbol.strip())
        if not data:
            raise HTTPException(404, f"未找到美股/港股代码「{symbol}」")
        return {"data": data}
    except HTTPException:
        raise
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"美港股查询异常：{e}") from e


@app.get("/api/global/hk/cashflow")
def global_hk_cashflow(symbol: str = Query(..., min_length=1, max_length=16)):
    """港股现金流量表（东财域内源 RPT_HKSK_FN_CASHFLOW）：经营/投资/筹资/净增加，多期。symbol 如 00700。"""
    try:
        data = gstock.hk_cashflow(symbol.strip())
        if not data:
            raise HTTPException(404, f"未找到港股「{symbol}」的现金流数据（仅港股支持）")
        return {"data": data}
    except HTTPException:
        raise
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"港股现金流查询异常：{e}") from e


@app.get("/api/indices")
def indices():
    """A股大盘指数实时行情（上证/深证成指/创业板指/沪深300）。仅标准库。"""
    try:
        return {"data": astock.index_quote()}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"指数行情异常：{e}") from e


@app.get("/api/quote")
def quote(codes: str = Query(..., description="逗号分隔的 6 位代码")):
    """实时行情：现价/涨跌/PE/PB/市值/换手/涨跌停。仅标准库，永远可用。"""
    lst = [c.strip() for c in codes.split(",") if c.strip()]
    if not lst or any(not c.isdigit() or len(c) != 6 for c in lst):
        raise HTTPException(400, "codes 必须是逗号分隔的 6 位数字")
    try:
        return {"data": astock.tencent_quote(lst)}
    except Exception as e:  # noqa: BLE001 — 边界统一兜底
        raise HTTPException(502, f"行情源异常：{e}") from e


@app.get("/api/stock/search")
def stock_search(q: str = Query("", max_length=40), limit: int = Query(20, ge=1, le=50)):
    """A 股代码/名称搜索，返回可进入详情页的候选标的。"""
    query = q.strip()
    if not query:
        raise HTTPException(400, "搜索内容不能为空")
    try:
        rows = astock.search_a_stocks(query, limit=limit)
        seen: set[str] = set()
        unique = [row for row in rows if row.get("code") and not (row["code"] in seen or seen.add(row["code"]))]
        return {"data": unique[:limit]}
    except astock.StockUniverseWarming as e:
        raise HTTPException(503, str(e), headers={"Retry-After": "1"}) from e
    except astock.DependencyMissing as e:
        raise HTTPException(501, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"股票搜索暂时不可用：{e}") from e


import time as _time
_PCT_CACHE: dict = {}


@app.get("/api/valuation/percentile")
def valuation_percentile(code: str = Query(...)):
    """PE-TTM / PB 历史分位（近5年）。全站缓存 30 分钟/代码（历史序列日频、变化慢）。"""
    code = _validate(code)
    hit = _PCT_CACHE.get(code)
    if hit and _time.time() - hit[0] < 1800:
        return {"data": hit[1]}
    try:
        data = astock.valuation_percentile(code)
        _PCT_CACHE[code] = (_time.time(), data)
        return {"data": data}
    except astock.DependencyMissing as e:
        raise HTTPException(501, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"估值分位异常：{e}") from e


_ANN_CACHE: dict = {}


@app.get("/api/announcements")
def announcements(code: str = Query(...)):
    """个股近期公告（东财，仅 requests）。缓存 15 分钟/代码。"""
    code = _validate(code)
    hit = _ANN_CACHE.get(code)
    if hit and _time.time() - hit[0] < 900:
        return {"data": hit[1]}
    try:
        data = astock.announcements(code)
        _ANN_CACHE[code] = (_time.time(), data)
        return {"data": data}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"公告源异常：{e}") from e


_FIN_CACHE: dict = {}


@app.get("/api/financials")
def financials(code: str = Query(...)):
    """财务关键指标（同花顺财务摘要，最新报告期）。缓存 30 分钟/代码。"""
    code = _validate(code)
    hit = _FIN_CACHE.get(code)
    if hit and _time.time() - hit[0] < 1800:
        return {"data": hit[1]}
    try:
        data = astock.financials(code)
        _FIN_CACHE[code] = (_time.time(), data)
        return {"data": data}
    except astock.DependencyMissing as e:
        raise HTTPException(501, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"财务摘要异常：{e}") from e


@app.get("/api/valuation")
def valuation(code: str = Query(...)):
    """完整估值：行情 + 一致预期 + 前向PE/PEG/消化年数。"""
    code = _validate(code)
    try:
        return {"data": astock.full_valuation(code)}
    except ValueError as e:
        raise HTTPException(404, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"估值计算异常：{e}") from e


@app.get("/api/reports")
def reports(code: str = Query(...), pages: int = Query(2, ge=1, le=5)):
    """个股研报列表（东财，含 PDF 链接）。仅需 requests。"""
    code = _validate(code)
    try:
        rows = astock.eastmoney_reports(code, max_pages=pages)
        for r in rows:
            r["pdfUrl"] = astock.pdf_url(r.get("infoCode", "")) if r.get("infoCode") else None
        return {"data": rows}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"研报源异常：{e}") from e


@app.get("/api/news")
def news(code: str = Query(...), limit: int = Query(20, ge=1, le=50)):
    """个股新闻（东财，需 akshare）。"""
    code = _validate(code)
    try:
        return {"data": astock.stock_news(code, limit=limit)}
    except astock.DependencyMissing as e:
        raise HTTPException(501, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"新闻源异常：{e}") from e


@app.get("/api/info")
def info(code: str = Query(...)):
    """标准化公司资料：巨潮主源、东财备用、真实行情部分降级。"""
    code = _validate(code)
    try:
        return {"data": company_profile.get_company_profile(code)}
    except astock.DependencyMissing as e:
        raise HTTPException(501, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"基本面源异常：{e}") from e


@app.get("/api/disclosure")
def disclosure(code: str = Query(...)):
    """巨潮公告列表（需 akshare）。"""
    code = _validate(code)
    try:
        return {"data": astock.disclosure(code)}
    except astock.DependencyMissing as e:
        raise HTTPException(501, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"公告源异常：{e}") from e


@app.get("/api/kline")
def kline(code: str = Query(...), category: int = Query(4), offset: int = Query(60, ge=1, le=800)):
    """旧 K 线契约（mootdx）：category 4=日 5=周 6=月 11=60分钟。"""
    code = _validate(code)
    try:
        return {"data": astock.kline(code, category=category, offset=offset)}
    except astock.DependencyMissing as e:
        raise HTTPException(501, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"K线源异常：{e}") from e


@app.get("/api/market/chart")
def market_chart_endpoint(
    asset: str = Query(...),
    code: str = Query(...),
    period: str = Query(...),
    adjust: str = Query("qfq"),
    scope: str = Query("recent"),
    refresh: bool = Query(False),
):
    """股票 / 指数详情页统一 OHLCV 图表接口。"""
    try:
        if scope == "recent":
            return market_chart.get_chart(asset, code, period, adjust, force=refresh)
        return market_chart.get_chart(asset, code, period, adjust, scope=scope, force=refresh)
    except market_chart.ChartUnavailable as e:
        raise HTTPException(503, f"行情暂不可用，请稍后重试：{e}") from e
    except ValueError as e:
        raise HTTPException(400, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"行情源异常：{e}") from e


@app.get("/api/finance")
def finance(code: str = Query(...)):
    """季报财务快照（需 mootdx）。"""
    code = _validate(code)
    try:
        return {"data": astock.finance(code)}
    except astock.DependencyMissing as e:
        raise HTTPException(501, str(e)) from e
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"财务源异常：{e}") from e


# ---------------------------------------------------------------------------
# 资金面 / 筹码 / 信号（东财数据中心，v3.3 并入）—— 均为「用户查的那只股」的公开数据。
# 东财有 1s 限流，这些多为日/季级静态数据，统一走 30 分钟缓存，进一步降低被封风险。
# ---------------------------------------------------------------------------

_DC_CACHE: dict = {}  # key=(endpoint, code) -> (ts, data)


def _cached(endpoint: str, code: str, ttl: int, fetch):
    key = (endpoint, code)
    hit = _DC_CACHE.get(key)
    if hit and _time.time() - hit[0] < ttl:
        return hit[1]
    data = fetch()
    _DC_CACHE[key] = (_time.time(), data)
    return data


@app.get("/api/margin")
def margin(code: str = Query(...)):
    """融资融券明细（东财，日级）。缓存 30 分钟。"""
    code = _validate(code)
    try:
        return {"data": _cached("margin", code, 1800, lambda: astock.margin_trading(code))}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"融资融券异常：{e}") from e


@app.get("/api/block-trade")
def block_trade(code: str = Query(...)):
    """大宗交易（东财）。缓存 30 分钟。"""
    code = _validate(code)
    try:
        return {"data": _cached("block", code, 1800, lambda: astock.block_trade(code))}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"大宗交易异常：{e}") from e


@app.get("/api/holders")
def holders(code: str = Query(...)):
    """股东户数变化（东财，季度级）。缓存 30 分钟。"""
    code = _validate(code)
    try:
        return {"data": _cached("holders", code, 1800, lambda: astock.holder_num_change(code))}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"股东户数异常：{e}") from e


@app.get("/api/dividend")
def dividend(code: str = Query(...)):
    """分红送转历史（东财）。缓存 30 分钟。"""
    code = _validate(code)
    try:
        return {"data": _cached("dividend", code, 1800, lambda: astock.dividend_history(code))}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"分红送转异常：{e}") from e


@app.get("/api/fund-flow")
def fund_flow(code: str = Query(...)):
    """个股资金流（东财 push2his，120 日主力净流入）。缓存 15 分钟。
    注：push2his 对部分大陆住宅 IP 有间歇风控，可能返回空（非代码问题）。"""
    code = _validate(code)
    try:
        return {"data": _cached("fundflow", code, 900, lambda: astock.stock_fund_flow_120d(code))}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"资金流异常：{e}") from e


@app.get("/api/dragon-tiger")
def dragon_tiger(code: str = Query(...)):
    """龙虎榜：该股近期上榜记录 + 买卖席位 + 机构净买（东财）。缓存 30 分钟。"""
    code = _validate(code)
    try:
        return {"data": _cached("dt", code, 1800, lambda: astock.dragon_tiger_board(code))}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"龙虎榜异常：{e}") from e


@app.get("/api/lockup")
def lockup(code: str = Query(...)):
    """限售解禁日历：历史解禁 + 未来 90 天待解禁（东财）。缓存 30 分钟。"""
    code = _validate(code)
    try:
        return {"data": _cached("lockup", code, 1800, lambda: astock.lockup_expiry(code))}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"解禁日历异常：{e}") from e


@app.get("/api/blocks")
def blocks(code: str = Query(...)):
    """个股所属板块/概念归属（东财 slist）。缓存 30 分钟。"""
    code = _validate(code)
    try:
        return {"data": _cached("blocks", code, 1800, lambda: astock.concept_blocks(code))}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"板块归属异常：{e}") from e


@app.get("/api/hot-concepts")
def hot_concepts(code: str = Query(...)):
    """个股当下被市场归到哪些概念在炒（东财热门概念命中）。缓存 15 分钟。"""
    code = _validate(code)
    try:
        return {"data": _cached("hotcon", code, 900, lambda: astock.hot_concepts(code))}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"热门概念异常：{e}") from e


@app.get("/api/investor-qa")
def investor_qa(code: str = Query(...)):
    """互动易问答（巨潮）：投资者提问 + 公司回复。缓存 15 分钟。"""
    code = _validate(code)
    try:
        return {"data": _cached("irm", code, 900, lambda: astock.investor_qa(code))}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"互动易异常：{e}") from e


@app.get("/api/industry")
def industry(top: int = Query(20, ge=5, le=50)):
    """全行业涨跌幅排名（东财行业板块，板块级、零个股名单）。缓存 5 分钟。"""
    key = ("industry", str(top))
    hit = _DC_CACHE.get(key)
    if hit and _time.time() - hit[0] < 300:
        return {"data": hit[1]}
    try:
        data = astock.industry_comparison(top_n=top)
        _DC_CACHE[key] = (_time.time(), data)
        return {"data": data}
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"行业排名异常：{e}") from e


# Same-origin production serving. The database/cache directories are outside
# this tree; unknown /api paths remain JSON 404s instead of SPA HTML.
_FRONTEND_DIST = Path(__file__).resolve().parent.parent / "frontend" / "dist"
if _FRONTEND_DIST.is_dir():
    app.mount("/assets", StaticFiles(directory=_FRONTEND_DIST / "assets"), name="assets")

    @app.get("/{frontend_path:path}")
    def frontend_fallback(frontend_path: str):
        if frontend_path == "api" or frontend_path.startswith(("api/", "data/", "backend/", ".")):
            return JSONResponse({"detail": "接口不存在"}, status_code=404)
        candidate = (_FRONTEND_DIST / frontend_path).resolve()
        if _FRONTEND_DIST not in candidate.parents and candidate != _FRONTEND_DIST:
            return JSONResponse({"detail": "Not found"}, status_code=404)
        if candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(_FRONTEND_DIST / "index.html")
