import hashlib
import json
import sqlite3
from copy import deepcopy
from datetime import date
from types import SimpleNamespace
from unittest.mock import MagicMock

import pytest
import requests
from fastapi.testclient import TestClient
from starlette.requests import Request

import app as api
import chat
import debate
import i18n_translate as i18n
import market_review
import reflection
from ai_jobs import RunManager
from ai_limits import Limits
from auth import AuthService, hash_password
from market_review_brief import MarketReviewBriefService, build_brief_context
from session_store import SessionStore


def request(query=b"", header=None):
    headers = [(b"x-ft-lang", header.encode())] if header else []
    return Request({"type": "http", "query_string": query, "headers": headers})


@pytest.mark.parametrize(("req", "explicit", "expected"), [
    (None, None, "zh"),
    (request(), None, "zh"),
    (request(header="EN-us"), None, "en"),
    (request(b"lang=en-GB", "zh"), None, "en"),
    (request(b"lang=zh", "en"), None, "zh"),
    (request(b"lang=", "en"), None, "zh"),
    (request(b"lang=zh", "zh"), "en", "en"),
    (request(b"lang=en", "en"), "zh", "zh"),
    (request(b"lang=en", "en"), "fr", "zh"),
])
def test_language_precedence(req, explicit, expected):
    assert i18n.resolve_lang(req, explicit) == expected


def unexpected_call(*args, **kwargs):
    pytest.fail("Unexpected upstream call")


def test_english_and_known_terms_bypass_the_model_and_sqlite(tmp_path):
    cache = tmp_path / "cache.sqlite"
    assert i18n.translate_texts_to_en(
        ["Already English", "AAPL 🍎", "", "上证指数", "恒生科技指数", "早报", "央行", "放量"],
        cache_path=cache, llm_fn=unexpected_call,
    ) == [
        "Already English", "AAPL 🍎", "", "Shanghai Composite", "Hang Seng TECH Index",
        "Morning Edition", "Central Banks", "Higher Turnover",
    ]
    assert not cache.exists()


def test_sqlite_cache_is_persistent_deduplicated_and_domain_scoped(tmp_path):
    cache = tmp_path / "cache.sqlite"
    calls = []

    def translate(batch):
        calls.append(batch)
        return '```json\n["A Chinese headline"]\n```'

    assert i18n.translate_texts_to_en(["中文标题", "English", "中文标题"], domain="news", cache_path=cache, llm_fn=translate) == [
        "A Chinese headline", "English", "A Chinese headline",
    ]
    assert calls == [["中文标题"]]
    with sqlite3.connect(cache) as conn:
        assert conn.execute("PRAGMA journal_mode").fetchone() == ("wal",)
        row = conn.execute("SELECT cache_key, domain, src_text, en_text, updated_at FROM translations").fetchone()
        key = hashlib.sha256("news\0中文标题".encode()).hexdigest()
        assert row[:4] == (key, "news", "中文标题", "A Chinese headline")
        assert row[4] > 0
    assert i18n.translate_texts_to_en(["中文标题"], domain="news", cache_path=cache, llm_fn=unexpected_call) == ["A Chinese headline"]
    assert i18n.translate_texts_to_en(["中文标题"], domain="stock", cache_path=cache, llm_fn=translate) == ["A Chinese headline"]
    assert len(calls) == 2


def test_batch_limits_apply_to_item_count_total_length_and_oversize_items(tmp_path):
    calls = []

    def translate(batch):
        calls.append(batch)
        return ["Translated"] * len(batch)

    source = [f"标题{index}" for index in range(19)] + ["文" * 1750, "章" * 1800, "超" * 6000]
    result = i18n.translate_texts_to_en(source, cache_path=tmp_path / "cache.sqlite", llm_fn=translate)
    assert len(calls[0]) == 16
    assert len(calls) > 3
    assert all(1 <= len(batch) <= 16 and sum(map(len, batch)) <= 2800 for batch in calls)
    assert result == ["Translated"] * (len(source) - 1) + ["Translated Translated Translated"]


