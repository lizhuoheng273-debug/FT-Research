"""多空辩论 —— 让多个 AI 角色围绕同一份客观事实互相质疑。

为什么要这样设计（与常见「AI 交易 agent」框架的关键区别）：
开源的多 agent 金融框架（TradingAgents、ai-hedge-fund 等）最后都会落到一个 trader /
portfolio_manager 角色，输出「买/卖/持仓多少」。**本模块刻意不做那一层。**
这里的产物是「多方怎么说、空方怎么说、双方在哪儿真正分歧、要证伪各自需要什么证据」，
结论留给用户自己下。多视角本身就是产品——不是通往某个买卖建议的中间步骤。

流程：
  1. 事实底稿（不经 LLM，后端直接按固定清单拉客观数据）——保证多空双方吵的是同一份事实，
     谁也不能靠编数字赢，也不依赖模型「想起来」该调哪个工具。
  2. 多方研究员 / 空方研究员：各自只基于底稿立论。
  3. （可选）交叉反驳：各自看到对方论点后回应。
  4. 中立主持：只归纳分歧点与验证路径，不裁决谁对、不给操作建议。
"""

from __future__ import annotations

import json
from threading import Event, Lock, Thread
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Literal

import chat
import cli_runtime
import tools


class DebateControl:
    """Disconnect-aware stop token; close the active upstream stream on cancellation."""
    def __init__(self):
        self.stopped = Event()
        self._lock = Lock()
        self._response = None

    @staticmethod
    def _close(response):
        close = getattr(response, "close", None)
        if close:
            try:
                close()
            except Exception:
                pass  # Cleanup must not mask the original stream error.

    def bind(self, response):
        with self._lock:
            stopped = self.stopped.is_set()
            if not stopped:
                self._response = response
        if stopped:
            self._close(response)

    def release(self):
        with self._lock:
            response, self._response = self._response, None
        self._close(response)

    def cancel(self, background=False):
        self.stopped.set()
        if background:
            # requests.close may wait for a socket reader; never block the ASGI loop.
            Thread(target=self.release, daemon=True, name="debate-stream-close").start()
        else:
            self.release()


def _iter_debate_deltas(response):
    """Strict completion checks for reports saved as complete; other chat flows unchanged."""
    finished = False
    for raw in response.iter_lines():
        line = raw.decode("utf-8").strip()
        if not line.startswith("data:"):
            continue
        data = line[5:].strip()
        if data == "[DONE]":
            if not finished:
                raise RuntimeError("模型未确认完整结束")
            return
        event = json.loads(data)
        if event.get("error"):
            raise RuntimeError("模型流返回错误")
        choices = event.get("choices") or []
        if not choices:
            continue  # Usage-only frame.
        choice = choices[0]
        reason = choice.get("finish_reason")
        if reason:
            if reason != "stop":
                raise RuntimeError("模型回答被截断或未正常完成")
            finished = True
        yield choice.get("delta") or {}
    raise RuntimeError("模型连接未完整结束")

# 底稿抓取清单：覆盖「估值 / 财报 / 资金 / 事件 / 行业」五个面，与 chat.ANALYSIS_FRAMEWORK 对齐。
# 每项 (工具名, 额外参数, 小标题, 可并行)。任何一项挂了都不阻断，缺项会如实标注。
#
# ⚠️ 「可并行」不是随便标的：astock.em_get 的防封节流靠的是「上次请求时间戳 + sleep」而不是锁，
#    并发调用会让多个线程同时判定「不用等」从而击穿限流、有被东财封 IP 的风险。
#    所以凡是走 em_get 的（估值/资金流/两融/股东户数/解禁/板块）一律标 False 串行跑；
#    走腾讯、百度、同花顺、以及东财那几个不经 em_get 的直连接口才并行。
# 第 5 位 empty_ok = 「空结果是合法事实」还是「空结果等于没取到」。
#   False：这项数据每只股票都该有，空了就是数据源出问题 → 计入缺口。
#   True ：空可能是真实情况（真没解禁、非两融标的、小票没研报）→ 不算缺口，
#          但底稿里会写明「无记录」，跟「没取到」区分开。
_DOSSIER_SPEC: list[tuple[str, dict, str, bool, bool]] = [
    ("query_quote", {}, "实时行情", True, False),
    ("query_valuation", {}, "估值与一致预期", False, False),
    ("query_valuation_percentile", {}, "估值历史分位", True, False),
    ("query_financials", {}, "最新财报关键指标", True, False),
    ("query_kline", {"count": 60}, "近 60 日价格走势", True, False),
    ("query_fund_flow", {"days": 5}, "资金流向", False, False),
    ("query_margin", {}, "融资融券", False, True),
    ("query_holders", {}, "股东户数", False, True),
    ("query_announcements", {}, "近期公告", True, True),
    ("query_lockup", {}, "限售解禁", False, True),
    ("query_concepts", {}, "板块与概念归属", False, False),
    ("query_reports", {}, "近期研报", True, True),
    ("query_news", {}, "近期新闻", True, True),
]

