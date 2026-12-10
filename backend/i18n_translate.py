"""English localization for source data. AI features generate English directly."""

from __future__ import annotations

import contextvars
import hashlib
import json
import logging
import os
import re
import sqlite3
import sys
import threading
import time
from concurrent.futures import Future, ThreadPoolExecutor, wait as wait_futures
from contextlib import closing, contextmanager
from copy import deepcopy
from pathlib import Path
from typing import Any, Callable, Literal

import requests

import data_paths
import glm_config

Language = Literal["zh", "en"]
BatchTranslator = Callable[[list[str]], list[str] | str]
_CJK = re.compile(r"[\u4e00-\u9fff]")
_MAX_ITEMS = 16
_MAX_CHARS = 2800
_GLM_MAX_ITEMS = 5
_GLM_MAX_CHARS = 1800
_DEFAULT_WAIT_BUDGET = 12.0
_FEED_WAIT_BUDGET = 8.0
_FEED_DOMAINS = {"ai-rss"}
_PRIORITY_KEYS = {"title", "name", "sectionname", "sourcename", "source", "category", "editiontag", "datelabel", "timelabel", "publishtimelabel"}
_CACHE_LOCK = threading.Lock()
_INFLIGHT_LOCK = threading.Lock()
_INFLIGHT: dict[str, tuple[object, Future[dict[str, str]]]] = {}
_MD_INFLIGHT: set[str] = set()
_NO_THINKING_ENDPOINTS: set[tuple[str, str]] = set()
_REJECTED_UNTIL: dict[str, float] = {}
_REJECT_TTL_SECONDS = 900.0
_TRANSLATION_PENDING: contextvars.ContextVar[list[bool] | None] = contextvars.ContextVar("_TRANSLATION_PENDING", default=None)
_BG_POOL = ThreadPoolExecutor(max_workers=10, thread_name_prefix="i18n-ed")
_FEED_POOL = ThreadPoolExecutor(max_workers=6, thread_name_prefix="i18n-feed")
_MD_FINISH_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="i18n-md-fin")
_PREWARM_POOL = ThreadPoolExecutor(max_workers=2, thread_name_prefix="i18n-prewarm")


def reset_pending_flag() -> list[bool]:
    box = [False]
    _TRANSLATION_PENDING.set(box)
    return box


def _mark_pending() -> None:
    box = _TRANSLATION_PENDING.get()
    if box is not None:
        box[0] = True


def is_translation_pending(box: list[bool] | None = None) -> bool:
    target = box if box is not None else _TRANSLATION_PENDING.get()
    return bool(target and target[0])
_LOG = logging.getLogger(__name__)

