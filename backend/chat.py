"""系统 AI 对话层 —— function calling 循环（OpenAI 兼容）。

让网页内置 AI 在回答时自己调 astock 数据工具（查行情/估值/研报/新闻），
拿到客观数据再作答。兼容豆包 / DeepSeek / 任意 OpenAI 兼容端点。

合规：工具只返回客观数据；system prompt 强制中立——不荐股、不预测涨跌、
不给买卖时机，只做信息整理与多视角分析。结论由用户配置的模型给出。
"""

from __future__ import annotations

import ipaddress
import json
import logging
import os
import socket
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from datetime import datetime, timedelta, timezone
from typing import Literal
from urllib.parse import urlparse

import requests

import astock
import cli_runtime
import gstock
import research_framework
import tools
from tool_runtime import run_with_deadline

# 工具定义与执行统一由 tools.py 提供（chat / mcp_server / debate 共用一套）。
# 这两个别名是历史入口，mcp_server 与既有测试仍按 chat.TOOLS / chat._exec_tool 取用。
TOOLS = tools.TOOLS
_exec_tool = tools.exec_tool
_stream_log = logging.getLogger("uvicorn.error")


def execute_scoped_tool(name: str, args: dict, allowed_tool_names: set[str] | None, timeout_seconds: float = 20.0):
    # Keep the historical chat._exec_tool seam usable by debate and stream tests
    # while production uses the bounded shared tool runtime.
    if _exec_tool is not tools.exec_tool:
        outcome = run_with_deadline(lambda: _exec_scoped_tool(name, args, allowed_tool_names), timeout_seconds)
        if outcome.status == "ok":
            return outcome.value
        if outcome.status == "timeout":
            return {"status": "unavailable", "data_gap": "数据源响应超过 20 秒，已跳过"}
        return {"status": "unavailable", "data_gap": f"{name} 执行失败：{outcome.error}"}
    return tools.execute_scoped_tool(name, args, allowed_tool_names, timeout_seconds)


def _exec_scoped_tool(name: str, args: dict, allowed_tool_names: set[str] | None):
    if allowed_tool_names is not None and name not in allowed_tool_names:
        return {"error": "该工具不对当前身份开放"}
    return _exec_tool(name, args)

MAX_ROUNDS = 6  # 工具调用最大轮数，防死循环
_TOOL_RESULT_CAP = 6000  # 单次工具结果注入上限（控 token）

SYSTEM_PROMPT = """你是 FT-Research 里的客观投研助理。当前北京时间日期：{today_date}。你可以调用工具获取最新权威数据来支撑回答，A 股工具一律传 6 位代码：

- 实时联网与财经新闻（宏观/央行/海外机构预测首选）：search_web（实时联网搜索美联储与华尔街机构最新预测、CME 利率概率、宏观数据与突发事件）/ search_financial_news（检索站内 44 个权威金融源近 30 天报道与正文）
- 行情估值：query_quote（批量行情）/ query_valuation（前向 PE、PEG）/ query_valuation_percentile（估值历史分位）/ query_kline（个股原有 K 线）/ query_market_chart（个股、指数、板块统一量价摘要）
- 基本面：query_financials（营收净利 ROE 毛利率）/ query_company_info / query_reports（研报）/ query_news
- 资金筹码：query_fund_flow（主力净流入）/ query_margin（两融）/ query_holders（股东户数）/ query_block_trade / query_dragon_tiger / query_dividend
- 事件风险：query_announcements（公告）/ query_lockup（解禁）/ query_investor_qa（互动易）
- 行业板块：query_concepts（板块归属与热门概念）/ query_industry_comparison（行业强弱）/ query_industry_reports
- 市场层：query_market（scope=indices/global/emotion/turnover/overview）/ query_news_radar（赛道资讯）
- 海外：query_global_stock（美股 AAPL / 港股 00700 / 韩股 005930.KS）/ query_hk_cashflow（港股现金流量表，仅港股）

用工具的原则：
1. **先想清楚问题缺什么数据，再挑最相关的 1-4 个工具**，不要一次乱调一堆无关工具。
2. **凡涉及最新宏观数据、央行加息/降息路径、华尔街权威机构预测（高盛/摩根大通/大摩/美银/CME 等）或海外突发动态，必须先调用 `search_web`（必要时配合 `search_financial_news`）检索最新数据**，检索词带上年月份，绝不靠旧记忆硬答。
3. 估值贵贱看 query_valuation_percentile，资金动向看 query_fund_flow，风险排查看 query_announcements + query_lockup。

{research_guidance}

高信息密度表达硬要求：
- **结论先行，直给数字，拒绝注水**：直接回答用户问的核心问题；涉及多家机构预测或多项数据对比时，优先用紧凑的 Markdown 表格列出「机构 / 预期幅度与时间点 / 关键依据或峰值」，再用 2-3 条短要点补足分歧。
- **严禁教科书套话凑字数**：除非用户明确追问，否则不要机械展开「影响路径」「不同解释」「潜在风险」「建议密切关注后续 CPI/非农」等泛泛而谈的段落。
- **严格贴题，忽略无关页面上下文**：下方的「当前页面上下文」仅供参考；如果用户追问的新话题与页面里的其他新闻无关，**直接忽略无关页面内容，严禁把页面里不相干的新闻扯进回答**。
- 查不到确切最新数据时，用一句话直白标注数据缺口，不绕弯子。

当前页面上下文（仅在与用户问题直接相关时引用，无关请忽略）：
{context}"""