_DOSSIER_TITLES_EN = {
    "实时行情": "Live quote",
    "估值与一致预期": "Valuation and consensus estimates",
    "估值历史分位": "Historical valuation percentiles",
    "最新财报关键指标": "Key metrics from the latest financial statements",
    "近 60 日价格走势": "60-day price history",
    "资金流向": "Capital flows",
    "融资融券": "Margin financing and securities lending",
    "股东户数": "Shareholder count",
    "近期公告": "Recent disclosures",
    "限售解禁": "Lockup expirations",
    "板块与概念归属": "Sectors and investment themes",
    "近期研报": "Recent research reports",
    "近期新闻": "Recent news",
}

_SECTION_CAP = 1800  # 单个小节注入上限，防止某项数据把整份底稿撑爆
_PARALLEL_WORKERS = 4

# 判空时要跳过的「元信息」字段：它们描述数据本身，不构成观测值。
# 少了这一步，`{"period":"近5年","metrics":{}}` 会因为 period 非空而被当成有数据。
_META_KEYS = {"period", "unit", "note", "code", "generated_at", "tracks", "total_cached"}

# 注意措辞：这类项返回空时，代码分不出「真的没有这类事件」还是「数据源临时不可用」，
# 所以不能断言「确实没有」——如实说明两种可能，并要求不得臆测。
NO_RECORD = "（未取到任何记录：可能确实没有此类事件，也可能是该数据源暂时不可用。两种情况都不得据此推断。）"


def _payload_empty(value) -> bool:
    """判断「有壳无肉」：剥掉元信息字段后没有任何实质观测值。

    只看顶层是不够的——上游失败时工具常返回带外壳的空结果，例如估值分位在两个请求
    都失败时返回 `{"period":"近5年","metrics":{}}`。若把它当成功，底稿会凭空多出一个
    空小节、还不进缺口列表，模型就可能对着空壳发挥。
    """
    if value is None or value == "" or value == [] or value == {}:
        return True
    if isinstance(value, list):
        return all(_payload_empty(x) for x in value)
    if isinstance(value, dict):
        for k, v in value.items():
            if k in _META_KEYS:
                continue
            if isinstance(v, (list, dict)):
                if not _payload_empty(v):
                    return False
            elif isinstance(v, bool):
                if v:
                    return False
            elif isinstance(v, (int, float)):
                if v:  # 0 视为无内容（如 total_blocks=0）
                    return False
            elif v:
                return False
        return True
    return False  # 非空标量


def _fetch_section(spec: tuple[str, dict, str, bool, bool], code: str) -> dict:
    """跑一项底稿数据，返回 {title, tool, data, ok}。"""
    name, extra, title, _par, empty_ok = spec
    args = {"codes": [code]} if name == "query_quote" else {"code": code, **extra}
    result = tools.exec_tool(name, args)

    if isinstance(result, dict) and result.get("error"):
        return {"title": title, "tool": name, "data": result, "ok": False}
    if _payload_empty(result):
        # 空是合法事实的项照常进底稿，但内容换成明确说明，免得模型把空壳当数据读；
        # 其余的算没取到，进缺口列表。
        if empty_ok:
            return {"title": title, "tool": name, "data": NO_RECORD, "ok": True}
        return {"title": title, "tool": name, "data": result, "ok": False}
    return {"title": title, "tool": name, "data": result, "ok": True}