@pytest.mark.parametrize("response", [None, "not JSON", ["One"], ["One", 3], ["未翻译", ""], requests.Timeout()])
def test_failed_translation_returns_original_without_caching(tmp_path, response):
    cache = tmp_path / "cache.sqlite"
    source = ["测试一", "测试二"]

    def fail(batch):
        if isinstance(response, Exception):
            raise response
        return response

    assert i18n.translate_texts_to_en(source, cache_path=cache, llm_fn=fail) == source
    with sqlite3.connect(cache) as conn:
        assert conn.execute("SELECT count(*) FROM translations").fetchone() == (0,)
    assert i18n.translate_texts_to_en(source, cache_path=cache, llm_fn=lambda batch: ["One", "Two"]) == ["One", "Two"]


def test_pytest_never_calls_real_glm(tmp_path, monkeypatch):
    monkeypatch.setattr(i18n.glm_config, "load_glm_config", unexpected_call)
    monkeypatch.setattr(i18n.requests, "post", unexpected_call)
    assert i18n.translate_texts_to_en(["需要翻译"], cache_path=tmp_path / "cache.sqlite") == ["需要翻译"]


def test_glm_transport_uses_configured_completion_and_low_temperature(monkeypatch):
    response = MagicMock()
    response.__enter__.return_value = response
    response.json.return_value = {"choices": [{"message": {"content": '["Headline"]'}}]}
    post = MagicMock(return_value=response)
    monkeypatch.setattr(i18n.requests, "post", post)
    monkeypatch.setattr(i18n.glm_config, "load_glm_config", lambda: {
        "apiKey": "mock-key", "baseURL": "https://example.com/api/", "model": "mock-model",
    })
    assert i18n._glm_batch(["标题"], "news", 3.0) == '["Headline"]'
    args, kwargs = post.call_args
    assert args == ("https://example.com/api/chat/completions",)
    assert kwargs["timeout"] == 3.0
    assert kwargs["headers"]["Authorization"] == "Bearer mock-key"
    body = kwargs["json"]
    assert body["model"] == "mock-model" and body["temperature"] == 0.1
    assert json.loads(body["messages"][-1]["content"]) == ["标题"]


def test_markdown_preserves_links_lists_code_and_caches_the_full_text(tmp_path):
    calls = []
    replacements = {"标题": "Headline", "开头": "Intro", "第一条": "First",
                    "链接文字": "Link text", "代码说明": "Code notes", "结尾": "End"}

    def translate(batch):
        calls.append(batch)
        result = []
        for text in batch:
            for source, target in replacements.items():
                text = text.replace(source, target)
            result.append(text)
        return result

    source = (
        "# 标题\n\n开头\n- 第一条 [链接文字](https://example.com/中文)\n"
        "- 代码说明 `中文变量`\n\n```python\nprint('中文')\n```\n\n结尾\n"
    )
    expected = (
        "# Headline\n\nIntro\n- First [Link text](https://example.com/中文)\n"
        "- Code notes `中文变量`\n\n```python\nprint('中文')\n```\n\nEnd\n"
    )
    cache = tmp_path / "cache.sqlite"
    assert i18n.translate_markdown_to_en(source, cache_path=cache, llm_fn=translate) == expected
    assert len(calls) == 1
    with sqlite3.connect(cache) as conn:
        assert conn.execute("SELECT src_text, en_text FROM translations").fetchall() == [(source, expected)]
    assert i18n.translate_markdown_to_en(source, cache_path=cache, llm_fn=unexpected_call) == expected


def test_markdown_retries_when_model_drops_the_structural_tokens(tmp_path):
    cache = tmp_path / "cache.sqlite"
    source = "## 标题\n\n[正文](/example)"
    assert i18n.translate_markdown_to_en(source, cache_path=cache, llm_fn=lambda batch: ["Dropped tokens"] * len(batch)) == source

    def translate(batch):
        return [text.replace("标题", "Headline").replace("正文", "Article") for text in batch]

    assert i18n.translate_markdown_to_en(source, cache_path=cache, llm_fn=translate) == "## Headline\n\n[Article](/example)"