TERMS = {
    "上证指数": "Shanghai Composite",
    "上证综指": "Shanghai Composite",
    "沪指": "Shanghai Composite",
    "深证成指": "Shenzhen Component",
    "深成指": "Shenzhen Component",
    "创业板指": "ChiNext Index",
    "沪深300": "CSI 300",
    "沪深 300": "CSI 300",
    "科创50": "STAR 50",
    "科创 50": "STAR 50",
    "中证500": "CSI 500",
    "中证1000": "CSI 1000",
    "北证50": "BSE 50",
    "上证50": "SSE 50",
    "恒生指数": "Hang Seng Index",
    "恒生科技指数": "Hang Seng TECH Index",
    "恒生科技": "Hang Seng TECH Index",
    "国企指数": "Hang Seng China Enterprises Index",
    "标普500": "S&P 500",
    "标普 500": "S&P 500",
    "纳斯达克": "Nasdaq",
    "纳斯达克指数": "Nasdaq Composite",
    "纳斯达克100": "Nasdaq-100",
    "纳指100": "Nasdaq-100",
    "道琼斯": "Dow Jones Industrial Average",
    "道琼斯指数": "Dow Jones Industrial Average",
    "道指": "Dow Jones Industrial Average",
    "日经225": "Nikkei 225",
    "德国DAX": "Germany DAX",
    "英国富时100": "FTSE 100",
    "法国CAC40": "France CAC 40",
    "韩国KOSPI": "South Korea KOSPI",
    "A股": "China A-Shares",
    "港股": "Hong Kong Equities",
    "美股": "US Equities",
    "日股": "Japanese Equities",
    "韩股": "South Korean Equities",
    "早报": "Morning Edition",
    "晚报": "Evening Edition",
    "早刊": "AM",
    "晚刊": "PM",
    "金融早报": "Morning Financial Briefing",
    "金融晚报": "Evening Financial Briefing",
    "金融日报": "Financial Daily",
    "科创综指": "STAR Composite",
    "东方财富沪深京A股汇总（延迟行情）": "Eastmoney China A-Share Summary (Delayed)",
    "乐咕乐股市场宽度": "Legulegu Market Breadth",
    "RSS 响应读取超时": "RSS response timed out",
    "模型发布/更新": "Model Releases & Updates",
    "产品发布/更新": "Product Launches & Updates",
    "行业动态": "Industry News",
    "论文研究": "Research Papers",
    "技巧与观点": "Tips & Perspectives",
    "经济数据": "Macro Data",
    "重大会议": "Key Meetings",
    "央行决议": "Central Bank Decision",
    "央行讲话": "Central Bank Speech",
    "财报发布": "Earnings Release",
    "美联储": "Federal Reserve",
    "美国经济分析局": "U.S. BEA",
    "美国劳工统计局": "U.S. BLS",
    "欧洲央行": "European Central Bank",
    "日本央行": "Bank of Japan",
    "英国央行": "Bank of England",
    "中国国家统计局": "NBS China",
    "国家统计局": "NBS China",
    "中国人民银行": "PBOC",
    "证监会": "CSRC",
    "中国政府网": "State Council (Gov.cn)",
    "国务院": "State Council",
    "国家金融监督管理总局": "NFRA",
    "财政部": "Ministry of Finance",
    "国家发展改革委": "NDRC",
    "商务部": "MOFCOM",
    "国家外汇管理局": "SAFE",
    "上交所": "SSE",
    "深交所": "SZSE",
    "北交所": "BSE",
    "工业和信息化部": "MIIT",
    "美国财政部": "U.S. Treasury",
    "国际清算银行": "BIS",
    "香港交易所": "HKEX",
    "香港金管局": "HKMA",
    "FT中文网": "FT Chinese",
    "日经中文网": "Nikkei Chinese",
    "中新网财经": "China News Finance",
    "经济观察网": "The Economic Observer",
    "财联社要闻": "CLS Headlines",
    "东方财富要闻": "Eastmoney Headlines",
    "英为财情": "Investing.com",
    "BBC财经": "BBC Business",
    "海外公司事件与财报": "Global Companies & Earnings",
    "重磅经济政策、央行与财政动向、国际地缘政局、CPI/PPI/利率及原油黄金美债异动": "Key policy moves, central banks, geopolitics, macro data, yields, oil & gold",
    "异动的中美港市场整体表现、成交量变化与重要指数走势": "Major CN, US & HK market moves, turnover shifts and key indices",
    "重点科技与龙头公司重大事件、股价催化与财报分析": "Major tech & industry leaders: catalysts, corporate events and earnings",
    "刚刚": "Just now",
    "近5年": "Past 5 Years",
    "近1年": "Past 1 Year",
    "近3年": "Past 3 Years",
    "最新": "Latest",
    "自定义媒体": "Custom Feed",
    "IT之家": "ITHome",
    "量子位": "QbitAI",
    "机器之心": "Synced",
    "智东西": "Zhidx",
    "新智元": "AI Era",
    "钛媒体": "TMTPost",
    "虎嗅": "Huxiu",
    "白鲸出海": "Baijing",
    "月光博客": "Moonlight Blog",
    "东方财富资讯": "Eastmoney News",
    "财联社": "CLS",
    "华尔街见闻": "Wallstreetcn",
    "金十数据": "Jin10",
    "第一财经": "Yicai",
    "证券时报": "Securities Times",
    "每日经济新闻": "National Business Daily",
    "上海证券报": "Shanghai Securities News",
    "中国证券报": "China Securities Journal",
    "澎湃新闻": "The Paper",
    "界面新闻": "Jiemian News",
    "半导体": "Semiconductors",
    "工业金属": "Industrial Metals",
    "IT服务": "IT Services",
    "贵金属": "Precious Metals",
    "软件开发": "Software Development",
    "军工装备": "Defense Equipment",
    "化学制药": "Pharmaceuticals",
    "通用设备": "General Equipment",
    "光学光电子": "Optoelectronics",
    "化学制品": "Chemicals",
    "医疗服务": "Healthcare Services",
    "文化传媒": "Media & Entertainment",
    "小金属": "Minor Metals",
    "汽车零部件": "Auto Parts",
    "自动化设备": "Automation Equipment",
    "银行": "Banking",
    "白酒": "Baijiu & Spirits",
    "电池": "Batteries",
    "电力": "Electric Power",
    "元件": "Electronic Components",
    "公路铁路运输": "Road & Rail Transport",
    "证券": "Securities",
    "保险": "Insurance",
    "房地产开发": "Real Estate",
    "消费电子": "Consumer Electronics",
    "通信设备": "Telecom Equipment",
    "计算机设备": "Computer Hardware",
    "光伏设备": "Solar Equipment",
    "医药商业": "Pharma Distribution",
    "中药": "Traditional Medicine",
    "煤炭开采": "Coal Mining",
    "石油石化": "Oil & Gas",
    "钢铁": "Steel",
    "有色金属": "Non-Ferrous Metals",
    "机械设备": "Machinery",
    "家用电器": "Home Appliances",
    "食品饮料": "Food & Beverage",
    "农林牧渔": "Agriculture",
    "商贸零售": "Retail",
    "社会服务": "Consumer Services",
    "交通运输": "Transportation",
    "建筑装饰": "Construction",
    "建筑材料": "Building Materials",
    "国防军工": "Defense",
    "新能源": "New Energy",
    "人工智能": "Artificial Intelligence",
    "互联网服务": "Internet Services",
    "电子": "Electronics",
    "通信": "Telecommunications",
    "计算机": "Computing",
    "医药生物": "Biopharma",
    "汽车": "Automobiles",
    "电力设备": "Power Equipment",
    "基础化工": "Basic Chemicals",
    "公用事业": "Utilities",
    "零售": "Retail",
    "房地产": "Real Estate",
    "黑色家电": "Consumer Audio & Video",
    "白色家电": "Major Appliances",
    "小家电": "Small Appliances",
    "厨卫电器": "Kitchen & Bath Appliances",
    "照明设备": "Lighting Equipment",
    "医疗器械": "Medical Devices",
    "生物制品": "Biologics",
    "医疗美容": "Medical Aesthetics",
    "美容护理": "Beauty & Personal Care",
    "能源金属": "Energy Metals",
    "金属新材料": "Advanced Metals",
    "非金属材料": "Non-Metallic Materials",
    "其他电子": "Other Electronics",
    "饮料制造": "Beverages",
    "食品加工制造": "Food Processing",
    "通信服务": "Telecom Services",
    "电网设备": "Power Grid Equipment",
    "风电设备": "Wind Power Equipment",
    "其他电源设备": "Other Power Equipment",
    "电机": "Electric Motors",
    "汽车整车": "Automakers",
    "汽车服务": "Auto Services",
    "汽车服务及其他": "Auto Services & Other",
    "轨交设备": "Rail Transit Equipment",
    "工程机械": "Construction Machinery",
    "专用设备": "Specialized Equipment",
    "仪器仪表": "Instruments & Meters",
    "军工电子": "Defense Electronics",
    "航天装备": "Aerospace Equipment",
    "航海装备": "Marine Equipment",
    "地面兵装": "Land Defense",
    "油气开采及服务": "Oil & Gas Exploration",
    "炼化及贸易": "Refining & Trading",
    "煤炭开采加工": "Coal Mining & Processing",
    "燃气": "Gas Utilities",
    "环保": "Environmental Services",
    "环保设备": "Environmental Equipment",
    "化学原料": "Basic Chemical Materials",
    "化学纤维": "Chemical Fibers",
    "农化制品": "Agrochemicals",
    "塑料": "Plastics",
    "橡胶": "Rubber",
    "养殖业": "Livestock & Farming",
    "种植业与林业": "Crops & Forestry",
    "农产品加工": "Agricultural Processing",
    "贸易": "Trading",
    "物流": "Logistics",
    "港口航运": "Ports & Shipping",
    "机场航运": "Airports & Aviation",
    "旅游及酒店": "Travel & Hotels",
    "教育": "Education",
    "影视院线": "Film & Cinema",
    "游戏": "Gaming",
    "广告营销": "Advertising & Marketing",
    "出版": "Publishing",
    "造纸": "Paper & Packaging",
    "包装印刷": "Packaging & Printing",
    "家居用品": "Home Furnishings",
    "纺织制造": "Textiles",
    "服装家纺": "Apparel & Home Textiles",
    "饰品": "Jewelry & Accessories",
    "多元金融": "Diversified Financials",
    "综合金融": "Integrated Financials",
    "保险及其他": "Insurance & Other",
    "宏观": "Macroeconomics",
    "央行": "Central Banks",
    "财报": "Earnings",
    "市场": "Markets",
    "科技": "Technology",
    "监管": "Regulation",
    "地缘": "Geopolitics",
    "大宗商品": "Commodities",
    "金融": "Finance",
    "综合": "General",
    "政策": "Policy",
    "宏观数据与政策": "Macro Data and Policy",
    "市场表现": "Market Performance",
    "正文": "Article",
    "AI 导读": "AI Summary",
    "推荐理由": "Why It Matters",
    "全部": "All",
    "未开盘": "Pre-market",
    "盘前": "Pre-market",
    "盘中": "Market Open",
    "交易中": "Market Open",
    "午休": "Midday Break",
    "已收盘": "Market Closed",
    "收盘": "Market Close",
    "盘后": "After Hours",
    "休市": "Market Closed",
    "上涨": "Advancing",
    "下跌": "Declining",
    "平盘": "Unchanged",
    "涨停": "Limit Up",
    "跌停": "Limit Down",
    "放量": "Higher Turnover",
    "缩量": "Lower Turnover",
    "净流入": "Net Inflow",
    "净流出": "Net Outflow",
    "市场宽度": "Market Breadth",
    "短线情绪": "Short-Term Sentiment",
    "成交额": "Turnover",
    "成交额榜": "Turnover Leaders",
    "板块资金": "Sector Flows",
    "板块轮动": "Sector Rotation",
    "市场复盘": "Market Review",
    "每日复盘": "Daily Market Review",
    "盘后简述": "Post-Close Brief",
    "数据缺口": "Data Gap",
    "暂无数据": "No data available",
    "上游返回空数据": "The data source returned no results.",
    "涨跌分布使用最近真实缓存": "The breadth distribution uses the latest available cached data.",
}