def collect_dossier(code: str, control: DebateControl | None = None, lang: Literal["zh", "en"] = "zh"):
    """生成器：逐项 yield 进度事件，跑完 return 完整底稿。

    调用方用 `dossier = yield from collect_dossier(code)` 即可边推进度边拿结果——
    13 项串行要一分多钟，没有进度反馈的话前端就是一分钟白屏。
    """
    done: dict[str, dict] = {}
    total = len(_DOSSIER_SPEC)
    par = [s for s in _DOSSIER_SPEC if s[3]]
    seq = [s for s in _DOSSIER_SPEC if not s[3]]
    labels = _DOSSIER_TITLES_EN if lang == "en" else {}

    with ThreadPoolExecutor(max_workers=_PARALLEL_WORKERS) as ex:
        futures = {ex.submit(_fetch_section, s, code): s for s in par}
        for fut in as_completed(futures):
            if control and control.stopped.is_set():
                for pending in futures:
                    pending.cancel()
                return None
            spec = futures[fut]
            try:
                sec = fut.result()
            except Exception as e:  # noqa: BLE001 — 单项失败只记缺口
                sec = {"title": spec[2], "tool": spec[0], "data": {"error": str(e)}, "ok": False}
            done[sec["title"]] = sec
            yield {"type": "dossier_progress", "title": labels.get(sec["title"], sec["title"]), "ok": sec["ok"],
                   "loaded": len(done), "total": total}

    for spec in seq:  # 走 em_get 的，保持串行以尊重节流
        if control and control.stopped.is_set():
            return None
        try:
            sec = _fetch_section(spec, code)
        except Exception as e:  # noqa: BLE001
            sec = {"title": spec[2], "tool": spec[0], "data": {"error": str(e)}, "ok": False}
        done[sec["title"]] = sec
        yield {"type": "dossier_progress", "title": labels.get(sec["title"], sec["title"]), "ok": sec["ok"],
               "loaded": len(done), "total": total}

    sections, missing = [], []
    for _n, _e, title, _p, _ok in _DOSSIER_SPEC:  # 按清单顺序还原，保证底稿可读性稳定
        sec = done.get(title)
        if sec and sec["ok"]:
            sections.append({"title": labels.get(title, title), "tool": sec["tool"], "data": sec["data"]})
        else:
            missing.append(labels.get(title, title))
    return {"code": code, "sections": sections, "missing": missing}


def build_dossier(code: str) -> dict:
    """同步版底稿（供测试与非流式调用）：跑完生成器取其返回值。"""
    gen = collect_dossier(code)
    try:
        while True:
            next(gen)
    except StopIteration as stop:
        return stop.value


def dossier_text(dossier: dict, lang: Literal["zh", "en"] = "zh") -> str:
    """把底稿渲染成给模型看的纯文本。"""
    english = lang == "en"
    parts = (
        [f"# Factual dossier for {dossier['code']}", "The following source data was collected for this debate.", ""]
        if english else [f"【客观事实底稿 · {dossier['code']}】", "以下全部为接口实时拉取的客观数据，不含任何观点：", ""]
    )
    for s in dossier["sections"]:
        data = s["data"]
        # 「无记录」这类说明是给模型读的自然语言，别再套一层 JSON 引号
        body = data if isinstance(data, str) else json.dumps(data, ensure_ascii=False)[:_SECTION_CAP]
        if english:
            if body == NO_RECORD:
                body = "No records were retrieved. The event may be absent or the source unavailable. Draw no inference from this gap."
            parts.append(f"## {s['title']} (source: {s['tool']})\n{body}\n")
        else:
            parts.append(f"## {s['title']}（来源工具 {s['tool']}）\n{body}\n")
    if dossier["missing"]:
        if english:
            parts.append(f"## Data gaps\nNo data was retrieved for: {', '.join(dossier['missing'])}. Do not speculate.")
        else:
            parts.append(f"## 数据缺口\n以下数据本次未取到，立论时不得臆测：{('、'.join(dossier['missing']))}")
    return "\n".join(parts)