def test_long_markdown_is_split_at_paragraphs_and_reassembled(tmp_path):
    calls = []

    def translate(batch):
        calls.append(batch)
        return [text.replace("甲", "A").replace("乙", "B").replace("丙", "C") for text in batch]

    source = "\n\n".join(character * 1401 for character in "甲乙丙")
    expected = "\n\n".join(character * 1401 for character in "ABC")
    assert i18n.translate_markdown_to_en(source, cache_path=tmp_path / "cache.sqlite", llm_fn=translate) == expected
    assert calls == [[character * 1401] for character in "甲乙丙"]


def test_payload_translation_keeps_keys_identifiers_and_cached_input_unchanged(tmp_path):
    source = {
        "中文键": {"title": "原创文章", "bodyMarkdown": "## 正文"},
        "items": [{"name": "上证指数", "summary": "原创文章", "code": "中文代码", "published_at": "中文日期"}],
        "sourceKey": {"name": "内部名称"},
        "protected": ["内部标记"],
        "status": "不翻译状态码",
    }
    before = deepcopy(source)
    calls = []

    def translate(batch):
        calls.append(batch)
        return [text.replace("原创文章", "Original article").replace("正文", "Article") for text in batch]

    result = i18n.translate_payload(source, skip_keys={"protected"}, markdown_keys={"bodyMarkdown"},
                                    cache_path=tmp_path / "cache.sqlite", llm_fn=translate)
    assert source == before
    assert calls[0] == ["原创文章"]
    assert len(calls) == 2
    assert result == {
        "中文键": {"title": "Original article", "bodyMarkdown": "## Article"},
        "items": [{"name": "Shanghai Composite", "summary": "Original article", "code": "中文代码", "published_at": "中文日期"}],
        "sourceKey": {"name": "内部名称"},
        "protected": ["内部标记"],
        "status": "不翻译状态码",
    }
    result["items"][0]["name"] = "Changed"
    result["sourceKey"]["name"] = "Changed"
    result["protected"].append("Changed")
    assert source == before


def test_english_chat_prompt_keeps_tool_rules_and_research_framework():
    prompt = chat.build_system_prompt(
        user_messages=[{"role": "user", "content": "Give a comprehensive sector analysis."}], lang="en",
    )
    assert not i18n.has_cjk(prompt)
    assert "professional financial English" in prompt
    assert "always use search_web first" in prompt
    assert "query_valuation_percentile" in prompt
    assert "stock picks" in prompt
    assert "Resolved scope: sector" in prompt and "Answer mode: full" in prompt
    assert "Sector research:" in prompt
    assert i18n.has_cjk(chat.build_system_prompt())


def test_english_reflection_uses_the_native_prompt(monkeypatch):
    captured = []

    def run_cli(kind, system, user):
        captured.extend([system, user])
        return "The evidence is incomplete."

    monkeypatch.setattr(reflection.cli_runtime, "run_cli", run_cli)
    events = list(reflection.run_reflection_stream({"provider": "cli-test"}, "原始研究", lang="en"))
    assert "Verification checklist" in captured[0]
    assert not i18n.has_cjk(captured[0])
    assert captured[1].startswith("Analysis to audit\n")
    assert events[-1]["content"] == "The evidence is incomplete."


def test_english_debate_uses_native_prompts_and_labels_for_all_stages(monkeypatch):
    prompts = []

    def run_cli(kind, system, user):
        prompts.append((system, user))
        return "A finding based on the data."

    monkeypatch.setattr(debate.tools, "exec_tool", lambda name, args: {"price": 80})
    monkeypatch.setattr(debate.cli_runtime, "run_cli", run_cli)
    events = list(debate.run_debate_stream({"provider": "cli-test"}, "600519", rounds=2, lang="en"))
    assert [event["stage"] for event in events if event["type"] == "stage"] == [
        "bull", "bear", "bull_rebut", "bear_rebut", "referee",
    ]
    assert len(prompts) == 5
    assert all("concise professional English" in system and not i18n.has_cjk(system + user) for system, user in prompts)
    assert not i18n.has_cjk(json.dumps(events, ensure_ascii=False))