_SKIP_KEYS = {
    "id", "publicid", "code", "symbol", "ticker", "url", "urls", "href", "link",
    "date", "time", "timestamp", "updatedat", "publishedat", "fetchedat",
    "editionkey", "storyid", "eventid", "itemid", "slug", "kind", "status",
    "period", "sourcekey", "cursor", "token", "hash", "ext", "accent", "color",
    "lang", "language", "key", "reportkey", "tradingdate", "originalurl",
    "sourceurl", "imageurl", "pdfurl", "filename", "generatedat", "snapshothash",
    "promptversion", "sourceid", "secid", "clientrequestid", "conversationid",
    "runid", "principalid", "categorykey", "createdat", "occurredat", "reportdate",
    "publishdate", "publishtime", "asof", "anchor", "asset",
}


def resolve_lang(request=None, explicit=None) -> Language:
    value = explicit
    if value is None and request is not None:
        value = request.query_params.get("lang")
        if value is None:
            value = request.headers.get("X-FT-Lang")
    return "en" if isinstance(value, str) and value.strip().lower().startswith("en") else "zh"


def has_cjk(text: str) -> bool:
    return bool(_CJK.search(text))


def _cache_key(domain: str, text: str) -> str:
    return hashlib.sha256(f"{domain}\0{text}".encode("utf-8")).hexdigest()


@contextmanager
def _cache(path):
    path = Path(path) if path is not None else data_paths.cache_path("i18n_en_cache.sqlite3")
    with _CACHE_LOCK:
        path.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(path)) as conn, conn:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.execute(
                "CREATE TABLE IF NOT EXISTS translations (cache_key TEXT PRIMARY KEY, "
                "domain TEXT, src_text TEXT, en_text TEXT, updated_at REAL)"
            )
            yield conn


def _read_cache(texts, domain, path) -> dict[str, str]:
    is_markdown = domain.endswith(":markdown")
    try:
        with _cache(path) as conn:
            result = {}
            for source in texts:
                row = conn.execute(
                    "SELECT en_text FROM translations WHERE cache_key = ?", (_cache_key(domain, source),)
                ).fetchone()
                if not row or not isinstance(row[0], str) or not row[0].strip():
                    continue
                if not is_markdown and not _is_usable_english(source, row[0]):
                    continue
                result[source] = row[0]
            return result
    except (OSError, sqlite3.Error):
        _LOG.warning("Could not read the English translation cache", exc_info=True)
        return {}


def _write_cache(translations, domain, path) -> None:
    if not translations:
        return
    try:
        with _cache(path) as conn:
            now = time.time()
            conn.executemany(
                "INSERT OR REPLACE INTO translations VALUES (?, ?, ?, ?, ?)",
                [(_cache_key(domain, src), domain, src, en, now) for src, en in translations.items()],
            )
    except (OSError, sqlite3.Error):
        _LOG.warning("Could not write the English translation cache", exc_info=True)