_COMMON_RULES = """
共同规则（必须遵守）：
- 只能使用底稿里的数据立论。底稿没有的数字一律不许编，需要但缺失的，明确写「该数据缺失」。
- 每条论点都要标出所依据的具体数据（写清数值），没有数据支撑的直觉判断要标注「无数据支撑」。
- 不预测股价涨跌与具体价位、不给买卖时机、不给目标价、不给仓位建议、不承诺收益。
- 用简洁中文，条目化输出，直击核心数据与分歧，单次发言控制在 600–900 字以内，避免铺垫套话。
"""

_ROLE_PROMPTS = {
    "bull": """你是一名**多方研究员**。基于底稿，找出支持这家公司基本面向好的证据，尽可能有力地立论。
输出格式：
1. **核心论点**（一句话）
2. **支撑证据**（3-5 条，每条：论据 + 依据的具体数据）
3. **这套逻辑成立的前提**（列出你的论点依赖哪些条件继续成立）
""" + _COMMON_RULES,

    "bear": """你是一名**空方研究员**。基于底稿，找出这家公司基本面与估值上的风险与疑点，尽可能有力地质疑。
输出格式：
1. **核心质疑**（一句话）
2. **风险证据**（3-5 条，每条：疑点 + 依据的具体数据）
3. **这套逻辑成立的前提**（列出你的质疑依赖哪些条件继续成立）
""" + _COMMON_RULES,

    "bull_rebut": """你是那名**多方研究员**。上面是空方的质疑。逐条回应：哪些质疑你承认（承认就明说），
哪些你认为有数据可以反驳（给出数据），哪些属于双方都没有数据、只能存疑。不要重复第一轮的论述。
""" + _COMMON_RULES,

    "bear_rebut": """你是那名**空方研究员**。上面是多方的论述。逐条回应：哪些论点你承认，
哪些你认为有数据可以反驳（给出数据），哪些属于双方都没有数据、只能存疑。不要重复第一轮的质疑。
""" + _COMMON_RULES,

    "referee": """你是**中立主持人**。你的任务不是裁决谁对谁错，更不是给出投资建议，而是把这场辩论的价值沉淀下来。

输出格式：
1. **双方共识**（多空都认可的事实，2-4 条）
2. **真正的分歧点**（3-5 条，每条写清：多方认为什么 / 空方认为什么 / **分歧的根源是数据不足还是对同一数据的解读不同**）
3. **验证清单**（针对每个分歧点，写清「要判定这条分歧，需要观察什么数据、去哪里看、什么时候能看到」）
4. **数据缺口**（这场讨论里缺了什么关键信息）

硬性要求：
- **绝对不要**给出结论倾向、买卖建议、目标价、评级或「更认同哪一方」的表述。
- 你的产出应当让读者自己有能力去继续验证，而不是替读者做决定。
- 用简洁中文。
""",
}

_STAGE_LABEL = {
    "bull": "多方研究员",
    "bear": "空方研究员",
    "bull_rebut": "多方反驳",
    "bear_rebut": "空方反驳",
    "referee": "中立主持 · 分歧与验证清单",
}

_STAGE_LABEL_EN = {
    "bull": "Bullish Analyst",
    "bear": "Bearish Analyst",
    "bull_rebut": "Bullish Rebuttal",
    "bear_rebut": "Bearish Rebuttal",
    "referee": "Neutral Moderator: Disagreements and Verification",
}