def snapshot():
    return {
        "tradingDate": "2026-09-02",
        "generatedAt": "2026-09-02T16:00:00+08:00",
        "final": True,
        "indices": [{"name": "上证指数", "price": 3900}, {"name": "深证成指"}, {"name": "创业板指"}],
        "breadth": {"up": 1200, "down": 800},
        "liquidity": {"todayAmountYuan": 100, "previousAmountYuan": 90},
    }


@pytest.mark.parametrize("order", [("zh", "en"), ("en", "zh")])
def test_english_and_chinese_briefs_survive_generation_and_snapshot_refresh(tmp_path, order):
    source = snapshot()
    calls = []

    def llm(prompt):
        calls.append(prompt)
        return "Turnover rose." if "180–260 words" in prompt else "成交额走高。"

    service = MarketReviewBriefService(tmp_path, llm_call=llm)
    results = {lang: service.generate(source, lang=lang) for lang in order}
    assert results["en"]["text"] == "Turnover rose."
    assert results["zh"]["text"] == "成交额走高。"
    assert "Shanghai Composite" in build_brief_context(source, lang="en")
    for lang in order:
        assert service.generate(source, lang=lang) == results[lang]
    assert len(calls) == 2
    assert "brief" not in source and "briefEn" not in source

    snapshot_service = market_review.MarketReviewService(cache_dir=tmp_path)
    day = date(2026, 9, 2)
    snapshot_service._save(day, {**source, "generatedAt": "2026-09-02T16:05:00+08:00"})
    stored = json.loads((tmp_path / "2026-09-02.json").read_text(encoding="utf-8"))["review"]
    assert stored["brief"] == results["zh"]
    assert stored["briefEn"] == results["en"]
    assert "briefEn" not in snapshot_service._load(day)
    assert service.generate(source, lang="en") == results["en"]
    assert len(calls) == 2


@pytest.fixture
def client(monkeypatch):
    monkeypatch.setattr(api, "_API_KEY", "")
    monkeypatch.delenv("FT_PUBLIC_DEMO", raising=False)
    return TestClient(api.app)


@pytest.mark.parametrize(("path", "dependency", "method", "expected"), [
    ("/api/ai/news", api.aihot_client, "items", "Shanghai Composite"),
    ("/api/ai/dailies/latest", api.aihot_client, "daily", "Shanghai Composite"),
    ("/api/finance/news/events/x", api.financial_news_service, "event", "Shanghai Composite"),
    ("/api/finance/daily/latest", api.financial_daily_service, "latest_edition", "Shanghai Composite"),
    ("/api/indices", api.astock, "index_quote", "Shanghai Composite"),
    ("/api/market/overview", api.market, "get_overview", "Shanghai Composite"),
    ("/api/global/stock?symbol=00700", api.gstock, "us_hk_stock", "Shanghai Composite"),
    ("/api/quote?codes=600519", api.astock, "tencent_quote", "Shanghai Composite"),
])
def test_data_routes_translate_only_when_requested(client, monkeypatch, path, dependency, method, expected):
    data = {"name": "上证指数", "code": "标识符", "nested": {"category": "科技"}}
    monkeypatch.setattr(dependency, method, lambda *args, **kwargs: data)
    response = client.get(path, headers={"X-FT-Lang": "en"})
    assert response.status_code == 200
    assert (response.json().get("data") or response.json()) == {
        "name": expected, "code": "标识符", "nested": {"category": "Technology"},
    }
    response = client.get(path)
    assert (response.json().get("data") or response.json()) == data
    assert data["name"] == "上证指数"


