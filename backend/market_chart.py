"""统一的 A 股股票 / 指数行情图表服务。

该模块只负责图表所需的 OHLCV 数据：上游适配、轻量进程缓存、过期降级和
离线测试样本。详情页的财务/研报等数据仍由现有接口提供；测试样本不会由运行时接口返回。
"""

from __future__ import annotations

import re
import threading
import time
import math
from collections import OrderedDict
from datetime import date, datetime, timedelta, timezone
from typing import Any

SHANGHAI = timezone(timedelta(hours=8))


PERIODS = {"intraday", "five_day", "daily", "weekly", "monthly"}
ADJUSTS = {"qfq", "hfq", ""}
HISTORY_SCOPES = {"recent", "full"}
INDEX_CODES = {
    "000001": ("上证指数", "sh000001"),
    "399001": ("深证成指", "sz399001"),
    "399006": ("创业板指", "sz399006"),
    "000300": ("沪深300", "sh000300"),
    "000680": ("科创综指", "sh000680"),
    "000688": ("科创50", "sh000688"),
}
GLOBAL_INDEX_CODES = {
    "DJI": ("道琼斯", "100.DJIA"),
    "SPX": ("标普500", "100.SPX"),
    "NDX": ("纳斯达克", "100.NDX"),
    "HSI": ("恒生指数", "100.HSI"),
    "HSTECH": ("恒生科技", "124.HSTECH"),
}

STALE_MAX_AGE = 86_400
CACHE_MAX_ENTRIES = 128
CACHE_MAX_POINTS = 100_000
_CACHE_LOCK = threading.Lock()
_CACHE: OrderedDict[tuple, tuple[float, dict[str, Any]]] = OrderedDict()
class ChartUnavailable(RuntimeError):
    """没有上游数据且没有可用缓存时抛出。"""


def normalize_asset_code(asset: str, code: str) -> str:
    if asset not in {"stock", "index", "global_index"}:
        raise ValueError("asset 必须是 stock、index 或 global_index")
    normalized = str(code or "").strip()
    if asset == "global_index":
        upper = normalized.upper()
        if upper not in GLOBAL_INDEX_CODES:
            raise ValueError("不支持的海外指数代码")
        return upper
    if not re.fullmatch(r"\d{6}", normalized):
        raise ValueError("代码必须是 6 位数字")
    if asset == "index" and normalized not in INDEX_CODES:
        raise ValueError("仅支持每日复盘中展示的大盘指数")
    return normalized


def _shanghai_now() -> datetime:
    return datetime.now(SHANGHAI)


def clear_cache() -> None:
    with _CACHE_LOCK:
        _CACHE.clear()


def _is_a_share_trading_time(now: datetime) -> bool:
    """Return whether a local Asia/Shanghai clock is inside an A-share session."""
    if now.tzinfo is not None:
        now = now.astimezone(SHANGHAI)
    if now.weekday() >= 5:
        return False
    minutes = now.hour * 60 + now.minute
    return 570 <= minutes <= 690 or 780 <= minutes <= 900


def cache_ttl(period: str, now: datetime | None = None) -> int:
    """Short cache while prices move; reuse the closing snapshot after hours."""
    current = now if now is not None else _shanghai_now()
    if _is_a_share_trading_time(current):
        return 15 if period in {"intraday", "five_day"} else 60
    return 300 if period in {"intraday", "five_day"} else 21_600


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _number(value: Any) -> float:
    if value is None or value == "" or value == "-":
        return 0.0
    try:
        return float(str(value).replace(",", ""))
    except (TypeError, ValueError):
        return 0.0


def _date_key(value: Any) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    text = text.replace("/", "-")
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
        return parsed.isoformat(timespec="minutes")
    except ValueError:
        return text[:19]


def _field(row: dict[str, Any], *keys: str) -> Any:
    for key in keys:
        if key in row and row[key] not in (None, ""):
            return row[key]
    return None


def _point(row: dict[str, Any]) -> dict[str, Any] | None:
    stamp = _field(row, "time", "时间", "日期", "date", "Date", "datetime", "day")
    close = _number(_field(row, "close", "收盘", "收盘价", "最新价", "最新"))
    if not stamp or close == 0 or not math.isfinite(close):
        return None
    opening = _number(_field(row, "open", "开盘", "开盘价")) or close
    high = _number(_field(row, "high", "最高", "最高价")) or max(opening, close)
    low = _number(_field(row, "low", "最低", "最低价")) or min(opening, close)
    if not all(math.isfinite(value) for value in (opening, high, low)):
        return None
    average = _number(_field(row, "average", "均价", "均价")) or (opening + high + low + close) / 4
    return {
        "time": _date_key(stamp), "open": opening, "high": high, "low": low,
        "close": close, "average": average,
        "volume": _number(_field(row, "volume", "成交量", "vol", "成交量(手)")),
        "amount": _number(_field(row, "amount", "成交额", "成交额(元)", "成交额(千元)")),
    }