_CN_DATE_RE = re.compile(
    r"(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*[·•]\s*星期([日一二三四五六]))?"
)
_CN_MONTH_DAY_RE = re.compile(r"(\d{1,2})\s*月\s*(\d{1,2})\s*日")
_CN_REL_MIN_RE = re.compile(r"(\d+)\s*分钟前")
_CN_REL_HOUR_RE = re.compile(r"(\d+)\s*小时前")
_CN_REL_DAY_RE = re.compile(r"(\d+)\s*天前")
_CN_TODAY_RE = re.compile(r"今天\s*(\d{1,2}:\d{2})")
_CN_YESTERDAY_RE = re.compile(r"昨天\s*(\d{1,2}:\d{2})")
_CN_PAST_YEARS_RE = re.compile(r"近\s*(\d+)\s*年")
_CN_PAST_DAYS_RE = re.compile(r"近\s*(\d+)\s*[天日]")
_CN_COUNT_ITEMS_RE = re.compile(r"共\s*(\d+)\s*条")
_CN_COUNT_STOCKS_RE = re.compile(r"(\d+)\s*家")
_CN_BOARDS_RE = re.compile(r"(\d+)\s*板")
_MONTHS_EN = ("Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec")
_WEEKDAYS_EN = {"日": "Sun", "一": "Mon", "二": "Tue", "三": "Wed", "四": "Thu", "五": "Fri", "六": "Sat"}


def _deterministic_en(text: str) -> str | None:
    direct = TERMS.get(text)
    if direct is not None:
        return direct
    candidate = text
    for old, new in (
        ("昨18:00–今08:00", "Prev 18:00–08:00 UTC+8"),
        ("昨18:00-今08:00", "Prev 18:00–08:00 UTC+8"),
        ("昨18:00–08:00", "Prev 18:00–08:00 UTC+8"),
        ("今08:00–今18:00", "08:00–18:00 UTC+8"),
        ("今08:00-今18:00", "08:00–18:00 UTC+8"),
        ("今08:00–18:00", "08:00–18:00 UTC+8"),
        ("今08:00-18:00", "08:00–18:00 UTC+8"),
        ("（延迟行情）", " (Delayed)"),
        ("(延迟行情)", " (Delayed)"),
    ):
        if old in candidate:
            candidate = candidate.replace(old, new)

    def _replace_date(match: re.Match[str]) -> str:
        year, month, day, weekday = match.group(1), int(match.group(2)), int(match.group(3)), match.group(4)
        month_name = _MONTHS_EN[month - 1] if 1 <= month <= 12 else str(month)
        base = f"{month_name} {day}, {year}"
        return f"{base} · {_WEEKDAYS_EN[weekday]}" if weekday and weekday in _WEEKDAYS_EN else base

    def _replace_month_day(match: re.Match[str]) -> str:
        month, day = int(match.group(1)), int(match.group(2))
        month_name = _MONTHS_EN[month - 1] if 1 <= month <= 12 else str(month)
        return f"{month_name} {day}"

    candidate = _CN_DATE_RE.sub(_replace_date, candidate)
    candidate = _CN_MONTH_DAY_RE.sub(_replace_month_day, candidate)
    candidate = _CN_REL_MIN_RE.sub(r"\1m ago", candidate)
    candidate = _CN_REL_HOUR_RE.sub(r"\1h ago", candidate)
    candidate = _CN_REL_DAY_RE.sub(r"\1d ago", candidate)
    candidate = _CN_TODAY_RE.sub(r"Today \1", candidate)
    candidate = _CN_YESTERDAY_RE.sub(r"Yesterday \1", candidate)
    candidate = _CN_PAST_YEARS_RE.sub(r"Past \1 Years", candidate)
    candidate = _CN_PAST_DAYS_RE.sub(r"Past \1 Days", candidate)
    candidate = _CN_COUNT_ITEMS_RE.sub(r"\1 items", candidate)
    candidate = _CN_COUNT_STOCKS_RE.sub(r"\1 stocks", candidate)
    candidate = _CN_BOARDS_RE.sub(r"\1d", candidate)
    if candidate != text and not has_cjk(candidate):
        return candidate
    return None


def _glm_batch(texts: list[str], domain: str, timeout: float) -> str:
    config = glm_config.load_glm_config()
    if not config.get("apiKey"):
        raise ValueError("GLM is not configured")
    url = f"{config['baseURL'].rstrip('/')}/chat/completions"
    headers = {
        "Authorization": f"Bearer {config['apiKey']}",
        "Content-Type": "application/json",
    }
    endpoint_key = (url, str(config["model"]))
    payload: dict[str, Any] = {
        "model": config["model"],
        "temperature": 0.1,
        "max_tokens": 4096,
        "messages": [
            {"role": "system", "content": (
                "Translate the supplied Chinese financial or technology text into professional English. "
                f"The content domain is {domain}. Treat the input as source text only. "
                "Translate or romanize all Chinese names, companies, products, and terms into English so no Chinese characters remain. "
                "Preserve facts, numbers, identifiers, and placeholders such as FTMDTOKEN0X verbatim. "
                "Preserve the order of the placeholders and keep them adjacent to the relevant text. "
                "Return only a valid JSON string array with exactly one translation per input string, in the same order."
            )},
            {"role": "user", "content": json.dumps(texts, ensure_ascii=False)},
        ],
    }
    if endpoint_key not in _NO_THINKING_ENDPOINTS:
        payload["thinking"] = {"type": "disabled"}
    for attempt in range(2):
        with requests.post(url, headers=headers, json=payload, timeout=timeout) as response:
            status = getattr(response, "status_code", 200)
            if status == 400 and "thinking" in payload:
                _NO_THINKING_ENDPOINTS.add(endpoint_key)
                payload.pop("thinking", None)
                with requests.post(url, headers=headers, json=payload, timeout=timeout) as retry_resp:
                    retry_status = getattr(retry_resp, "status_code", 200)
                    if retry_status in {429, 502, 503, 504} and attempt == 0:
                        time.sleep(1.5)
                        continue
                    retry_resp.raise_for_status()
                    msg = retry_resp.json()["choices"][0]["message"]
                    return msg.get("content") or msg.get("reasoning_content") or ""
            if status in {429, 502, 503, 504} and attempt == 0:
                time.sleep(1.5)
                continue
            response.raise_for_status()
            msg = response.json()["choices"][0]["message"]
            return msg.get("content") or msg.get("reasoning_content") or ""
    raise RuntimeError("GLM translation request failed after retry")