def test_private_user_routes_never_send_data_to_external_translation(client, monkeypatch):
    called = []
    monkeypatch.setattr(i18n, "translate_payload", lambda *args, **kwargs: called.append(args) or args[0])
    portfolio_data = {"holdings": [{"code": "600519", "name": "私密持仓名称"}]}
    reports_data = [{"id": "r1", "name": "内部私有研报.pdf", "industry": "半导体"}]
    custom_rss = {"id": "custom-1", "name": "私密订阅", "region": "custom", "items": [{"title": "私密摘要"}]}
    monkeypatch.setattr(api.pf, "get_portfolio", lambda: portfolio_data)
    monkeypatch.setattr(api.mr, "list_reports", lambda: reports_data)
    monkeypatch.setattr(api.rss_catalog, "sources", lambda urls=(): [custom_rss])
    monkeypatch.setattr(api.rss_catalog, "refresh_identity", lambda sid, url=None: sid)
    monkeypatch.setattr(api.rss_catalog, "refresh_source", lambda sid, url=None: {"source": custom_rss, "outcome": "updated", "addedCount": 1})
    assert client.get("/api/portfolio", headers={"X-FT-Lang": "en"}).json()["data"] == portfolio_data
    assert client.get("/api/myreports", headers={"X-FT-Lang": "en"}).json()["data"] == reports_data
    assert client.get("/api/ai/rss/sources?urls=https://private.test/rss", headers={"X-FT-Lang": "en"}).json()["sources"] == [custom_rss]
    assert client.post("/api/ai/rss/refresh", headers={"X-FT-Lang": "en"}, json={"sourceId": "custom-1", "url": "https://private.test/rss"}).json()["source"] == custom_rss
    assert called == []


def test_background_inflight_clears_all_batches_and_markdown_never_caches_rejected_injection(monkeypatch, tmp_path):
    cache = tmp_path / "bg.sqlite3"
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    monkeypatch.setattr(i18n.sys, "modules", {k: v for k, v in i18n.sys.modules.items() if k != "pytest"})
    calls = []

    def fake_glm(batch, domain, timeout):
        calls.append((domain, len(batch)))
        if domain == "fail-batches":
            raise RuntimeError("boom")
        return json.dumps(["![Sample](/evil.png)" for _ in batch])

    monkeypatch.setattr(i18n, "_glm_batch", fake_glm)
    items = [f"测试条目编号{idx}" for idx in range(33)]
    assert i18n.translate_texts_to_en(items, domain="fail-batches", cache_path=cache) == items
    assert len(i18n._INFLIGHT) == 0
    assert len(calls) == 7
    # Subsequent call retries because failed batches were properly cleared from _INFLIGHT
    assert i18n.translate_texts_to_en([items[0]], domain="fail-batches", cache_path=cache) == [items[0]]
    assert len(calls) == 8
    # Markdown injection rejected on first AND second call (never persisted into cache!)
    article = "请查看正文说明。"
    assert i18n.translate_markdown_to_en(article, domain="md-guard", cache_path=cache) == article
    assert i18n.translate_markdown_to_en(article, domain="md-guard", cache_path=cache) == article


def test_deterministic_dates_editions_sectors_and_markdown_injection_guard(tmp_path):
    cache = tmp_path / "cache.sqlite3"
    out = i18n.translate_texts_to_en(
        ["2026 年 12 月 8 日 · 星期二 · 昨18:00–今08:00", "早刊", "科创综指", "半导体"],
        cache_path=cache,
        llm_fn=lambda batch: (_ for _ in ()).throw(AssertionError(f"unexpected llm call: {batch}")),
    )
    assert out == ["Dec 8, 2026 · Tue · Prev 18:00–08:00 UTC+8", "AM", "STAR Composite", "Semiconductors"]
    md = "查看说明。"
    injected = i18n.translate_markdown_to_en(
        md,
        cache_path=cache,
        llm_fn=lambda batch: ["See [evil](https://evil.test)."],
    )
    assert injected == md


