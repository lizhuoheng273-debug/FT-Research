"""按页面默认范围与用户问题组合研究提示词。"""

from __future__ import annotations

import re
from typing import Literal


AnalysisScope = Literal["general", "market", "index", "sector", "stock"]

COMMON_RULES = """【共同研究规则】
- 客观数据优先：需要行情、财务、资金、板块或事件数据时先调用工具，不得编造数字或用观点代替事实。
- 明确区分事实、推断与待验证条件；工具缺失、上游不可用或样本不足时必须标注“数据缺口”。
- 技术位置、支撑压力、均线和量能只用于描述状态与验证条件，不提供买卖、仓位、止损、目标价、评级或收益承诺。
- 用户明确提到的研究对象优先于页面默认范围；简单事实直接回答，单点问题只展开相关模块，全面分析才使用完整框架。
"""

SCOPE_FRAMEWORKS: dict[AnalysisScope, str] = {
    "general": """【通用信息分析】
直接围绕用户问题给出可核查的核心事实、关键数字与来源出处（多机构预测或多项数据优先用紧凑表格对比）；只在用户明确追问时再补充简短原因或影响，不要强行套用市场、板块或个股完整框架，也不要罗列空泛的教科书式风险套话。""",
    "market": """【市场复盘框架】
完整复盘依次覆盖：指数整体结构；成交量与关键位置；市场宽度和短线情绪；板块轮动与资金扩散；龙头、中军、补涨和跟风结构；全球市场映射；多情景验证、失效条件与数据缺口。""",
    "index": """【指数研究框架】
完整分析依次覆盖：周期趋势与 K 线结构；EMA/均线、量能、波动与关键位置；市场宽度与板块贡献；海外及宏观映射；待验证条件、失效条件与数据缺口。""",
    "sector": """【板块研究框架】
完整分析依次覆盖：板块相对强弱与历史量价；资金流入、扩散和持续性；龙头、中军、补涨结构；产业景气、业绩和事件驱动；上涨、回落、震荡情景及证伪条件；数据缺口。""",
    "stock": """【个股融合研究框架】
完整分析依次覆盖：结论与关键数据；估值、财报质量与行业景气；资金、筹码与机构行为；大盘—板块—个股联动；K 线、EMA/均线、成交量与关键位置；催化、风险、情景验证与失效条件；数据缺口。""",
}

_COMMON_RULES_EN = """Research rules
- Prioritize objective data. Use tools for required market, financial, flow, sector, or event data. Never invent figures or substitute opinion for fact.
- Distinguish facts, inferences, and conditions to verify. Identify data gaps when tools are unavailable or the sample is insufficient.
- Use technical levels, support and resistance, moving averages, and volume only to describe market conditions and what would validate them. Give no trading, sizing, stop-loss, price-target, rating, or return guidance.
- The user's explicit subject takes priority over the page's default scope. Answer simple factual questions directly, cover only relevant areas for focused questions, and reserve the full framework for comprehensive analysis.
"""

_SCOPE_FRAMEWORKS_EN = {
    "general": "General research: lead with verifiable facts, figures, and sources. Use a compact table for multiple forecasts or data points. Explain causes or effects briefly when requested. Avoid irrelevant frameworks and generic risk commentary.",
    "market": "Market review: cover overall index performance, volume and key levels, breadth and short-term sentiment, sector rotation and flow participation, leading names, bellwethers and laggards, global market links, scenario checks, invalidation conditions, and data gaps.",
    "index": "Index research: cover trends across time horizons and chart structure, EMAs and moving averages, volume, volatility and key levels, breadth and sector contributions, global and macro links, verification and invalidation conditions, and data gaps.",
    "sector": "Sector research: cover relative strength and price-volume history, inflows, breadth and persistence, leaders, bellwethers and laggards, industry conditions, earnings and catalysts, scenarios for advances, declines or consolidation, invalidation conditions, and data gaps.",
    "stock": "Stock research: cover key findings and figures, valuation, earnings quality and industry conditions, flows, ownership positioning and institutional activity, market-sector-stock links, chart structure, EMAs and moving averages, volume and key levels, catalysts, risks, scenario checks, invalidation conditions, and data gaps.",
}

_EN_SCOPES = {
    "stock": re.compile(r"\b(?:stock|company fundamentals|equity)\b", re.I),
    "sector": re.compile(r"\b(?:sector|industry|supply chain)\b", re.I),
    "index": re.compile(r"\b(?:index|nasdaq|s&p\s*500|dow jones|csi\s*300)\b", re.I),
    "market": re.compile(r"\b(?:market review|market sentiment|market breadth|a-share market)\b", re.I),
}
_EN_FULL = re.compile(
    r"\b(?:comprehensive|full|in-depth|complete|systematic)\s+"
    r"(?:(?:market|sector|industry|index|stock|equity)\s+)?(?:analysis|review)\b",
    re.I,
)
_EN_FACT = re.compile(r"^(?:what (?:is|was|are|were)|how (?:many|much)|when (?:is|was|will))\b", re.I)