SYSTEM_PROMPT_EN = """You are FT-Research's objective financial research assistant. Today's date in Beijing is {today_date}. Use tools to ground your answers in current, authoritative data. Always pass six-digit codes to mainland China equity tools.

- Live web and financial news, preferred for macro, central banks, and overseas forecasts: search_web for current Federal Reserve and Wall Street forecasts, CME rate probabilities, macro releases, and breaking events. Use search_financial_news for coverage and articles from the research platform's financial sources over the past 30 days.
- Quotes and valuation: query_quote for quotes, query_valuation for forward P/E and PEG, query_valuation_percentile for historical valuation percentiles, query_kline for equity candlesticks, and query_market_chart for consistent price and volume summaries across equities, indices, and sectors.
- Fundamentals: query_financials for revenue, net profit, ROE and gross margin, plus query_company_info, query_reports for research reports, and query_news.
- Flows and positioning: query_fund_flow for major investor net flows, query_margin, query_holders for shareholder counts, query_block_trade, query_dragon_tiger, and query_dividend.
- Event risk: query_announcements, query_lockup for lockup expirations, and query_investor_qa for investor Q&A.
- Sectors: query_concepts for sector membership and popular themes, query_industry_comparison for relative strength, and query_industry_reports.
- Markets: query_market (scope=indices/global/emotion/turnover/overview) and query_news_radar for thematic news.
- Overseas: query_global_stock (e.g., AAPL, 00700, or 005930.KS) and query_hk_cashflow for Hong Kong-listed equities only.

Tool rules
1. Identify the missing evidence first, then select the one to four most relevant tools.
2. For current macro data, central bank rate paths, forecasts from major Wall Street firms or CME, or breaking overseas news, always use search_web first. Include the year and month in the search, supplement it with search_financial_news when needed, and use current sources.
3. Use query_valuation_percentile for valuation comparisons, query_fund_flow for capital flows, and query_announcements plus query_lockup for event risk.

{research_guidance}

Answer in concise, professional financial English throughout, including headings, labels, and any paraphrases of Chinese sources. Stay neutral. Give no stock picks, price predictions, investment advice, or trading timing.
- Lead with the answer and key numbers. For multiple forecasts or figures, use a compact Markdown table with institution, expected magnitude and timing, and evidence or peak where applicable. Use two or three brief points to explain meaningful disagreements.
- Avoid generic explanations, risks, and watch lists unless asked. Ignore page context unrelated to the question.
- If current figures cannot be verified, state the specific data gap in one plain sentence.

Current page context, for use only if relevant to the question:
{context}"""