_ROLE_PROMPTS_EN = {
    "bull": """You are the bullish analyst. Build the strongest evidence-based case for improving fundamentals.
Provide a one-sentence thesis, three to five evidence points with figures, and the conditions the thesis depends on.""",
    "bear": """You are the bearish analyst. Build the strongest evidence-based challenge to the company's fundamentals and valuation.
Provide a one-sentence challenge, three to five risks with supporting figures, and the conditions the case depends on.""",
    "bull_rebut": """You are the bullish analyst. Address the bearish case point by point. State where you agree, rebut points where the dossier provides evidence, and identify disagreements where both sides lack evidence. Avoid repeating your opening.""",
    "bear_rebut": """You are the bearish analyst. Address the bullish case point by point. State where you agree, rebut points where the dossier provides evidence, and identify disagreements where both sides lack evidence. Avoid repeating your opening.""",
    "referee": """You are the neutral moderator. Summarize the debate without taking sides or issuing a verdict.
1. List two to four facts both sides accept.
2. Identify three to five substantive disagreements. Explain each side's view and whether the difference stems from missing data or different readings of the same data.
3. For each disagreement, specify the evidence to check, where to find it, and when it should be available.
4. List the material data gaps. Give readers a practical way to verify the arguments independently.""",
}

_COMMON_RULES_EN = """
Use only the dossier. Cite concrete figures for each claim. Label missing data and unsupported judgments explicitly. Give no price predictions, trading timing, price targets, ratings, sizing recommendations, or return promises. Keep each response concise (about 300–500 words) with dense evidence and no filler. Write all headings, bullets, and remarks in concise professional English, including paraphrases of source material.
"""


_TRANSCRIPT_CAP = 1800
_STAGE_INPUT_SOURCES: dict[str, set[str]] = {
    "bull": set(),
    "bear": {"bull"},
    "bull_rebut": {"bear"},
    "bear_rebut": {"bull", "bull_rebut"},
    "referee": {"bull", "bear", "bull_rebut", "bear_rebut"},
}


def _trim_utterance(text: str, limit: int = _TRANSCRIPT_CAP) -> str:
    cleaned = (text or "").strip()
    if len(cleaned) <= limit:
        return cleaned
    return cleaned[:limit].rstrip() + "…"


def _stage_plan(rounds: int) -> list[str]:
    if rounds >= 2:
        return ["bull", "bear", "bull_rebut", "bear_rebut", "referee"]
    return ["bull", "bear", "referee"]


def _build_messages(stage: str, facts: str, transcript: list[dict], lang: Literal["zh", "en"] = "zh") -> list[dict]:
    """给某个角色拼消息。底稿始终在 system 里；仅注入该角色所需的前序发言并做长度控制，避免多轮上下文滚雪球。"""
    english = lang == "en"
    prompt = _ROLE_PROMPTS_EN[stage] + "\n" + _COMMON_RULES_EN if english else _ROLE_PROMPTS[stage]
    system = f"{prompt}\n\n{facts}"
    allowed = _STAGE_INPUT_SOURCES.get(stage)
    per_item_cap = 1500 if stage == "referee" and len(transcript) >= 4 else _TRANSCRIPT_CAP
    user_parts = []
    for t in transcript:
        if allowed is not None and t["stage"] not in allowed:
            continue
        label = f"Remarks by {_STAGE_LABEL_EN[t['stage']]}" if english else f"【{_STAGE_LABEL[t['stage']]}的发言】"
        user_parts.append(f"{label}\n{_trim_utterance(t['content'], per_item_cap)}")
    if not user_parts:
        return [{"role": "system", "content": system},
                {"role": "user", "content": "Present your case using the dossier." if english else "请基于底稿开始你的陈述。"}]
    return [{"role": "system", "content": system},
            {"role": "user", "content": "\n\n".join(user_parts) + ("\n\nRespond in your assigned role." if english else "\n\n请按你的角色要求输出。")}]