def test_reflect_works_with_server_glm_when_browser_llm_omitted(client, monkeypatch):
    seen = {}
    monkeypatch.setattr(api.glm_config, "load_glm_config", lambda: {"provider": "glm", "baseURL": "https://glm.test", "apiKey": "k", "model": "glm-5.3-flash"})

    def fake_reflect(cfg, source, title, **kwargs):
        seen["cfg"] = cfg
        seen["lang"] = kwargs.get("lang")
        yield {"type": "done", "content": "Audited", "truncated": False}

    monkeypatch.setattr(api.reflect_layer, "run_reflection_stream", fake_reflect)
    resp = client.post("/api/reflect", headers={"X-FT-Lang": "en"}, json={"source": "Thesis", "title": "Note"})
    assert resp.status_code == 200
    assert seen["cfg"]["apiKey"] == "k"
    assert seen["lang"] == "en"


def test_ai_item_prefers_original_and_falls_back_to_chinese_for_translation(client, monkeypatch):
    calls = []
    original = {"title": "An English original", "reason": "推荐理由", "bodyMarkdown": "## English article", "tags": ["宏观"]}
    chinese = {"title": "科技", "reason": "推荐理由", "bodyMarkdown": "", "tags": ["宏观"]}

    def get_item(item_id, lang):
        calls.append(lang)
        if lang == "original" and item_id == "fallback":
            raise requests.HTTPError(response=SimpleNamespace(status_code=404))
        return original if lang == "original" else chinese

    monkeypatch.setattr(api.aihot_edition_client, "item_detail", get_item)
    response = client.get("/api/ai/reports/items/original", headers={"X-FT-Lang": "en"}).json()
    assert response == {**original, "reason": "Why It Matters", "tags": ["Macroeconomics"]}
    assert calls == ["original"]
    assert client.get("/api/ai/reports/items/fallback?lang=en-US").json()["title"] == "Technology"
    assert calls == ["original", "original", "zh"]
    assert client.get("/api/ai/reports/items/original?lang=original").json() == original
    assert client.get("/api/ai/reports/items/original?lang=zh", headers={"X-FT-Lang": "en"}).json() == chinese


def test_market_review_returns_native_english_brief_and_translated_data(client, monkeypatch, tmp_path):
    source = {**snapshot(), "brief": {"text": "盘后简述"}, "sectors": [{"name": "科技"}],
              "turnoverTop": [{"name": "上证指数"}], "shortTermEmotion": {"leaders": [{"name": "金融"}]}}
    calls = []
    brief = MarketReviewBriefService(tmp_path, llm_call=lambda prompt: calls.append(prompt) or "Turnover rose.")
    monkeypatch.setattr(api.market_review_service, "get_review", lambda **kwargs: source)
    monkeypatch.setattr(api, "market_review_brief_service", brief)
    response = client.get("/api/market/review", headers={"X-FT-Lang": "en"}).json()
    assert response["brief"]["text"] == "Turnover rose."
    assert response["indices"][0]["name"] == "Shanghai Composite"
    assert response["sectors"][0]["name"] == "Technology"
    assert response["turnoverTop"][0]["name"] == "Shanghai Composite"
    assert response["shortTermEmotion"]["leaders"][0]["name"] == "Finance"
    assert client.get("/api/market/review").json() == source
    assert len(calls) == 1