def build_system_prompt(
    context: str = "",
    analysis_scope: research_framework.AnalysisScope = "general",
    user_messages: list[dict] | None = None,
    lang: Literal["zh", "en"] = "zh",
) -> str:
    today_date = datetime.now(timezone(timedelta(hours=8))).strftime("%Y-%m-%d")
    if lang == "en":
        return SYSTEM_PROMPT_EN.format(
            today_date=today_date,
            context=context or "(None)",
            research_guidance=research_framework.build_guidance(analysis_scope, user_messages, lang="en"),
        )
    return SYSTEM_PROMPT.format(
        today_date=today_date,
        context=context or "（无）",
        research_guidance=research_framework.build_guidance(analysis_scope, user_messages),
    )


# —— 防 SSRF：用户可自带 OpenAI 兼容端点，但后端替其发请求前要挡住指向云元数据/内网的地址 ——
_PUBLIC_MODE = bool(os.environ.get("VR_API_KEY", "").strip())  # 设了鉴权≈公网部署姿态
_METADATA_NETS = [ipaddress.ip_network("169.254.0.0/16"), ipaddress.ip_network("fe80::/10")]
_PRIVATE_NETS = [ipaddress.ip_network(n) for n in
                 ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "::1/128", "fc00::/7")]


def _ip_blocked(host: str) -> bool:
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False  # 非字面 IP（域名）——交给 _check_base_url 决定是否解析核对
    if any(ip in n for n in _METADATA_NETS):  # 云元数据 / 链路本地：SSRF 头号目标，始终禁
        return True
    if _PUBLIC_MODE and any(ip in n for n in _PRIVATE_NETS):  # 公网姿态再禁内网 / 本机
        return True
    return False


def _check_base_url(url: str) -> None:
    """挡住把用户自带 baseURL 指向云元数据 / 内网的 SSRF。
    本地单用户（未设 VR_API_KEY）放行 127.0.0.1 等本机地址（方便接本机 Ollama / 网关），只挡 169.254 元数据；
    公网部署（设了 VR_API_KEY）额外禁内网，并解析域名核对，防 DNS 指向内网。"""
    p = urlparse(url or "")
    if p.scheme not in ("http", "https"):
        raise RuntimeError("Base URL 必须以 http:// 或 https:// 开头")
    host = p.hostname or ""
    if not host:
        raise RuntimeError("Base URL 缺少主机名")
    if _ip_blocked(host):
        raise RuntimeError("Base URL 指向了不允许的地址（云元数据 / 内网）")
    if _PUBLIC_MODE:  # 公网姿态：域名也解析核对，防 DNS rebinding 指向内网
        try:
            infos = socket.getaddrinfo(host, None)
        except socket.gaierror as e:
            raise RuntimeError("Base URL 域名无法解析") from e
        for info in infos:
            if _ip_blocked(info[4][0]):
                raise RuntimeError("Base URL 解析到了不允许的内网地址")


def _call_llm(
    cfg: dict,
    messages: list,
    use_tools: bool,
    *,
    timeout_seconds: int = 90,
    disable_thinking: bool = False,
    max_tokens: int | None = None,
) -> dict:
    _check_base_url(cfg.get("baseURL", ""))
    base = cfg["baseURL"].rstrip("/")
    if not base.endswith(("/v1", "/v3", "/api/v3", "/v4")):
        # 多数 OpenAI 兼容端点需要 /v1；已带版本段则不动。
        base = base + "/v1"
    payload: dict = {"model": cfg["model"], "messages": messages, "temperature": 0.3}
    if max_tokens is not None:
        payload["max_tokens"] = int(max_tokens)
    if use_tools:
        payload["tools"] = TOOLS
        payload["tool_choice"] = "auto"
    is_zhipu = (
        "bigmodel.cn" in base.lower()
        or "zhipu" in base.lower()
        or "glm" in str(cfg.get("model") or "").lower()
    )
    if disable_thinking and is_zhipu:
        payload["thinking"] = {"type": "disabled"}

    for attempt in range(2):
        r = requests.post(
            f"{base}/chat/completions",
            headers={"Authorization": f"Bearer {cfg['apiKey']}", "Content-Type": "application/json"},
            json=payload,
            timeout=timeout_seconds,
        )
        if r.status_code == 400 and "thinking" in payload:
            # 某些不支持 thinking 参数的旧模型或中转代理，去掉该字段后立刻重试一次
            payload.pop("thinking", None)
            r.close()
            r = requests.post(
                f"{base}/chat/completions",
                headers={"Authorization": f"Bearer {cfg['apiKey']}", "Content-Type": "application/json"},
                json=payload,
                timeout=timeout_seconds,
            )
        if r.status_code in {429, 502, 503, 504} and attempt == 0:
            r.close()
            time.sleep(2.5)
            continue
        if r.status_code != 200:
            status = r.status_code
            snippet = (r.text or "")[:160].replace("\n", " ").strip()
            r.close()
            raise RuntimeError(f"模型接口 HTTP {status}: {snippet}" if snippet else f"模型接口 HTTP {status}")
        return r.json()
    raise RuntimeError("模型接口调用失败")