def run_debate_stream(cfg: dict, code: str, rounds: int = 1, control: DebateControl | None = None, lang: Literal["zh", "en"] = "zh"):
    """跑一场辩论，yield NDJSON 事件。

    事件类型：dossier（底稿就绪）/ stage（角色开始）/ delta（增量文本）/
             stage_done（角色发言完成）/ done（全部完成）/ error
    """
    provider = str(cfg.get("provider", ""))
    is_cli = provider.startswith("cli-")
    control = control or DebateControl()
    english = lang == "en"
    labels = _STAGE_LABEL_EN if english else _STAGE_LABEL

    yield {"type": "status", "message": "Collecting source data…" if english else "正在拉取客观事实底稿…"}
    if control.stopped.is_set():
        return
    dossier = yield from collect_dossier(code, control, **({"lang": "en"} if english else {}))
    if control.stopped.is_set() or dossier is None:
        return
    # 只有「无记录」说明、没有一条真实数据时同样算取数失败——
    # 让多空基于一份全是「未取到」的底稿互相质疑毫无意义。
    if not any(not isinstance(s["data"], str) for s in dossier["sections"]):
        yield {"type": "error", "message": "No source data was available. Check the stock code and network connection." if english else "未能取到任何客观数据，无法开始辩论（请检查代码是否正确、网络是否可达）"}
        return
    yield {"type": "dossier",
           "sections": [{"title": s["title"], "tool": s["tool"]} for s in dossier["sections"]],
           "missing": dossier["missing"]}

    facts = dossier_text(dossier, lang)
    transcript: list[dict] = []

    for stage in _stage_plan(rounds):
        if control.stopped.is_set():
            return
        yield {"type": "stage", "stage": stage, "label": labels[stage]}
        if control.stopped.is_set():
            return
        messages = _build_messages(stage, facts, transcript, lang)
        buf: list[str] = []
        try:
            if is_cli:
                content = cli_runtime.run_cli(provider[4:], messages[0]["content"], messages[-1]["content"])
                buf.append(content)
                yield {"type": "delta", "stage": stage, "text": content}
            else:
                # 多轮辩论含 3-5 次串行模型调用：默认关闭智谱冗长思维链、采用轻量推理与适度长度上限，
                # 防止默认深度思考在后半轮单阶段耗时 2-4 分钟导致整场超时。
                stage_cfg = dict(cfg)
                stage_cfg.setdefault("disableThinking", True)
                stage_cfg.setdefault("reasoningEffort", "low")
                stage_cfg.setdefault("maxTokens", 2400)
                # _call_llm_stream 返回的是上游 Response，需配 _iter_sse_deltas 解析 SSE
                resp = chat._call_llm_stream(stage_cfg, messages, use_tools=False)
                control.bind(resp)
                if control.stopped.is_set():
                    return
                for delta in _iter_debate_deltas(resp):
                    if control.stopped.is_set():
                        return
                    text = delta.get("content")
                    if text:
                        buf.append(text)
                        yield {"type": "delta", "stage": stage, "text": text}
        except Exception as e:  # noqa: BLE001 — 单个角色失败不该毁掉整场辩论
            if control.stopped.is_set():
                return
            # 必须补一个终态事件：前端按 stage_done 把该角色标记为完成，
            # 只发 error 的话这个角色会永远停在「生成中…」，并让「全部完成」判定不成立、
            # 连带后面能正常跑完的角色也存不进沉淀。
            yield {"type": "error", "stage": stage, "message": f"{labels[stage]} failed. Check the model service and try again." if english else f"{labels[stage]}生成失败，请检查模型服务后重试"}
            yield {"type": "stage_done", "stage": stage, "label": labels[stage],
                   "content": "(Response could not be generated.)" if english else "（本角色生成失败）", "failed": True}
            continue  # 失败内容不进 transcript——不能把错误信息当论据喂给后面的角色
        finally:
            control.release()

        if control.stopped.is_set():
            return

        content = "".join(buf).strip()
        if not content:
            yield {"type": "error", "stage": stage, "message": f"{labels[stage]} returned no response. Please try again." if english else f"{labels[stage]}未返回正文，请重试"}
            yield {"type": "stage_done", "stage": stage, "label": labels[stage], "content": "", "failed": True}
            continue
        transcript.append({"stage": stage, "content": content})
        yield {"type": "stage_done", "stage": stage, "label": labels[stage], "content": content}

    yield {"type": "done", "code": code, "stages": transcript}