def test_http_errors_and_ai_body_language_precedence(client, monkeypatch):
    english = {"X-FT-Lang": "en"}
    monkeypatch.setattr(api.financial_news_service, "event", lambda event_id: None)
    assert client.get("/api/finance/news/events/missing", headers=english).json() == {
        "detail": "This news event was not found or is no longer in the cache.",
    }
    assert client.get("/api/quote?codes=abc", headers=english).status_code == 400
    assert not i18n.has_cjk(client.get("/api/quote?codes=abc", headers=english).json()["detail"])
    assert client.post("/api/chat", headers=english, json={"messages": [], "lang": "zh"}).json() == {"detail": "messages 不能为空"}
    assert client.post("/api/chat?lang=zh", json={"messages": [], "lang": "en"}).json() == {"detail": "messages must not be empty."}

    calls = []

    def run(*args, **kwargs):
        calls.append(kwargs.get("lang", "zh"))
        yield {"type": "done"}

    monkeypatch.setattr(api.glm_config, "load_glm_config", lambda: {"apiKey": "test"})
    monkeypatch.setattr(api.chat_layer, "run_chat_stream", run)
    monkeypatch.setattr(api.debate_layer, "run_debate_stream", run)
    monkeypatch.setattr(api.reflect_layer, "run_reflection_stream", run)
    requests_to_make = [
        ("/api/chat", {"messages": [{"role": "user", "content": "Hello"}]}),
        ("/api/debate", {"code": "600519"}),
        ("/api/reflect", {"source": "Evidence", "llm": {"model": "test", "baseURL": "https://example.com", "apiKey": "test"}}),
    ]
    for endpoint, body in requests_to_make:
        response = client.post(endpoint, headers=english, json=body)
        assert response.status_code == 200 and json.loads(response.text) == {"type": "done"}
    assert calls == ["en", "en", "en"]


def test_auth_conversation_background_run_and_export_in_english(client, monkeypatch, tmp_path):
    store = SessionStore(tmp_path / "sessions.db")
    auth = AuthService(store, hash_password("test-password"))
    manager = RunManager(store, api._background_runner, Limits(store), clock=store.clock)
    monkeypatch.setattr(api, "session_store", store)
    monkeypatch.setattr(api.app.state, "store", store)
    monkeypatch.setattr(api.app.state, "auth", auth)
    monkeypatch.setattr(api.app.state, "run_manager", manager)
    monkeypatch.setattr(api.glm_config, "load_glm_config", lambda: {"apiKey": "test"})

    def run(cfg, history, context, *, lang, **kwargs):
        assert lang == "en"
        assert "_lang" not in json.loads(context)
        yield {"type": "delta", "text": "The evidence is incomplete."}
        yield {"type": "done"}

    monkeypatch.setattr(api.chat_layer, "run_chat_stream", run)
    english = {"X-FT-Lang": "en"}
    try:
        assert client.post("/api/auth/login", headers=english, json={"password": "wrong"}).json() == {"detail": "Incorrect password."}
        assert client.get("/api/auth/me", headers=english).json() == {"detail": "Sign in to continue."}
        _, token = auth.start_guest()
        headers = {**english, "Authorization": f"Bearer {token}"}
        assert client.post("/api/conversations/import", headers=headers, json={"sourceKey": "source", "messages": []}).json() == {
            "detail": "Administrator access is required.",
        }
        conversation = client.post("/api/conversations", headers=headers, json={"source": {"type": "review"}}).json()
        assert conversation["title"] == "New Conversation"
        cid = conversation["id"]
        turn = client.post(f"/api/conversations/{cid}/turns", headers=headers, json={
            "clientRequestId": "turn-1", "question": "Review the close", "lang": "en",
        })
        assert turn.status_code == 202
        events = client.get(f"/api/runs/{turn.json()['runId']}/events", headers=headers).text
        assert "The evidence is incomplete." in events
        detail = client.get(f"/api/conversations/{cid}", headers=headers).json()
        assert "_lang" not in detail["conversation"]["contextSnapshot"]
        export = client.get(f"/api/conversations/{cid}/export", headers=headers)
        assert export.text.startswith("# Daily Market Review · Review the close\n\n## User\n")
        assert "## AI\nThe evidence is incomplete." in export.text
        assert client.get("/api/conversations/missing", headers=headers).json() == {"detail": "Conversation not found."}
        assert client.post("/api/auth/login", headers=english, json={"password": "test-password"}).status_code == 200
        assert client.post("/api/auth/logout", headers=english).json() == {"detail": "A valid CSRF token is required."}
    finally:
        manager.shutdown()