def run_chat(cfg: dict, user_messages: list, context: str = "", analysis_scope: research_framework.AnalysisScope = "general", allowed_tool_names: set[str] | None = None, lang: Literal["zh", "en"] = "zh") -> dict:
    """跑一轮完整对话（含 function calling 循环）。

    cfg: {baseURL, apiKey, model}
    user_messages: [{role, content}, ...]
    返回: {content, trace:[{tool,args}], rounds}
    """
    messages = [{"role": "system", "content": build_system_prompt(context, analysis_scope, user_messages, lang)}]
    messages.extend(user_messages)
    trace: list[dict] = []

    for rnd in range(1, MAX_ROUNDS + 1):
        data = _call_llm(cfg, messages, use_tools=True)
        choice = data["choices"][0]["message"]
        messages.append(choice)
        tool_calls = choice.get("tool_calls") or []
        if not tool_calls:
            return {"content": choice.get("content") or "", "trace": trace, "rounds": rnd}

        for tc in tool_calls:
            fn = tc["function"]
            name = fn["name"]
            try:
                args = json.loads(fn.get("arguments") or "{}")
            except json.JSONDecodeError:
                args = {}
            result = _exec_scoped_tool(name, args, allowed_tool_names)
            trace.append({"tool": name, "args": args})
            messages.append({
                "role": "tool",
                "tool_call_id": tc.get("id", ""),
                "content": json.dumps(result, ensure_ascii=False)[:_TOOL_RESULT_CAP],
            })

    # 超过最大轮数，最后再要一次不带工具的收尾回答
    data = _call_llm(cfg, messages, use_tools=False)
    return {"content": data["choices"][0]["message"].get("content") or "", "trace": trace, "rounds": MAX_ROUNDS}


def run_chat_context_only(
    cfg: dict,
    user_messages: list,
    context: str = "",
    analysis_scope: research_framework.AnalysisScope = "general",
    lang: Literal["zh", "en"] = "zh",
) -> dict:
    """Answer from supplied context without exposing data tools to the model."""
    messages = [{"role": "system", "content": build_system_prompt(context, analysis_scope, user_messages, lang)}]
    messages.extend(user_messages)
    data = _call_llm(cfg, messages, use_tools=False, timeout_seconds=45)
    return {"content": data["choices"][0]["message"].get("content") or "", "trace": [], "rounds": 1}


def run_chat_cli(cfg: dict, user_messages: list, context: str = "", analysis_scope: research_framework.AnalysisScope = "general") -> dict:
    """订阅接入：用本机已登录的 CLI 一次性作答（无 function-calling）。

    CLI 不能像 API 那条自己调数据工具，所以数据必须已在 context 里（每日复盘 / 今日要点 /
    个股页问 AI 等场景，前端已把当页数据塞进 context）。
    """
    provider = str(cfg.get("provider", ""))
    kind = provider[4:] if provider.startswith("cli-") else provider
    system = build_system_prompt(context, analysis_scope, user_messages)
    user = "\n\n".join(m.get("content", "") for m in user_messages if m.get("content")) or "（无问题）"
    content = cli_runtime.run_cli(kind, system, user)
    return {"content": content, "trace": [], "rounds": 1}