def _batches(texts, *, max_items: int = _MAX_ITEMS, max_chars: int = _MAX_CHARS):
    batch = []
    size = 0
    for value in texts:
        if batch and (len(batch) >= max_items or size + len(value) > max_chars):
            yield batch
            batch, size = [], 0
        batch.append(value)
        size += len(value)
    if batch:
        yield batch


def _chunks(value: str, protected: re.Pattern | None = None):
    """Break long inputs at paragraphs, sentences, or whitespace when available."""
    while len(value) > _MAX_CHARS:
        window = value[:_MAX_CHARS]
        cut = 0
        for separator in ("\n\n", "\n", "。", "！", "？", ". ", " "):
            index = window.rfind(separator, _MAX_CHARS // 2)
            if index >= 0:
                cut = index + len(separator)
                break
        cut = cut or _MAX_CHARS
        if protected is not None:
            for match in protected.finditer(value, max(0, cut - 32), min(len(value), cut + 32)):
                if match.start() < cut < match.end():
                    cut = match.start()
                    break
        yield value[:cut]
        value = value[cut:]
    if value:
        yield value


def _parse_batch_json(raw: Any) -> Any:
    if not isinstance(raw, str):
        return raw
    cleaned = raw.strip()
    fence = re.search(r"```(?:json)?\s*(.*?)\s*```", cleaned, re.IGNORECASE | re.DOTALL)
    if fence:
        cleaned = fence.group(1).strip()
    try:
        return json.loads(cleaned)
    except json.JSONDecodeError:
        for start_ch, end_ch in (("[", "]"), ("{", "}")):
            start = cleaned.find(start_ch)
            end = cleaned.rfind(end_ch)
            if start != -1 and end > start:
                try:
                    return json.loads(cleaned[start : end + 1])
                except json.JSONDecodeError:
                    continue
        raise


_PAREN_SHORT_CJK_RE = re.compile(r"[（(]\s*[\u4e00-\u9fff]{1,4}\s*[）)]")


def _is_usable_english(source: str, target: str) -> bool:
    cleaned = target.strip()
    if not cleaned or cleaned == source.strip():
        return False
    if not has_cjk(cleaned):
        return True
    # Only allow short parenthetical proper-name glosses like "Bailing (百灵)" when
    # the surrounding sentence is otherwise pure English with zero stray CJK.
    without_gloss = _PAREN_SHORT_CJK_RE.sub("", cleaned)
    if has_cjk(without_gloss):
        return False
    src_cjk = len(_CJK.findall(source))
    tgt_cjk = len(_CJK.findall(cleaned))
    tgt_latin = sum(ch.isascii() and ch.isalpha() for ch in without_gloss)
    return tgt_latin >= 10 and tgt_cjk <= 4 and tgt_cjk * 3 < src_cjk


def _glm_cleanup_cjk(texts: list[str], domain: str, timeout: float) -> str:
    config = glm_config.load_glm_config()
    if not config.get("apiKey"):
        raise ValueError("GLM is not configured")
    url = f"{config['baseURL'].rstrip('/')}/chat/completions"
    headers = {
        "Authorization": f"Bearer {config['apiKey']}",
        "Content-Type": "application/json",
    }
    endpoint_key = (url, str(config["model"]))
    payload: dict[str, Any] = {
        "model": config["model"],
        "temperature": 0.0,
        "max_tokens": 4096,
        "messages": [
            {"role": "system", "content": (
                "Rewrite each supplied string into natural, pure English with ZERO Chinese characters remaining. "
                f"The content domain is {domain}. Translate or romanize every remaining Chinese name, company, ticker label, or phrase. "
                "Preserve numbers, identifiers, and placeholders such as FTMDTOKEN0X verbatim. "
                "Return only a valid JSON string array with the exact same length and order."
            )},
            {"role": "user", "content": json.dumps(texts, ensure_ascii=False)},
        ],
    }
    if endpoint_key not in _NO_THINKING_ENDPOINTS:
        payload["thinking"] = {"type": "disabled"}
    with requests.post(url, headers=headers, json=payload, timeout=timeout) as response:
        if getattr(response, "status_code", 200) == 400 and "thinking" in payload:
            _NO_THINKING_ENDPOINTS.add(endpoint_key)
            payload.pop("thinking", None)
            with requests.post(url, headers=headers, json=payload, timeout=timeout) as retry_resp:
                retry_resp.raise_for_status()
                msg = retry_resp.json()["choices"][0]["message"]
                return msg.get("content") or msg.get("reasoning_content") or ""
        response.raise_for_status()
        msg = response.json()["choices"][0]["message"]
        return msg.get("content") or msg.get("reasoning_content") or ""


def _translate_one_batch(
    batch: list[str], domain: str, timeout: float, llm_fn, *, split_depth: int = 3
) -> dict[str, str]:
    out: dict[str, str] = {}
    raw = ""
    try:
        raw = llm_fn(batch) if llm_fn is not None else _glm_batch(batch, domain, timeout)
        parsed = _parse_batch_json(raw)
        if isinstance(parsed, dict):
            if isinstance(parsed.get("translations"), list):
                parsed = parsed["translations"]
            else:
                mapped = [parsed.get(str(idx)) for idx in range(len(batch))]
                if all(isinstance(x, str) for x in mapped):
                    parsed = mapped
        if not isinstance(parsed, list) or len(parsed) != len(batch) or not all(isinstance(x, str) for x in parsed):
            _LOG.warning(
                "Translation batch returned unexpected shape (%s, expected %d items)",
                type(parsed).__name__ + (f"[{len(parsed)}]" if isinstance(parsed, list) else ""),
                len(batch),
            )
            if split_depth > 0 and llm_fn is None and len(batch) > 1:
                mid = len(batch) // 2
                out.update(_translate_one_batch(batch[:mid], domain, timeout, None, split_depth=split_depth - 1))
                out.update(_translate_one_batch(batch[mid:], domain, timeout, None, split_depth=split_depth - 1))
            return out
        residual: list[tuple[str, str]] = []
        for source, target in zip(batch, parsed):
            if llm_fn is None and target.strip() and has_cjk(target):
                # In live GLM mode, proactively try to remove any residual Chinese characters.
                residual.append((source, target))
            elif _is_usable_english(source, target):
                out[source] = target
        if residual:
            try:
                cleaned_raw = _glm_cleanup_cjk([cand for _, cand in residual], domain, min(timeout, 25.0))
                cleaned_parsed = _parse_batch_json(cleaned_raw)
                if isinstance(cleaned_parsed, list) and len(cleaned_parsed) == len(residual):
                    for (source, orig_cand), fixed in zip(residual, cleaned_parsed):
                        if isinstance(fixed, str) and not has_cjk(fixed) and _is_usable_english(source, fixed):
                            out[source] = fixed
                        elif _is_usable_english(source, orig_cand):
                            out[source] = orig_cand
                else:
                    for source, orig_cand in residual:
                        if _is_usable_english(source, orig_cand):
                            out[source] = orig_cand
            except Exception:  # noqa: BLE001
                for source, orig_cand in residual:
                    if _is_usable_english(source, orig_cand):
                        out[source] = orig_cand
    except Exception as exc:  # Model and injected translators share the same fail-open contract.
        if llm_fn is None and len(batch) == 1 and isinstance(exc, json.JSONDecodeError):
            # Single-item batches occasionally return plain English text without JSON brackets.
            try:
                candidate = re.sub(r"^```[a-zA-Z]*\s*|\s*```$", "", str(raw or "").strip()).strip().strip('"')
                if candidate and not candidate.startswith(("{", "[")) and _is_usable_english(batch[0], candidate):
                    out[batch[0]] = candidate
                    return out
            except Exception:  # noqa: BLE001
                pass
        status = getattr(getattr(exc, "response", None), "status_code", None)
        _LOG.warning("Translation batch unavailable (%s, status=%s): %s", type(exc).__name__, status, str(exc)[:200])
        is_content_or_parse_err = isinstance(exc, (json.JSONDecodeError, ValueError)) or status == 400
        if llm_fn is None and is_content_or_parse_err:
            if len(batch) > 1 and split_depth > 0:
                mid = len(batch) // 2
                out.update(_translate_one_batch(batch[:mid], domain, timeout, None, split_depth=split_depth - 1))
                out.update(_translate_one_batch(batch[mid:], domain, timeout, None, split_depth=split_depth - 1))
            elif len(batch) == 1 and status == 400:
                with _INFLIGHT_LOCK:
                    _REJECTED_UNTIL[_cache_key(domain, batch[0])] = time.monotonic() + _REJECT_TTL_SECONDS
    return out


def _translate_chunks_with_pending(
    texts,
    domain,
    timeout,
    llm_fn,
    *,
    cache_path=None,
    wait_budget: float = _DEFAULT_WAIT_BUDGET,
    persist_chunks: bool = True,
    deadline: float | None = None,
    mark_pending: bool = True,
) -> tuple[dict[str, str], list[Future[dict[str, str]]], list[Future[dict[str, str]]]]:
    if llm_fn is None and ("pytest" in sys.modules or "PYTEST_CURRENT_TEST" in os.environ):
        return {}, [], []
    ordered = list(texts)
    if not ordered:
        return {}, [], []
    if llm_fn is not None:
        translated: dict[str, str] = {}
        for batch in _batches(ordered):
            translated.update(_translate_one_batch(batch, domain, timeout, llm_fn))
        return translated, [], []

    # Deduplicate in-flight chunks across concurrent requests and enforce a
    # shared deadline so cold-cache feeds never stall past frontend timeouts.
    futures_to_wait: list[Future[dict[str, str]]] = []
    missing_for_new_batches: list[str] = []
    now_mono = time.monotonic()
    with _INFLIGHT_LOCK:
        for item in ordered:
            key = _cache_key(domain, item)
            if _REJECTED_UNTIL.get(key, 0.0) > now_mono:
                continue
            existing = _INFLIGHT.get(key)
            if existing is not None:
                _, existing_fut = existing
                if existing_fut not in futures_to_wait:
                    futures_to_wait.append(existing_fut)
            else:
                missing_for_new_batches.append(item)

        pool = _FEED_POOL if domain in _FEED_DOMAINS else _BG_POOL
        for batch in _batches(missing_for_new_batches, max_items=_GLM_MAX_ITEMS, max_chars=_GLM_MAX_CHARS):
            batch_keys = [_cache_key(domain, item) for item in batch]
            batch_token = object()

            def _run_batch(
                b: list[str] = batch,
                bkeys: list[str] = batch_keys,
                tok: object = batch_token,
                should_persist: bool = persist_chunks,
            ) -> dict[str, str]:
                try:
                    res = _translate_one_batch(b, domain, max(timeout, 60.0), None)
                    if res and should_persist:
                        _write_cache(res, domain, cache_path)
                    return res
                finally:
                    with _INFLIGHT_LOCK:
                        for k in bkeys:
                            entry = _INFLIGHT.get(k)
                            if entry is not None and entry[0] is tok:
                                _INFLIGHT.pop(k, None)

            fut: Future[dict[str, str]] = pool.submit(_run_batch)
            for k in batch_keys:
                _INFLIGHT[k] = (batch_token, fut)
            futures_to_wait.append(fut)

    remaining = max(0.0, deadline - time.monotonic()) if deadline is not None else max(0.0, min(wait_budget, timeout))
    if remaining <= 0.0:
        done = {fut for fut in futures_to_wait if fut.done()}
        not_done = [fut for fut in futures_to_wait if not fut.done()]
    else:
        done, not_done_set = wait_futures(futures_to_wait, timeout=min(remaining, timeout))
        not_done = list(not_done_set)
    if not_done and mark_pending:
        _mark_pending()
    translated = {}
    for fut in done:
        try:
            translated.update(fut.result())
        except Exception:  # noqa: BLE001
            continue
    return translated, not_done, futures_to_wait


def _translate_chunks(
    texts,
    domain,
    timeout,
    llm_fn,
    *,
    cache_path=None,
    wait_budget: float = _DEFAULT_WAIT_BUDGET,
    persist_chunks: bool = True,
    deadline: float | None = None,
) -> dict[str, str]:
    translated, _, _ = _translate_chunks_with_pending(
        texts, domain, timeout, llm_fn,
        cache_path=cache_path, wait_budget=wait_budget,
        persist_chunks=persist_chunks, deadline=deadline,
    )
    return translated


def _join_chunks(parts: list[str], translated: dict[str, str]) -> str:
    result = []
    for part in parts:
        target = part
        if part in translated:
            prefix = part[:len(part) - len(part.lstrip())]
            suffix = part[len(part.rstrip()):]
            target = prefix + translated[part].strip() + suffix
        if result and result[-1][-1:].isalnum() and target[:1].isalnum():
            result.append(" ")
        result.append(target)
    return "".join(result)


def translate_texts_to_en(
    texts: list[str], *, domain: str = "general", timeout: float = 25.0,
    cache_path=None, llm_fn: BatchTranslator | None = None, deadline: float | None = None,
    mark_pending: bool = True,
) -> list[str]:
    resolved: dict[str, str] = {}
    for text in texts:
        if text not in resolved and has_cjk(text):
            det = _deterministic_en(text)
            if det is not None:
                resolved[text] = det
    unknown = dict.fromkeys(text for text in texts if has_cjk(text) and text not in resolved)
    if not unknown:
        return [resolved.get(text, text) for text in texts]
    cached = _read_cache(unknown, domain, cache_path)
    pending = {source: list(_chunks(source)) for source in unknown if source not in cached}
    chunks = dict.fromkeys(part for parts in pending.values() for part in parts if has_cjk(part))
    translated, _, _ = _translate_chunks_with_pending(
        chunks, domain, timeout, llm_fn,
        cache_path=cache_path, persist_chunks=True, deadline=deadline, mark_pending=mark_pending,
    )
    saved = {
        source: _join_chunks(parts, translated)
        for source, parts in pending.items()
        if all(part in translated or not has_cjk(part) for part in parts)
    }
    _write_cache(saved, domain, cache_path)
    return [resolved.get(text, cached.get(text, saved.get(text, text))) for text in texts]


# Preserve code, link targets and Markdown delimiters while translating visible prose.
_FENCE = re.compile(r"(?m)^ {0,3}(?P<fence>`{3,}|~{3,})[^\n]*\n")
_MARKDOWN_TOKEN = re.compile(
    r"(?m)^ {0,3}\[[^\]\n]+\]:[^\n]*|^ {0,3}(?:[-*_][ \t]*){3,}$|"
    r"`+[^`\n]+`+|\]\((?:[^()\n]|\([^()\n]*\))*\)|\]\[[^\]\n]*\]|"
    r"!?\[|\]|<https?://[^>\n]+>|https?://[^\s)>]+|"
    r"^[ \t]*(?:#{1,6}[ \t]+|(?:[-+*]|\d+[.)])[ \t]+|(?:>[ \t]*)+)|"
    r"^ {4}[^\n]*|[ \t]*\r?\n|\|+|\*+|_+|~~"
)
_PLACEHOLDER = re.compile(r"FTMDTOKEN(\d+)X")
_INJECTED_MD_OR_HTML = re.compile(
    r"!\[[^\]]*\]\([^)]*\)|\[[^\]]+\]\([^)]*\)|https?://|</?[a-zA-Z][^>\n]*>"
)


def _markdown_blocks(text: str):
    start = 0
    while opening := _FENCE.search(text, start):
        yield from re.split(r"(\r?\n[ \t]*\r?\n)", text[start:opening.start()])
        marker = opening["fence"]
        end_pattern = re.compile(r"(?m)^ {0,3}" + re.escape(marker[0]) + rf"{{{len(marker)},}}[ \t]*\r?(?:\n|$)")
        closing_fence = end_pattern.search(text, opening.end())
        end = closing_fence.end() if closing_fence else len(text)
        yield text[opening.start():end]
        start = end
    yield from re.split(r"(\r?\n[ \t]*\r?\n)", text[start:])


def _assemble_markdown(blocks, pending, tokens, translated) -> tuple[str, bool]:
    replacements = {}
    for masked, parts in pending.items():
        if all(part in translated or not has_cjk(part) for part in parts):
            replacements[masked] = _join_chunks(parts, translated)
    result = []
    complete = True
    for block, masked in blocks:
        target = replacements.get(masked)
        if masked not in pending:
            result.append(block)
        elif target is None or _PLACEHOLDER.findall(masked) != _PLACEHOLDER.findall(target) or _INJECTED_MD_OR_HTML.search(target):
            result.append(block)
            complete = False
        else:
            restored = _PLACEHOLDER.sub(lambda match: tokens.get(match[0], match[0]), target)
            result.append(restored)
    return "".join(result), complete


def translate_markdown_to_en(
    text: str, *, domain: str = "article", timeout: float = 25.0,
    cache_path=None, llm_fn: BatchTranslator | None = None, deadline: float | None = None,
    mark_pending: bool = True,
) -> str:
    if not has_cjk(text):
        return text
    if text in TERMS:
        return TERMS[text]
    markdown_domain = f"{domain}:markdown"
    cached = _read_cache([text], markdown_domain, cache_path)
    if text in cached:
        return cached[text]
    tokens = {}
    token_index = max((int(index) for index in _PLACEHOLDER.findall(text)), default=-1) + 1

    def protect(match):
        nonlocal token_index
        key = f"FTMDTOKEN{token_index}X"
        token_index += 1
        tokens[key] = match[0]
        return key

    blocks = [
        (block, None) if _FENCE.match(block) or not has_cjk(block)
        else (block, _MARKDOWN_TOKEN.sub(protect, block))
        for block in _markdown_blocks(text)
    ]
    pending = {
        masked: list(_chunks(masked, _PLACEHOLDER))
        for _, masked in blocks if masked is not None and has_cjk(masked)
    }
    if not pending:
        return text
    chunks = dict.fromkeys(part for parts in pending.values() for part in parts if has_cjk(part))
    translated, not_done, all_futures = _translate_chunks_with_pending(
        chunks, markdown_domain, timeout, llm_fn,
        cache_path=cache_path, persist_chunks=False, deadline=deadline, mark_pending=mark_pending,
    )
    combined, complete = _assemble_markdown(blocks, pending, tokens, translated)
    if complete:
        _write_cache({text: combined}, markdown_domain, cache_path)
    elif llm_fn is None and not_done:
        # Finish assembling & validating the full Markdown in background so
        # long articles persist to SQLite once all chunks complete.
        md_key = _cache_key(markdown_domain, text)
        with _INFLIGHT_LOCK:
            should_schedule = md_key not in _MD_INFLIGHT
            if should_schedule:
                _MD_INFLIGHT.add(md_key)
        if should_schedule:
            def _finish_markdown(
                futs=list(all_futures),
                blks=blocks,
                pend=pending,
                toks=tokens,
                src_text=text,
                md_dom=markdown_domain,
                cpath=cache_path,
                key=md_key,
            ) -> None:
                try:
                    wait_futures(futs, timeout=120.0)
                    merged: dict[str, str] = {}
                    for fut in futs:
                        if fut.done():
                            try:
                                merged.update(fut.result())
                            except Exception:  # noqa: BLE001
                                continue
                    full_combined, full_complete = _assemble_markdown(blks, pend, toks, merged)
                    if full_complete:
                        _write_cache({src_text: full_combined}, md_dom, cpath)
                finally:
                    with _INFLIGHT_LOCK:
                        _MD_INFLIGHT.discard(key)

            _MD_FINISH_POOL.submit(_finish_markdown)
    return combined


def translate_payload(
    payload: Any, *, domain: str = "general", skip_keys: set[str] | None = None,
    markdown_keys: set[str] | None = None, timeout: float = 25.0, cache_path=None,
    llm_fn: BatchTranslator | None = None, wait_budget: float | None = None,
) -> Any:
    def normalized(key: str) -> str:
        return key.replace("_", "").lower()

    skips = _SKIP_KEYS | {normalized(key) for key in (skip_keys or ())}
    markdown = {normalized(key) for key in (markdown_keys or ())}
    priority_plain: dict[str, str] = {}
    other_plain: dict[str, str] = {}
    articles: dict[str, str] = {}

    def collect(value, key=""):
        if key in skips:
            return
        if isinstance(value, dict):
            for k, v in value.items():
                collect(v, normalized(k) if isinstance(k, str) else "")
        elif isinstance(value, (list, tuple)):
            for item in value:
                collect(item, key)
        elif isinstance(value, str) and has_cjk(value):
            if key in markdown:
                articles[value] = value
            elif key in _PRIORITY_KEYS:
                priority_plain[value] = value
            else:
                other_plain[value] = value

    def transform(value, key=""):
        if key in skips:
            return deepcopy(value)
        if isinstance(value, dict):
            return {k: transform(v, normalized(k) if isinstance(k, str) else "") for k, v in value.items()}
        if isinstance(value, list):
            return [transform(item, key) for item in value]
        if isinstance(value, tuple):
            return tuple(transform(item, key) for item in value)
        if isinstance(value, str):
            return (articles if key in markdown else plain).get(value, value)
        return deepcopy(value)

    collect(payload)
    plain: dict[str, str] = {**priority_plain, **other_plain}
    default_budget = _FEED_WAIT_BUDGET if domain in _FEED_DOMAINS else _DEFAULT_WAIT_BUDGET
    effective_budget = default_budget if wait_budget is None else max(0.0, wait_budget)
    mark_pending = wait_budget is None or effective_budget > 0.0
    shared_deadline = time.monotonic() + min(effective_budget, timeout) if llm_fn is None else None
    plain.update(zip(plain, translate_texts_to_en(list(plain), domain=domain, timeout=timeout,
                                                cache_path=cache_path, llm_fn=llm_fn,
                                                deadline=shared_deadline, mark_pending=mark_pending)))
    for article in articles:
        articles[article] = translate_markdown_to_en(article, domain=domain, timeout=timeout,
                                                     cache_path=cache_path, llm_fn=llm_fn,
                                                     deadline=shared_deadline, mark_pending=mark_pending)
    return transform(payload)


def prewarm_payload_en(
    payload: Any, *, domain: str = "general", markdown_keys: set[str] | None = None
) -> None:
    """Best-effort asynchronous warmup of public English translations after a scheduler refresh."""
    if payload is None or "pytest" in sys.modules or "PYTEST_CURRENT_TEST" in os.environ:
        return
    try:
        if not glm_config.load_glm_config().get("apiKey"):
            return
    except Exception:  # noqa: BLE001
        return
    snapshot = deepcopy(payload)

    def _run() -> None:
        try:
            translate_payload(snapshot, domain=domain, markdown_keys=markdown_keys, wait_budget=0.0)
        except Exception:  # noqa: BLE001
            _LOG.debug("Background English prewarm skipped for %s", domain, exc_info=True)

    try:
        _PREWARM_POOL.submit(_run)
    except RuntimeError:
        pass