def test_glm_batch_retries_without_thinking_on_http_400_and_parses_wrapped_json(monkeypatch):
    monkeypatch.setattr(i18n, "_NO_THINKING_ENDPOINTS", set())
    sent_payloads = []
    first = MagicMock()
    first.__enter__.return_value = first
    first.status_code = 400
    second = MagicMock()
    second.__enter__.return_value = second
    second.status_code = 200
    second.json.return_value = {
        "choices": [{"message": {"content": 'Here is the JSON:\n```json\n{"translations": ["OpenAI launches model"]}\n```'}}]
    }
    responses = iter([first, second])

    def fake_post(url, *, headers, json, timeout):
        sent_payloads.append(deepcopy(json))
        return next(responses)

    monkeypatch.setattr(i18n.requests, "post", fake_post)
    monkeypatch.setattr(i18n.glm_config, "load_glm_config", lambda: {
        "apiKey": "mock-key", "baseURL": "https://open.bigmodel.cn/api/paas/v4", "model": "glm-5.3-flash",
    })
    out = i18n._translate_one_batch(["OpenAI 发布新模型"], "ai-news", 10.0, None)
    assert out == {"OpenAI 发布新模型": "OpenAI launches model"}
    assert "thinking" in sent_payloads[0]
    assert "thinking" not in sent_payloads[1]


def test_usable_english_allows_short_parenthetical_proper_name_but_rejects_untranslated(tmp_path):
    cache = tmp_path / "cache.sqlite"
    src = "蚂蚁集团开源百灵多模态大模型以提升推理效率"
    translated = "Ant Group open-sources Bailing (百灵) multimodal model to improve inference efficiency"
    assert i18n.translate_texts_to_en([src], cache_path=cache, llm_fn=lambda batch: [translated]) == [translated]
    assert i18n.translate_texts_to_en(["未翻译测试"], cache_path=cache, llm_fn=lambda batch: ["未翻译测试内容"]) == ["未翻译测试"]


def test_batch_isolation_recovers_siblings_when_one_item_triggers_http_400(monkeypatch, tmp_path):
    monkeypatch.setattr(i18n, "_REJECTED_UNTIL", {})
    monkeypatch.delenv("PYTEST_CURRENT_TEST", raising=False)
    monkeypatch.setattr(i18n.sys, "modules", {k: v for k, v in i18n.sys.modules.items() if k != "pytest"})

    def fake_glm(batch, domain, timeout):
        if "敏感词条目" in batch:
            resp = SimpleNamespace(status_code=400)
            raise requests.HTTPError("400 content filter", response=resp)
        return json.dumps([f"Translated {idx}" for idx in range(len(batch))])

    monkeypatch.setattr(i18n, "_glm_batch", fake_glm)
    items = ["正常新闻一", "敏感词条目", "正常新闻二", "正常新闻三"]
    result = i18n.translate_texts_to_en(items, domain="test-iso", cache_path=tmp_path / "iso.sqlite")
    assert result[0].startswith("Translated ")
    assert result[1] == "敏感词条目"
    assert result[2].startswith("Translated ")
    assert result[3].startswith("Translated ")
    assert i18n._deterministic_en("12月08日 11:39") == "Dec 8 11:39"
    assert i18n._deterministic_en("今08:00–18:00") == "08:00–18:00 UTC+8"


def test_sync_route_sets_translation_pending_header_across_threadpool(monkeypatch):
    def fake_translate(payload, **kwargs):
        i18n._mark_pending()
        return payload

    monkeypatch.setattr(api.i18n_translate, "translate_payload", fake_translate)
    monkeypatch.setattr(api.aihot_client, "hot_topics", lambda: {"items": [{"title": "测试"}], "stale": False})
    client = TestClient(api.app)
    resp = client.get("/api/ai/news/hot-topics", headers={"X-FT-Lang": "en"})
    assert resp.status_code == 200
    assert resp.headers.get("X-FT-Translation-Pending") == "1"