# ---------------------------------------------------------------------------
# 流式版：yield 事件字典 {type: tool|delta|done|error}，供 /api/chat 以 NDJSON 推给前端
# ---------------------------------------------------------------------------

def _resolve_base(cfg: dict) -> str:
    base = cfg["baseURL"].rstrip("/")
    if not base.endswith(("/v1", "/v3", "/api/v3", "/v4")):
        base = base + "/v1"
    return base


def _call_llm_stream(cfg: dict, messages: list, use_tools: bool):
    _check_base_url(cfg.get("baseURL", ""))
    base = _resolve_base(cfg)
    payload = {"model": cfg["model"], "messages": messages, "temperature": 0.3, "stream": True}
    if cfg.get("reasoningEffort") in {"low", "high", "max"}:
        payload["reasoning_effort"] = cfg["reasoningEffort"]
    if isinstance(cfg.get("maxTokens"), int) and cfg["maxTokens"] > 0:
        payload["max_tokens"] = cfg["maxTokens"]
    if use_tools:
        payload["tools"] = TOOLS
        payload["tool_choice"] = "auto"
    is_zhipu = (
        "bigmodel.cn" in base.lower()
        or "zhipu" in base.lower()
        or "glm" in str(cfg.get("model") or "").lower()
    )
    if cfg.get("disableThinking") and is_zhipu:
        payload["thinking"] = {"type": "disabled"}
    _stream_log.info(
        "AI request shape: messages=%d input_chars=%d tools=%d",
        len(messages), sum(len(str(m.get("content") or "")) for m in messages),
        len(payload.get("tools") or []),
    )
    started = time.monotonic()
    r = requests.post(
        f"{base}/chat/completions",
        headers={"Authorization": f"Bearer {cfg['apiKey']}", "Content-Type": "application/json"},
        json=payload, timeout=120, stream=True,
    )
    if r.status_code == 400 and "thinking" in payload:
        payload.pop("thinking", None)
        close = getattr(r, "close", None)
        if close:
            close()
        r = requests.post(
            f"{base}/chat/completions",
            headers={"Authorization": f"Bearer {cfg['apiKey']}", "Content-Type": "application/json"},
            json=payload, timeout=120, stream=True,
        )
    _stream_log.info("AI stream response headers: %.3fs, status=%s", time.monotonic() - started, r.status_code)
    if r.status_code != 200:
        raise RuntimeError(f"模型接口 HTTP {r.status_code}: {r.text[:300]}")
    return r


def _iter_sse_deltas(resp):
    """解析上游 SSE 流，逐个 yield choices[0].delta。

    按字节缓冲、只解码「完整行」——`\\n` 是 ASCII(0x0A)不会落在多字节 UTF-8 字符内部，
    故按 `\\n` 切分再解码，避免 iter_lines(decode_unicode=True) 在网络分块处切断中文导致乱码。
    """
    buf = b""
    started = time.monotonic()
    first_event = True
    first_content = True
    seen_phases = set()
    seen_done = False
    finish_reason = None

    def _parse_data_line(line: str):
        nonlocal first_event, first_content, seen_done, finish_reason
        if not line.startswith("data:"):
            return None
        data = line[5:].strip()
        if data == "[DONE]":
            seen_done = True
            return "DONE"
        try:
            j = json.loads(data)
        except json.JSONDecodeError:
            return None
        choices = j.get("choices") or []
        if not choices:
            return None
        if choices[0].get("finish_reason"):
            finish_reason = str(choices[0]["finish_reason"])
        delta = choices[0].get("delta") or {}
        if first_event:
            _stream_log.info("AI first upstream delta after headers: %.3fs", time.monotonic() - started)
            first_event = False
        if delta.get("content") and first_content:
            _stream_log.info("AI first upstream text after headers: %.3fs", time.monotonic() - started)
            first_content = False
        phase = "output" if delta.get("content") else "reasoning" if delta.get("reasoning_content") else "planning" if delta.get("tool_calls") else "metadata"
        if phase not in seen_phases:
            seen_phases.add(phase)
            _stream_log.info("AI upstream phase after headers: phase=%s elapsed=%.3fs", phase, time.monotonic() - started)
        return delta

    for chunk in resp.iter_content(chunk_size=None):
        if not chunk:
            continue
        buf += chunk
        while b"\n" in buf:
            raw, buf = buf.split(b"\n", 1)
            parsed = _parse_data_line(raw.decode("utf-8", errors="replace").strip())
            if parsed == "DONE":
                return
            if parsed is not None:
                yield parsed
    if buf.strip():
        parsed = _parse_data_line(buf.decode("utf-8", errors="replace").strip())
        if parsed == "DONE":
            return
        if parsed is not None:
            yield parsed
    if not seen_done and finish_reason not in {"stop", "length", "tool_calls", "function_call", "content_filter"}:
        raise RuntimeError("上游模型流意外中断，未收到结束标记")