_STOCK_RE = re.compile(r"(?:个股|这只股票|该股|股票|公司基本面)")
_SIX_DIGIT_RE = re.compile(r"\b\d{6}\b")
_SECTOR_RE = re.compile(r"(?:板块|行业|赛道|产业链)")
_INDEX_RE = re.compile(r"(?:指数|上证|深证|创业板|沪深\s*300|科创\s*50|纳指|标普|道指)")
_MARKET_RE = re.compile(r"(?:大盘|盘面|市场情绪|今日\s*A\s*股|A\s*股市场|市场复盘)", re.IGNORECASE)
_FULL_RE = re.compile(r"(?:全面分析|综合分析|完整分析|深度分析|系统分析|复盘)")
_FACT_RE = re.compile(
    r"(?:现价|价格|市值|代码).{0,8}(?:多少|是什么|查询|几)|"
    r"(?:多少|查询).{0,8}(?:现价|价格|市值)|"
    r"(?:加息|降息|利率|通胀|CPI|PCE|GDP|非农|概率|峰值|目标区间|预测|预期).{0,12}(?:多少|几次|几码|几bp|多高|何时|什么时候)|"
    r"(?:多少|几次|几bp).{0,8}(?:加息|降息|利率)",
    re.IGNORECASE,
)


def latest_question(messages: list[dict] | None) -> str:
    for message in reversed(messages or []):
        if message.get("role") == "user" and message.get("content"):
            return str(message["content"]).strip()
    return ""


def resolve_scope(default_scope: AnalysisScope, question: str) -> AnalysisScope:
    """明确对象覆盖页面默认值；多个对象同时出现时优先更具体的对象。"""
    if _STOCK_RE.search(question):
        return "stock"
    if default_scope in {"general", "stock"} and _SIX_DIGIT_RE.search(question):
        return "stock"
    if _SECTOR_RE.search(question):
        return "sector"
    if _INDEX_RE.search(question):
        return "index"
    if _MARKET_RE.search(question):
        return "market"
    return default_scope


def resolve_answer_mode(question: str) -> Literal["fact", "focused", "full"]:
    if _FULL_RE.search(question):
        return "full"
    if len(question) <= 40 and _FACT_RE.search(question):
        return "fact"
    return "focused"


def build_guidance(default_scope: AnalysisScope, messages: list[dict] | None = None, lang: Literal["zh", "en"] = "zh") -> str:
    question = latest_question(messages)
    scope = resolve_scope(default_scope, question)
    mode = resolve_answer_mode(question)
    if lang == "en":
        if scope == default_scope:
            scope = next((name for name, pattern in _EN_SCOPES.items() if pattern.search(question)), scope)
        if _EN_FULL.search(question):
            mode = "full"
        elif mode == "focused" and len(question) <= 100 and _EN_FACT.search(question):
            mode = "fact"
        rule = {
            "fact": "Answer the factual question directly with the key figures or a comparison table. Include only necessary dates and sources.",
            "focused": "Cover only the relevant research areas and ignore unrelated page context.",
            "full": "Use the framework for the resolved scope. Lead with objective findings, then evidence, conflicts, risks, and data gaps.",
        }[mode]
        return (f"{_COMMON_RULES_EN}\nPage scope: {default_scope}. Resolved scope: {scope}. Answer mode: {mode}.\n"
                f"{rule}\n\n{_SCOPE_FRAMEWORKS_EN[scope]}")
    mode_label = {"fact": "事实简答", "focused": "聚焦回答", "full": "完整分析"}[mode]
    if mode == "fact":
        mode_rule = "直接回答事实（一句核心结论 + 关键数字或机构对比表）；只补充必要的数据时间和来源，严禁展开完整研究框架或凑字数套话。"
    elif mode == "focused":
        mode_rule = "只展开与问题直接相关的模块；不要为了形式完整而罗列无关维度，也不要引用与问题无关的页面背景。"
    else:
        mode_rule = "使用实际范围对应的完整框架；先给客观结论，再列依据、冲突、风险与数据缺口。"
    return (
        f"{COMMON_RULES}\n【本次路由】页面默认范围：{default_scope}；实际范围：{scope}；回答模式：{mode_label}。\n"
        f"{mode_rule}\n\n{SCOPE_FRAMEWORKS[scope]}"
    )