def _rows_to_points(rows: Any) -> list[dict[str, Any]]:
    if rows is None:
        return []
    if hasattr(rows, "to_dict"):
        rows = rows.to_dict("records")
    points = [_point(dict(row)) for row in rows]
    return sorted((point for point in points if point), key=lambda item: item["time"])


def _apply_intraday_vwap(points: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Replace per-bar OHLC averages with the market-standard daily cumulative VWAP."""
    result: list[dict[str, Any]] = []
    current_day = ""
    cumulative_volume = 0.0
    cumulative_amount = 0.0
    last_average: float | None = None
    for point in points:
        day = point["time"][:10]
        if day != current_day:
            current_day = day
            cumulative_volume = 0.0
            cumulative_amount = 0.0
            last_average = None
        volume = max(float(point.get("volume") or 0), 0.0)
        amount = max(float(point.get("amount") or 0), 0.0)
        cumulative_volume += volume
        cumulative_amount += amount
        if cumulative_volume > 0 and cumulative_amount > 0:
            last_average = cumulative_amount / cumulative_volume
        average = last_average if last_average is not None else float(point["close"])
        result.append({**point, "average": average})
    return result


def prepare_points(asset: str, period: str, points: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Apply the average-line contract without changing the real price series."""
    prepared = [dict(point) for point in points]
    if asset == "stock" and period in {"intraday", "five_day"}:
        return _apply_intraday_vwap(prepared)
    if asset == "index" and period in {"intraday", "five_day"}:
        return [{**point, "average": None} for point in prepared]
    return prepared


def _aggregate(points: list[dict[str, Any]], granularity: str) -> list[dict[str, Any]]:
    if granularity == "daily":
        return points
    groups: dict[str, list[dict[str, Any]]] = {}
    for point in points:
        try:
            d = datetime.fromisoformat(point["time"]).date()
        except ValueError:
            continue
        iso = d.isocalendar()
        key = f"{iso.year}-W{iso.week:02d}" if granularity == "weekly" else f"{d.year}-{d.month:02d}"
        groups.setdefault(key, []).append(point)
    out = []
    for rows in groups.values():
        volume = sum(item["volume"] for item in rows)
        amount = sum(item["amount"] for item in rows)
        out.append({
            "time": rows[-1]["time"], "open": rows[0]["open"],
            "high": max(item["high"] for item in rows), "low": min(item["low"] for item in rows),
            "close": rows[-1]["close"],
            "average": sum(item["average"] for item in rows) / len(rows),
            "volume": volume, "amount": amount,
        })
    return out


def _trading_dates(count: int) -> list[date]:
    cursor = date(2026, 8, 28)
    out: list[date] = []
    while len(out) < count:
        if cursor.weekday() < 5:
            out.append(cursor)
        cursor -= timedelta(days=1)
    return list(reversed(out))


def fixture_points(asset: str, code: str, period: str) -> list[dict[str, Any]]:
    """Deterministic offline fixture used by tests and disconnected development."""
    dates = _trading_dates(5 if period == "five_day" else 120 if period == "daily" else 260)
    if period in {"weekly", "monthly"}:
        dates = _trading_dates(260)
    points: list[dict[str, Any]] = []
    base = 100.0 + (int(code[-2:]) % 31) + (10 if asset == "index" else 0)
    if period in {"intraday", "five_day"}:
        dates = dates[-1:] if period == "intraday" else dates[-5:]
        for day_index, current in enumerate(dates):
            for minute_index, minute in enumerate((570, 600, 630, 660, 690, 720, 750, 810)):
                close = round(base + day_index * 0.7 + minute_index * 0.12, 2)
                opening = round(close - 0.08, 2)
                points.append({
                    "time": datetime.combine(current, datetime.min.time()).replace(hour=minute // 60, minute=minute % 60).isoformat(timespec="minutes"),
                    "open": opening, "high": round(close + 0.12, 2), "low": round(opening - 0.1, 2),
                    "close": close, "average": round((opening + close) / 2, 2),
                    "volume": float(1000 + day_index * 50 + minute_index * 10),
                    "amount": float((1000 + day_index * 50 + minute_index * 10) * close),
                })
    else:
        for day_index, current in enumerate(dates):
            close = round(base + day_index * 0.18, 2)
            opening = round(close - 0.15, 2)
            points.append({
                "time": current.isoformat(), "open": opening, "high": round(close + 0.25, 2),
                "low": round(opening - 0.2, 2), "close": close, "average": round((opening + close) / 2, 2),
                "volume": float(10000 + day_index * 100), "amount": float((10000 + day_index * 100) * close),
            })
        if period in {"weekly", "monthly"}:
            points = _aggregate(points, period)
    return points


def _has_rows(rows: Any) -> bool:
    try:
        return rows is not None and len(rows) > 0
    except TypeError:
        return False


def _stock_market_symbol(code: str) -> str:
    return ("sh" if code.startswith(("5", "6", "9")) else "sz") + code


def _with_fallback(primary, fallback, label: str, primary_name: str = "新浪", fallback_name: str = "东方财富") -> Any:
    errors: list[str] = []
    try:
        rows = primary()
        if _has_rows(rows):
            return rows
        errors.append(f"{primary_name}返回空数据")
    except Exception as exc:
        errors.append(f"{primary_name}: {exc}")
    try:
        rows = fallback()
        if _has_rows(rows):
            return rows
        errors.append(f"{fallback_name}返回空数据")
    except Exception as exc:
        errors.append(f"{fallback_name}: {exc}")
    raise ChartUnavailable(f"{label}不可用；" + "；".join(errors))


def _request_window_days(period: str, count: int) -> int:
    count = max(5, min(int(count or 60), 250))
    if period in {"intraday", "five_day"}:
        return 10
    if period == "daily":
        return max(35, round((count + 30) * 7 / 5))
    if period == "weekly":
        return (count + 8) * 7
    return (count + 3) * 31


def _akshare_rows(
    asset: str,
    code: str,
    period: str,
    adjust: str,
    count: int = 60,
    scope: str = "recent",
) -> Any:
    try:
        import akshare as ak
    except ImportError as exc:
        raise ChartUnavailable("akshare 未安装") from exc
    if asset == "stock":
        if period in {"intraday", "five_day"}:
            eastmoney = getattr(ak, "stock_zh_a_hist_min_em", None)
            sina = getattr(ak, "stock_zh_a_minute", None)
            if eastmoney is None or sina is None:
                raise ChartUnavailable("AKShare 缺少 A 股分时接口")
            now_bj = _shanghai_now()
            end = now_bj.strftime("%Y-%m-%d %H:%M:%S")
            start = (now_bj - timedelta(days=_request_window_days(period, count))).strftime("%Y-%m-%d %H:%M:%S")
            return _with_fallback(
                lambda: sina(symbol=_stock_market_symbol(code), period="1", adjust=""),
                lambda: eastmoney(symbol=code, start_date=start, end_date=end, period="1", adjust=""),
                "A 股分时行情",
            )
        eastmoney = getattr(ak, "stock_zh_a_hist", None)
        sina = getattr(ak, "stock_zh_a_daily", None)
        if eastmoney is None or sina is None:
            raise ChartUnavailable("AKShare 缺少 A 股历史接口")
        now_bj = _shanghai_now()
        start = "19900101" if scope == "full" else (
            now_bj - timedelta(days=_request_window_days(period, count))
        ).strftime("%Y%m%d")
        end = now_bj.strftime("%Y%m%d")
        return _with_fallback(
            lambda: sina(symbol=_stock_market_symbol(code), start_date=start, end_date=end, adjust=adjust),
            lambda: eastmoney(symbol=code, period="daily", adjust=adjust, start_date=start, end_date=end),
            "A 股历史行情",
        )
    if period in {"intraday", "five_day"}:
        eastmoney = getattr(ak, "index_zh_a_hist_min_em", None)
        sina = getattr(ak, "stock_zh_a_minute", None)
        if eastmoney is None or sina is None:
            raise ChartUnavailable("AKShare 缺少指数分时接口")
        now_bj = _shanghai_now()
        end = now_bj.strftime("%Y-%m-%d %H:%M:%S")
        start = (now_bj - timedelta(days=_request_window_days(period, count))).strftime("%Y-%m-%d %H:%M:%S")
        return _with_fallback(
            lambda: sina(symbol=INDEX_CODES[code][1], period="1", adjust=""),
            lambda: eastmoney(symbol=code, start_date=start, end_date=end, period="1"),
            "指数分时行情",
        )
    eastmoney = getattr(ak, "index_zh_a_hist", None)
    sina = getattr(ak, "stock_zh_index_daily", None)
    if eastmoney is None or sina is None:
        raise ChartUnavailable("AKShare 缺少指数历史接口")
    return _with_fallback(
        lambda: sina(symbol=INDEX_CODES[code][1]),
        lambda: eastmoney(symbol=code, period="daily"),
        "指数历史行情",
    )


_TENCENT_GLOBAL_SYMBOLS = {
    "DJI": "us.DJI",
    "SPX": "us.INX",
    "NDX": "us.IXIC",
    "HSI": "hkHSI",
    "HSTECH": "hkHSTECH",
}


def _fetch_global_index_tencent(
    code: str,
    period: str,
    count: int = 60,
    scope: str = "recent",
) -> list[dict[str, Any]]:
    import requests

    sym = _TENCENT_GLOBAL_SYMBOLS.get(code)
    if not sym:
        return []
    freq = {"daily": "day", "weekly": "week", "monthly": "month"}.get(period, "day")
    lmt = 500 if scope == "full" else max(20, min(int(count or 60), 250))
    resp = requests.get(
        "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get",
        params={"param": f"{sym},{freq},,,{lmt},qfq"},
        headers={"User-Agent": "Mozilla/5.0", "Referer": "https://gu.qq.com/"},
        timeout=8,
    )
    resp.raise_for_status()
    node = ((resp.json().get("data") or {}).get(sym)) or {}
    rows = node.get(freq) or node.get(f"qfq{freq}") or []
    points: list[dict[str, Any]] = []
    for row in rows:
        if not isinstance(row, list) or len(row) < 5:
            continue
        t_str = str(row[0]).strip()
        op, cl, hi, lo = _number(row[1]), _number(row[2]), _number(row[3]), _number(row[4])
        vol = _number(row[5]) if len(row) >= 6 else 0.0
        if cl <= 0:
            continue
        points.append({
            "time": t_str,
            "open": op or cl,
            "high": hi or max(op or cl, cl),
            "low": lo or min(op or cl, cl),
            "close": cl,
            "average": None,
            "volume": vol,
            "amount": 0.0,
        })
    return points


def _fetch_global_index(
    code: str,
    period: str,
    count: int = 60,
    scope: str = "recent",
) -> tuple[str, list[dict[str, Any]], list[dict[str, Any]]]:
    try:
        tx_points = _fetch_global_index_tencent(code, period, count, scope)
        if tx_points:
            return "腾讯财经", tx_points, list(tx_points)
    except Exception:  # noqa: BLE001
        pass

    import astock

    _, secid = GLOBAL_INDEX_CODES[code]
    klt = {"daily": "101", "weekly": "102", "monthly": "103"}.get(period, "101")
    lmt = "1000" if scope == "full" else str(max(20, min(int(count or 60), 250)))
    resp = astock.em_get(
        "https://push2his.eastmoney.com/api/qt/stock/kline/get",
        params={
            "secid": secid,
            "klt": klt,
            "fqt": "0",
            "lmt": lmt,
            "end": "20500101",
            "fields1": "f1,f2,f3,f4,f5,f6",
            "fields2": "f51,f52,f53,f54,f55,f56,f57",
        },
        timeout=10,
    )
    klines = ((resp.json().get("data") or {}).get("klines")) or []
    points: list[dict[str, Any]] = []
    for line in klines:
        parts = str(line).split(",")
        if len(parts) < 7:
            continue
        t_str = parts[0].strip()
        op, cl, hi, lo = _number(parts[1]), _number(parts[2]), _number(parts[3]), _number(parts[4])
        vol, amt = _number(parts[5]), _number(parts[6])
        if cl <= 0:
            continue
        points.append({
            "time": t_str,
            "open": op or cl,
            "high": hi or max(op or cl, cl),
            "low": lo or min(op or cl, cl),
            "close": cl,
            "average": None,
            "volume": vol,
            "amount": amt,
        })
    if not points:
        raise ChartUnavailable("海外指数行情暂不可用")
    return "东方财富", points, list(points)


def _fetch_from_akshare(
    asset: str,
    code: str,
    period: str,
    adjust: str,
    count: int = 60,
    scope: str = "recent",
) -> tuple[str, list[dict[str, Any]], list[dict[str, Any]]]:
    if asset == "global_index":
        return _fetch_global_index(code, period, count, scope)
    points = _rows_to_points(_akshare_rows(asset, code, period, adjust, count, scope))
    points = prepare_points(asset, period, points)
    quote_points = list(points)
    if period == "five_day":
        dates = {point["time"][:10] for point in points}
        if len(dates) < 5:
            raise ChartUnavailable("上游未返回完整五日分时")
        points = [point for point in points if point["time"][:10] in sorted(dates)[-5:]]
    elif period == "intraday":
        today = _shanghai_now().date().isoformat()
        today_points = [point for point in points if point["time"].startswith(today)]
        points = today_points or points[-240:]
    elif period in {"weekly", "monthly"}:
        points = _aggregate(points, period)
    if period in {"daily", "weekly", "monthly"} and scope == "recent":
        points = points[-max(5, min(int(count or 60), 250)):]
    if not points:
        raise ChartUnavailable("上游未返回行情数据")
    return "AKShare", points, quote_points


def _quote(points: list[dict[str, Any]]) -> dict[str, Any]:
    if not points:
        raise ChartUnavailable("行情摘要缺少数据")
    dates = sorted({point["time"][:10] for point in points})
    latest_date = dates[-1]
    current = [point for point in points if point["time"][:10] == latest_date]
    previous_points = [point for point in points if point["time"][:10] < latest_date]
    latest = current[-1]
    close = latest["close"]
    prev_close = previous_points[-1]["close"] if previous_points else current[0]["open"]
    change = close - prev_close
    return {
        "price": close, "change": round(change, 4),
        "changePct": round(change / prev_close * 100, 4) if prev_close else 0,
        "open": current[0]["open"],
        "high": max(point["high"] for point in current),
        "low": min(point["low"] for point in current),
        "prevClose": prev_close,
        "volume": sum(point["volume"] for point in current),
        "amount": sum(point["amount"] for point in current),
    }


def _cache_point_count() -> int:
    return sum(len(payload.get("points") or []) for _, payload in _CACHE.values())


def _trim_cache() -> None:
    while len(_CACHE) > CACHE_MAX_ENTRIES or _cache_point_count() > CACHE_MAX_POINTS:
        _CACHE.popitem(last=False)


def get_chart(
    asset: str,
    code: str,
    period: str,
    adjust: str = "qfq",
    count: int = 60,
    scope: str = "recent",
    *,
    force: bool = False,
) -> dict[str, Any]:
    code = normalize_asset_code(asset, code)
    if period not in PERIODS:
        raise ValueError("period 不受支持")
    if adjust not in ADJUSTS:
        raise ValueError("adjust 必须是 qfq、hfq 或空字符串")
    if scope not in HISTORY_SCOPES:
        raise ValueError("scope 必须是 recent 或 full")
    if scope == "full" and period in {"intraday", "five_day"}:
        raise ValueError("完整历史仅支持日 K、周 K 和月 K")
    count = max(5, min(int(count or 60), 250))
    cache_count = 0 if scope == "full" else count
    key = (asset, code, period, adjust, cache_count, scope)
    legacy_key = (asset, code, period, adjust)
    now = time.time()
    with _CACHE_LOCK:
        cached_key = key if key in _CACHE else legacy_key if scope == "recent" else key
        cached = _CACHE.get(cached_key)
        if cached and not force and now - cached[0] < cache_ttl(period):
            _CACHE.move_to_end(cached_key)
            return cached[1]
    try:
        fetched = _fetch_from_akshare(asset, code, period, adjust, count, scope)
        if isinstance(fetched, tuple) and len(fetched) == 3:
            source, points, quote_points = fetched
        elif isinstance(fetched, tuple) and len(fetched) == 2:
            source, points = fetched
            quote_points = points
        else:
            source, points = "AKShare", fetched
            quote_points = points
        stale = False
    except Exception as exc:  # upstream is deliberately isolated from the detail cards
        with _CACHE_LOCK:
            latest_cached = _CACHE.get(cached_key) or cached
            if latest_cached and now - latest_cached[0] <= STALE_MAX_AGE:
                payload = dict(latest_cached[1])
                payload["stale"] = True
                if cached_key in _CACHE:
                    _CACHE.move_to_end(cached_key)
                return payload
            # Only delete if no newer request refreshed the cache entry while we were fetching
            if cached and _CACHE.get(cached_key) is cached:
                _CACHE.pop(cached_key, None)
        raise ChartUnavailable(str(exc)) from exc
    name = (
        INDEX_CODES[code][0]
        if asset == "index"
        else GLOBAL_INDEX_CODES[code][0]
        if asset == "global_index"
        else code
    )
    payload = {
        "asset": asset, "code": code, "name": name, "period": period, "adjust": adjust,
        "source": source, "fetchedAt": _iso_now(), "stale": stale,
        "quote": _quote(quote_points), "points": points,
        "history": {
            "complete": scope == "full",
            "earliestTime": points[0]["time"] if points else None,
            "latestTime": points[-1]["time"] if points else None,
        },
    }
    with _CACHE_LOCK:
        _CACHE[key] = (now, payload)
        _CACHE.move_to_end(key)
        _trim_cache()
    return payload