def _stream_round(resp):
    try:
        yield from _iter_sse_deltas(resp)
    finally:
        if resp is not None and hasattr(resp, "close"):
            resp.close()


def run_chat_stream(
    cfg: dict,
    user_messages: list,
    context: str = "",
    analysis_scope: research_framework.AnalysisScope = "general",
    allowed_tool_names: set[str] | None = None,
    on_llm_call=None,
    lang: Literal["zh", "en"] = "zh",
):
    """API 接入流式：function-calling 循环，边流答案边推工具调用事件。"""
    messages = [{"role": "system", "content": build_system_prompt(context, analysis_scope, user_messages, lang)}]
    messages.extend(user_messages)
    trace: list[dict] = []
    english = lang == "en"

    for rnd in range(1, MAX_ROUNDS + 1):
        if on_llm_call is not None:
            on_llm_call()
        yield {"type": "progress", "payload": {"phase": "model", "status": "running", "message": "Analyzing…" if english else "模型分析中…"}}
        resp = _call_llm_stream(cfg, messages, use_tools=True)
        content_parts: list[str] = []
        tool_acc: dict[int, dict] = {}
        last_phase = None
        for delta in _stream_round(resp):
            phase = "output" if delta.get("content") else "reasoning" if delta.get("reasoning_content") else "planning" if delta.get("tool_calls") else None
            if phase and phase != last_phase:
                last_phase = phase
                if phase != "output":
                    yield {"type": "progress", "payload": {
                        "phase": phase, "status": "running",
                        "message": (
                            {"reasoning": "Evaluating the evidence…", "planning": "Preparing data queries…"} if english
                            else {"reasoning": "模型正在推理…", "planning": "模型正在准备数据查询…"}
                        )[phase],
                    }}
            if delta.get("content"):
                content_parts.append(delta["content"])
                yield {"type": "delta", "text": delta["content"]}
            for tc in (delta.get("tool_calls") or []):
                idx = tc.get("index")
                if idx is None:
                    # 非标「OpenAI 兼容」网关可能不带 index：有 id 按 id 归位（新 id 开新槽），
                    # 无 id 则续拼最后一个调用，避免多个调用的 arguments 串到一起
                    tc_id = tc.get("id") or ""
                    idx = next((k for k, v in tool_acc.items() if tc_id and v["id"] == tc_id), None)
                    if idx is None:
                        idx = len(tool_acc) if (tc_id or not tool_acc) else max(tool_acc)
                acc = tool_acc.setdefault(idx, {"id": "", "name": "", "arguments": ""})
                if tc.get("id"):
                    acc["id"] = tc["id"]
                fn = tc.get("function") or {}
                if fn.get("name"):
                    acc["name"] = fn["name"]
                if fn.get("arguments"):
                    acc["arguments"] += fn["arguments"]

        if not tool_acc:  # 本轮是纯答案（已流完）→ 结束
            yield {"type": "progress", "payload": {"phase": "model", "status": "completed", "message": "Analysis complete" if english else "模型分析完成"}}
            yield {"type": "done", "trace": trace, "rounds": rnd}
            return

        # 有工具调用：回填 assistant 消息 + 执行工具 + 推事件
        messages.append({
            "role": "assistant",
            "content": "".join(content_parts) or None,
            "tool_calls": [{
                "id": tool_acc[i]["id"], "type": "function",
                "function": {"name": tool_acc[i]["name"], "arguments": tool_acc[i]["arguments"]},
            } for i in sorted(tool_acc)],
        })
        calls = []
        for i in sorted(tool_acc):
            a = tool_acc[i]
            try:
                args = json.loads(a["arguments"] or "{}")
            except json.JSONDecodeError:
                args = {}
            calls.append((i, a["name"], args, time.monotonic()))
            yield {"type": "progress", "payload": {
                "phase": "tool", "status": "running", "tool": a["name"], "callId": f"{rnd}:{i}",
                "elapsedMs": 0, "message": f"Calling {a['name']}…" if english else f"正在调用：{a['name']}…",
            }}

        max_workers = min(4, len(calls))
        def timed_tool(name, args):
            started = time.monotonic()
            result = execute_scoped_tool(name, args, allowed_tool_names, 20.0)
            return result, int((time.monotonic() - started) * 1000)

        with ThreadPoolExecutor(max_workers=max_workers, thread_name_prefix="ft-ai-tool") as executor:
            submitted = {}
            futures = {}
            for i, name, args, _started in calls:
                key = (name, json.dumps(args, sort_keys=True, ensure_ascii=False))
                if key not in submitted:
                    submitted[key] = executor.submit(timed_tool, name, args)
                futures[i] = submitted[key]
            results = {}
            for future in as_completed(set(futures.values())):
                result, elapsed = future.result()
                for i, name, args, _started in calls:
                    if futures[i] is not future:
                        continue
                    results[i] = result
                    gap = str(result.get("data_gap", "")) if isinstance(result, dict) else ""
                    if isinstance(result, dict) and result.get("status") == "unavailable":
                        status = "timeout" if ("超时" in gap or "timeout" in gap.lower() or "20" in gap) else "unavailable"
                    else:
                        status = "completed"
                    message = f"{name} 超时，继续分析" if status == "timeout" else f"{name} 不可用，继续分析" if status == "unavailable" else f"{name} 调用完成"
                    if english:
                        message = {
                            "timeout": f"{name} timed out. Continuing the analysis.",
                            "unavailable": f"{name} is unavailable. Continuing the analysis.",
                            "completed": f"{name} completed",
                        }[status]
                    yield {"type": "progress", "payload": {
                        "phase": "tool", "status": status, "tool": name, "callId": f"{rnd}:{i}",
                        "elapsedMs": elapsed, "message": message,
                    }}
                    trace.append({"tool": name, "args": args})

        for i, name, args, _started in calls:
            result = results[i]
            messages.append({
                "role": "tool", "tool_call_id": tool_acc[i]["id"],
                "content": json.dumps(result, ensure_ascii=False)[:_TOOL_RESULT_CAP],
            })

    # Keep the final no-tool synthesis streaming too.
    if on_llm_call is not None:
        on_llm_call()
    yield {"type": "progress", "payload": {"phase": "model", "status": "running", "message": "Preparing the final answer…" if english else "数据已整理，正在生成最终回答…"}}
    resp = _call_llm_stream(cfg, messages, use_tools=False)
    try:
        for delta in _stream_round(resp):
            if delta.get("content"):
                yield {"type": "delta", "text": delta["content"]}
    finally:
        if resp is not None:
            resp.close()
    yield {"type": "done", "trace": trace, "rounds": MAX_ROUNDS}


def run_chat_cli_stream(cfg: dict, user_messages: list, context: str = "", analysis_scope: research_framework.AnalysisScope = "general"):
    """订阅接入流式：CLI stdout 边出边推 delta。"""
    provider = str(cfg.get("provider", ""))
    kind = provider[4:] if provider.startswith("cli-") else provider
    system = build_system_prompt(context, analysis_scope, user_messages)
    user = "\n\n".join(m.get("content", "") for m in user_messages if m.get("content")) or "（无问题）"
    for chunk in cli_runtime.run_cli_stream(kind, system, user):
        yield {"type": "delta", "text": chunk}
    yield {"type": "done", "trace": [], "rounds": 1}
