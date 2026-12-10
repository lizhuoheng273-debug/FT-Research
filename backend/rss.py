"""安全的 RSS/Atom 抓取、解析与逐媒体缓存。

该模块只保存客观 feed 字段，不生成摘要、不保存用户订阅关系。缓存文件属于运行时
产物；本地默认位于 ``backend/.cache/rss``，部署时随 ``VR_DATA_DIR`` 持久化。
"""

from __future__ import annotations

import hashlib
import html
import http.client
import ipaddress
import json
import logging
import os
import re
import socket
import ssl
import string
import threading
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser
from pathlib import Path
from typing import Callable, Iterable
from urllib.parse import parse_qsl, quote, urlencode, urljoin, urlparse, urlsplit, urlunparse, urlunsplit

from fastapi import HTTPException

from data_paths import cache_path


HERE = Path(__file__).resolve().parent
DEFAULT_CACHE_DIR = cache_path("rss")
MAX_BYTES = 4 * 1024 * 1024
MAX_REDIRECTS = 4
CONNECT_TIMEOUT = 8
READ_TIMEOUT = 12
MAX_ITEMS = 50
CACHE_TTL_SECONDS = 1800
CONTENT_STALE_SECONDS = 14 * 24 * 60 * 60
MAX_CONCURRENT_REFRESHES = 4
TOTAL_FETCH_TIMEOUT = CONNECT_TIMEOUT + READ_TIMEOUT
logger = logging.getLogger(__name__)


DEFAULT_SOURCE_DEFS: tuple[dict[str, object], ...] = (
    {"id": "ithome", "name": "IT之家", "url": "https://www.ithome.com/rss/", "homepage": "https://www.ithome.com", "category": "tech", "region": "cn", "priority": 1},
    {"id": "qbitai", "name": "量子位", "url": "https://www.qbitai.com/feed", "homepage": "https://www.qbitai.com", "category": "ai", "region": "cn", "priority": 2},
    {"id": "jiqizhixin", "name": "机器之心", "url": "https://wechat2rss.xlab.app/feed/51e92aad2728acdd1fda7314be32b16639353001.xml", "homepage": "https://www.jiqizhixin.com", "category": "ai", "region": "cn", "priority": 3},
    {"id": "zhidx", "name": "智东西", "url": "https://zhidx.com/rss", "homepage": "https://zhidx.com", "category": "ai", "region": "cn", "priority": 4},
    {"id": "xinzhiyuan", "name": "新智元", "url": "https://wechat2rss.xlab.app/feed/ede30346413ea70dbef5d485ea5cbb95cca446e7.xml", "homepage": "https://www.aixinzhiyuan.com", "category": "ai", "region": "cn", "priority": 5},
    {"id": "tmtpost", "name": "钛媒体", "url": "https://www.tmtpost.com/rss.xml", "homepage": "https://www.tmtpost.com", "category": "tech", "region": "cn", "priority": 7},
    {"id": "huxiu", "name": "虎嗅", "url": "https://rss.huxiu.com/", "homepage": "https://www.huxiu.com", "category": "tech", "region": "cn", "priority": 8},
    {"id": "solidot", "name": "Solidot", "url": "https://www.solidot.org/index.rss", "homepage": "https://www.solidot.org", "category": "science", "region": "cn", "priority": 10},
    {"id": "baijingapp", "name": "白鲸出海", "url": "https://www.baijingapp.com/feed", "homepage": "https://www.baijingapp.com", "category": "tech", "region": "cn", "priority": 11},
    {"id": "williamlong", "name": "月光博客", "url": "https://www.williamlong.info/rss.xml", "homepage": "https://www.williamlong.info", "category": "tech", "region": "cn", "priority": 12},
)

_TRACKING_PARAMS = {"utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "utm_id", "spm", "fbclid", "gclid", "msclkid"}


class RssSecurityError(ValueError):
    """The user supplied a URL that is not safe to fetch."""


class RssFetchError(RuntimeError):
    """The URL passed validation but could not be fetched or parsed."""


class RssTimeoutError(RssFetchError):
    """A bounded connection, redirect, or body-read deadline expired."""


@dataclass(frozen=True)
class RssItem:
    id: str
    title: str
    summary: str
    publishedAt: str | None
    originalUrl: str

    def as_dict(self) -> dict[str, object]:
        return {"id": self.id, "title": self.title, "summary": self.summary, "publishedAt": self.publishedAt, "originalUrl": self.originalUrl}


@dataclass(frozen=True)
class ParsedFeed:
    name: str
    items: tuple[RssItem, ...]


def normalize_url(value: str) -> str:
    parts = urlsplit((value or "").strip())
    kept = [(k, v) for k, v in parse_qsl(parts.query, keep_blank_values=True) if k.lower() not in _TRACKING_PARAMS]
    return urlunsplit((parts.scheme.lower(), parts.netloc.lower(), parts.path.rstrip("/") or "/", urlencode(kept), ""))


def _host_is_blocked(hostname: str) -> bool:
    host = hostname.rstrip(".").lower()
    if host in {"localhost", "localhost.localdomain"} or host.endswith(".localhost") or host.endswith(".local"):
        return True
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        return False
    return bool(address.is_private or address.is_loopback or address.is_link_local or address.is_reserved or address.is_multicast or address.is_unspecified)


def _resolve_public_ips(hostname: str, port: int) -> list[str]:
    if not hostname or _host_is_blocked(hostname):
        raise RssSecurityError("RSS URL 不允许访问本机、内网或云元数据地址")
    try:
        infos = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
    except OSError as exc:
        raise RssSecurityError("RSS 域名无法解析") from exc
    ips = list(dict.fromkeys(item[4][0] for item in infos))
    if not ips or any(_host_is_blocked(ip) for ip in ips):
        raise RssSecurityError("RSS 域名解析到了不允许访问的地址")
    return ips


class _PinnedHTTPConnection(http.client.HTTPConnection):
    """Connect strictly to DNS-validated public IPs to prevent DNS rebinding SSRF."""

    def connect(self) -> None:
        ips = _resolve_public_ips(self.host, self.port)
        last_err: OSError | None = None
        for ip in ips:
            try:
                self.sock = socket.create_connection((ip, self.port), self.timeout, self.source_address)
                if self._tunnel_host:
                    self._tunnel()
                return
            except OSError as exc:
                last_err = exc
        raise last_err or OSError("无法连接到已校验的公网地址")


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    """Connect strictly to DNS-validated public IPs while verifying TLS SNI & hostname."""

    def connect(self) -> None:
        ips = _resolve_public_ips(self.host, self.port)
        last_err: OSError | None = None
        for ip in ips:
            raw_sock = None
            try:
                raw_sock = socket.create_connection((ip, self.port), self.timeout, self.source_address)
                server_hostname = self._tunnel_host if self._tunnel_host else self.host
                if self._tunnel_host:
                    self.sock = raw_sock
                    self._tunnel()
                    raw_sock = self.sock
                ctx = self._context if getattr(self, "_context", None) is not None else ssl.create_default_context()
                self.sock = ctx.wrap_socket(raw_sock, server_hostname=server_hostname)
                return
            except OSError as exc:
                if raw_sock is not None:
                    try:
                        raw_sock.close()
                    except OSError:
                        pass
                last_err = exc
        raise last_err or OSError("无法连接到已校验的公网 HTTPS 地址")


class _PinnedHTTPHandler(urllib.request.HTTPHandler):
    def http_open(self, req):  # type: ignore[override]
        return self.do_open(_PinnedHTTPConnection, req)


class _PinnedHTTPSHandler(urllib.request.HTTPSHandler):
    def https_open(self, req):  # type: ignore[override]
        return self.do_open(_PinnedHTTPSConnection, req, context=ssl.create_default_context())


def validate_public_url(value: str, *, resolve_dns: bool = True) -> str:
    """Validate a URL before every request and return its normalized form."""
    raw = (value or "").strip()
    try:
        parts = urlsplit(raw)
    except ValueError as exc:
        raise RssSecurityError("RSS URL 格式无效") from exc
    if parts.scheme.lower() not in {"http", "https"}:
        raise RssSecurityError("RSS 只支持 HTTP/HTTPS URL")
    if parts.username or parts.password:
        raise RssSecurityError("RSS URL 不允许包含账号或密码")
    if not parts.hostname or _host_is_blocked(parts.hostname):
        raise RssSecurityError("RSS URL 不允许访问本机、内网或云元数据地址")
    if resolve_dns:
        _resolve_public_ips(parts.hostname, parts.port or (443 if parts.scheme.lower() == "https" else 80))
    return normalize_url(raw)


_DEFAULT_VALIDATE_PUBLIC_URL = validate_public_url


class SafeRedirectHandler(urllib.request.HTTPRedirectHandler):
    max_redirections = MAX_REDIRECTS

    def __init__(self, deadline: float | None = None) -> None:
        super().__init__()
        self.deadline = deadline

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        remaining = None if self.deadline is None else self.deadline - time.monotonic()
        if remaining is not None and remaining <= 0:
            raise RssTimeoutError("RSS 重定向总时限已到")
        validate_public_url(newurl)
        if remaining is not None:
            remaining = self.deadline - time.monotonic()
            if remaining <= 0:
                raise RssTimeoutError("RSS 重定向总时限已到")
        redirected = super().redirect_request(req, fp, code, msg, headers, newurl)
        if redirected is not None and remaining is not None:
            redirected.timeout = min(CONNECT_TIMEOUT, remaining)
        return redirected

    def http_error_302(self, req, fp, code, msg, headers):  # type: ignore[override]
        """Redirect without letting urllib drain an unbounded response body."""
        if "location" in headers:
            newurl = headers["location"]
        elif "uri" in headers:
            newurl = headers["uri"]
        else:
            return None
        parts = urlparse(newurl)
        if parts.scheme not in {"http", "https", "ftp", ""}:
            raise urllib.error.HTTPError(newurl, code, f"{msg} - Redirection to url '{newurl}' is not allowed", headers, fp)
        if not parts.path and parts.netloc:
            parts = list(parts)
            parts[2] = "/"
        newurl = urlunparse(parts)
        newurl = quote(newurl, encoding="iso-8859-1", safe=string.punctuation)
        newurl = urljoin(req.full_url, newurl)
        new = self.redirect_request(req, fp, code, msg, headers, newurl)
        if new is None:
            return None
        if hasattr(req, "redirect_dict"):
            visited = new.redirect_dict = req.redirect_dict
            if visited.get(newurl, 0) >= self.max_repeats or len(visited) >= self.max_redirections:
                raise urllib.error.HTTPError(req.full_url, code, self.inf_msg + msg, headers, fp)
        else:
            visited = new.redirect_dict = req.redirect_dict = {}
        visited[newurl] = visited.get(newurl, 0) + 1
        close = getattr(fp, "close", None)
        if callable(close):
            close()
        remaining = None if self.deadline is None else self.deadline - time.monotonic()
        if remaining is not None and remaining <= 0:
            raise RssTimeoutError("RSS 重定向总时限已到")
        timeout = getattr(req, "timeout", CONNECT_TIMEOUT) if remaining is None else min(CONNECT_TIMEOUT, remaining)
        return self.parent.open(new, timeout=timeout)

    http_error_301 = http_error_302
    http_error_303 = http_error_302
    http_error_307 = http_error_302
    http_error_308 = http_error_302


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self._skip = 0

    def handle_starttag(self, tag, attrs):
        if tag.lower() in {"script", "style", "svg", "iframe", "object"}:
            self._skip += 1
        elif not self._skip and tag.lower() in {"br", "p", "div", "li", "article"}:
            self.parts.append(" ")

    def handle_endtag(self, tag):
        if tag.lower() in {"script", "style", "svg", "iframe", "object"} and self._skip:
            self._skip -= 1
        elif not self._skip and tag.lower() in {"p", "div", "li", "article"}:
            self.parts.append(" ")

    def handle_data(self, data):
        if not self._skip:
            self.parts.append(data)


def clean_summary(value: str, limit: int = 240) -> str:
    text = html.unescape(value or "")
    parser = _TextExtractor()
    try:
        parser.feed(text)
        parser.close()
        text = "".join(parser.parts)
    except Exception:
        text = re.sub(r"<[^>]*>", " ", text)
    text = re.sub(r"\s+", " ", html.unescape(text)).strip()
    return text[:limit].rstrip()


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1].lower()


def _parse_date(value: str) -> str | None:
    value = (value or "").strip()
    if not value:
        return None
    try:
        dt = parsedate_to_datetime(value)
    except (TypeError, ValueError, OverflowError):
        try:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat()


def _date_key(value: str | None) -> float:
    if not value:
        return 0
    try:
        return datetime.fromisoformat(value).timestamp()
    except ValueError:
        return 0


def _item_id(title: str, url: str, published: str | None, guid: str) -> str:
    seed = guid.strip() or f"{normalize_url(url)}|{title.strip()}|{published or ''}"
    return hashlib.sha256(seed.encode("utf-8")).hexdigest()[:20]


def parse_feed(raw: bytes, *, source_url: str) -> ParsedFeed:
    if len(raw) > MAX_BYTES:
        raise RssFetchError("RSS 响应超过 4 MB 限制")
    try:
        root = ET.fromstring(raw)
    except ET.ParseError as exc:
        raise RssFetchError("RSS/Atom XML 解析失败") from exc
    feed_name = ""
    entries: list[ET.Element] = []
    for node in root.iter():
        name = _local(node.tag)
        if name == "title" and not feed_name and node.text:
            feed_name = clean_summary(node.text, 100)
        elif name in {"item", "entry"}:
            entries.append(node)
    items: list[RssItem] = []
    for entry in entries[:MAX_ITEMS]:
        title = ""
        url = ""
        summary = ""
        date_value = ""
        guid = ""
        for child in list(entry):
            name = _local(child.tag)
            value = (child.text or "").strip()
            if name == "title" and not title:
                title = clean_summary(value, 220)
            elif name == "link" and not url:
                url = (child.attrib.get("href") or value).strip()
            elif name in {"guid", "id"} and not guid:
                guid = value
            elif name in {"pubdate", "published", "updated", "date", "modified"} and not date_value:
                date_value = value
            elif name in {"description", "summary", "content", "encoded"} and not summary:
                summary = clean_summary(value)
        if not title:
            continue
        if not url:
            url = source_url
        if not url.lower().startswith(("http://", "https://")):
            continue
        published = _parse_date(date_value)
        items.append(RssItem(_item_id(title, url, published, guid), title, summary, published, url))
    items.sort(key=lambda item: _date_key(item.publishedAt), reverse=True)
    if not feed_name:
        feed_name = urlsplit(source_url).hostname or "RSS 媒体"
    return ParsedFeed(feed_name, tuple(items))


def _set_response_read_timeout(response: object, timeout: float) -> bool:
    """Set urllib's underlying socket timeout without assuming one wrapper shape."""
    candidates = [response]
    for attrs in (("fp",), ("fp", "raw"), ("fp", "raw", "_sock"), ("raw",), ("raw", "_sock"), ("_sock",)):
        current = response
        for attr in attrs:
            current = getattr(current, attr, None)
            if current is None:
                break
        if current is not None:
            candidates.append(current)
    for candidate in candidates:
        settimeout = getattr(candidate, "settimeout", None)
        if callable(settimeout):
            try:
                settimeout(timeout)
                return True
            except OSError:
                continue
    return False


def _bounded_response_read(response: object, reader: Callable[[int], bytes], size: int, timeout: float) -> bytes:
    """Read one chunk only when urllib exposes a settable socket timeout."""
    if not _set_response_read_timeout(response, timeout):
        raise RssFetchError("RSS 响应无法安全设置读取超时")
    try:
        return reader(size)
    except TimeoutError as exc:
        raise RssTimeoutError("RSS 响应读取超时") from exc


def fetch_url(url: str, *, data: bytes | None = None, extra_headers: dict[str, str] | None = None) -> bytes:
    deadline = time.monotonic() + TOTAL_FETCH_TIMEOUT
    validate_public_url(url)
    if deadline - time.monotonic() <= 0:
        raise RssTimeoutError("RSS DNS 校验总时限已到")
    headers = {"User-Agent": "FT-Research RSS Reader/1.0", "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, application/json;q=0.8, */*;q=0.1"}
    if data is not None:
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    if extra_headers:
        headers.update(extra_headers)
    # Cache identity normalizes trailing slashes, but request paths must not:
    # some publishers (including Baijing's POST API) treat them differently.
    request = urllib.request.Request(url.strip(), data=data, headers=headers)
    handlers: list[urllib.request.BaseHandler] = [SafeRedirectHandler(deadline)]
    if validate_public_url is _DEFAULT_VALIDATE_PUBLIC_URL:
        handlers.extend((urllib.request.ProxyHandler({}), _PinnedHTTPHandler(), _PinnedHTTPSHandler()))
    opener = urllib.request.build_opener(*handlers)
    try:
        with opener.open(request, timeout=min(CONNECT_TIMEOUT, max(0.01, deadline - time.monotonic()))) as response:
            content_length = int(response.headers.get("Content-Length", "0") or 0)
            if content_length > MAX_BYTES:
                raise RssFetchError("RSS 响应超过 4 MB 限制")
            chunks: list[bytes] = []
            size = 0
            while size <= MAX_BYTES:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise RssTimeoutError("RSS 下载总时限已到")
                reader = getattr(response, "read1", response.read)
                chunk = _bounded_response_read(response, reader, min(64 * 1024, MAX_BYTES + 1 - size), min(READ_TIMEOUT, remaining))
                if not chunk:
                    break
                chunks.append(chunk)
                size += len(chunk)
                if size > MAX_BYTES:
                    raise RssFetchError("RSS 响应超过 4 MB 限制")
                # http.client closes its underlying fp immediately after
                # read1 consumes a known Content-Length body. Do not begin an
                # extra EOF read that would misclassify that valid state as an
                # unknown, unbounded response wrapper.
                if content_length > 0 and size >= content_length:
                    return b"".join(chunks)
            return b"".join(chunks)
    except (RssFetchError, RssSecurityError):
        raise
    except Exception as exc:  # noqa: BLE001 - normalize network/parser boundary
        raise RssFetchError(f"RSS 抓取失败：{exc}") from exc


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


class _BaijingArticleTime(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.in_time = False
        self.value = ""

    def handle_starttag(self, tag, attrs):
        if tag == "time" and "timeago" in dict(attrs).get("class", "").split():
            self.in_time = True

    def handle_data(self, data):
        if self.in_time and not self.value:
            self.value = data.strip()

    def handle_endtag(self, tag):
        if tag == "time":
            self.in_time = False


def fetch_baijing_articles() -> ParsedFeed:
    """Use Baijing's public article list; its /feed has stopped updating."""
    api_url = "https://www.baijing.cn/index/ajax/get_article/"
    try:
        payload = json.loads(fetch_url(api_url, data=b"type=0&pn=1", extra_headers={
            "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/123.0.0.0 Safari/537.36",
            "Referer": "https://www.baijing.cn/article/",
            "X-Requested-With": "XMLHttpRequest",
            "Accept": "application/json, text/javascript, */*; q=0.01",
        }))
    except (ValueError, UnicodeDecodeError) as exc:
        raise RssFetchError("白鲸出海文章列表解析失败") from exc
    data = payload.get("data") if isinstance(payload, dict) and payload.get("success") is True else None
    rows = data.get("article_list") if isinstance(data, dict) else None
    if not isinstance(rows, list) or not rows:
        raise RssFetchError("白鲸出海文章列表为空或格式变更")
    items: list[RssItem] = []
    for row in rows[:3]:
        if not isinstance(row, dict) or not isinstance(row.get("id"), int) or not row.get("title"):
            continue
        url = f"https://www.baijing.cn/article/{row['id']}"
        published = None
        try:
            parser = _BaijingArticleTime()
            parser.feed(fetch_url(url).decode("utf-8", errors="replace"))
            local_time = datetime.strptime(parser.value, "%Y-%m-%d %H:%M")
            published = local_time.replace(tzinfo=timezone(timedelta(hours=8))).astimezone(timezone.utc).isoformat()
        except (RssFetchError, RssSecurityError, ValueError):
            logger.warning("Could not verify Baijing publication date for %s", url)
        title = clean_summary(str(row["title"]), 220)
        items.append(RssItem(_item_id(title, url, published, str(row["id"])), title,
                             clean_summary(str(row.get("synopsis") or "")), published, url))
    if not items or not items[0].publishedAt:
        raise RssFetchError("白鲸出海最新文章发布时间无法核实")
    return ParsedFeed("白鲸出海", tuple(items))


class RssCatalog:
    def __init__(self, cache_dir: str | Path | None = None, fetcher: Callable[[str], bytes] | None = None, *, validate_dns: bool = True) -> None:
        self.cache_dir = Path(cache_dir or os.environ.get("VR_RSS_CACHE_DIR", DEFAULT_CACHE_DIR))
        self.fetcher = fetcher or fetch_url
        self.validate_dns = validate_dns
        self.source_defs = [dict(item) for item in DEFAULT_SOURCE_DEFS]
        self._cache_lock = threading.RLock()
        self._source_locks_lock = threading.Lock()
        self._source_locks: dict[str, threading.Lock] = {}
        self._refresh_slots = threading.BoundedSemaphore(MAX_CONCURRENT_REFRESHES)
        self._bulk_refresh_lock = threading.Lock()
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def _cache_path(self, url: str) -> Path:
        return self.cache_dir / f"{hashlib.sha256(normalize_url(url).encode('utf-8')).hexdigest()}.json"

    def _read_cache(self, url: str) -> dict[str, object] | None:
        try:
            value = json.loads(self._cache_path(url).read_text(encoding="utf-8"))
            return value if isinstance(value, dict) else None
        except (OSError, ValueError, TypeError):
            return None

    def _write_cache(self, url: str, value: dict[str, object]) -> None:
        # The legacy radar and RSS scheduler share this catalog and may finish
        # the same source together. Keep their atomic replacement serialized.
        with self._cache_lock:
            self.cache_dir.mkdir(parents=True, exist_ok=True)
            path = self._cache_path(url)
            temp = path.with_suffix(".tmp")
            temp.write_text(json.dumps(value, ensure_ascii=False), encoding="utf-8")
            os.replace(temp, path)

    def _source_lock(self, url: str) -> threading.Lock:
        """Return the URL-scoped lock held from fetch through cache persistence."""
        key = normalize_url(url)
        with self._source_locks_lock:
            return self._source_locks.setdefault(key, threading.Lock())

    @staticmethod
    def _error_code(error: Exception) -> str:
        if isinstance(error, RssSecurityError):
            return "security"
        if isinstance(error, RssTimeoutError):
            return "timeout"
        if isinstance(error, TimeoutError) or "timeout" in str(error).lower() or "timed out" in str(error).lower():
            return "timeout"
        if isinstance(error, urllib.error.HTTPError):
            return "http"
        if "http error" in str(error).lower():
            return "http"
        if isinstance(error, RssFetchError) and "解析" in str(error):
            return "parse"
        return "unknown"

    def _record_failure(self, source: dict[str, object], error: str, error_code: str) -> None:
        try:
            with self._cache_lock:
                url = str(source["url"])
                cached = self._read_cache(url) or {"source": source, "items": [], "lastSuccessAt": None}
                self._write_cache(url, {**cached, "lastError": error, "lastErrorCode": error_code, "lastAttemptAt": _now()})
        except OSError:
            logger.warning("Could not persist RSS failure state for %s", source.get("id"))

    @staticmethod
    def _public_snapshot(source: dict[str, object], *, items: Iterable[dict[str, object]], last_success: str | None, last_attempt: str | None, stale: bool, stale_reason: str | None, error: str | None, error_code: str | None) -> dict[str, object]:
        visible_items = list(items)[:3]
        latest_published = max((str(item.get("publishedAt")) for item in visible_items if item.get("publishedAt")), default=None, key=_date_key)
        content_old = bool(latest_published and _date_key(_now()) - _date_key(latest_published) >= CONTENT_STALE_SECONDS)
        if content_old and not stale_reason:
            stale_reason = "content_old"
        return {"id": source["id"], "name": source["name"], "category": source.get("category", "tech"), "region": source.get("region", "custom"), "priority": source.get("priority", 100), "homepage": source.get("homepage", ""), "lastSuccessAt": last_success, "lastAttemptAt": last_attempt, "latestPublishedAt": latest_published, "stale": stale or content_old, "staleReason": stale_reason, "error": error, "errorCode": error_code, "items": visible_items}

    def _read_snapshot(self, source: dict[str, object], *, stale: bool = False, error: str | None = None) -> dict[str, object]:
        cached = self._read_cache(str(source["url"]))
        if cached and isinstance(cached.get("items"), list):
            last_success = cached.get("lastSuccessAt") if isinstance(cached.get("lastSuccessAt"), str) else None
            last_error = error or cached.get("lastError")
            last_attempt = cached.get("lastAttemptAt") if isinstance(cached.get("lastAttemptAt"), str) else last_success
            error_code = cached.get("lastErrorCode") if isinstance(cached.get("lastErrorCode"), str) else None
            expired = bool(last_success) and (_date_key(_now()) - _date_key(last_success) >= CACHE_TTL_SECONDS)
            return self._public_snapshot(source, items=cached["items"], last_success=last_success,
                                         last_attempt=last_attempt, stale=bool(last_success) and bool(stale or expired or last_error),
                                         stale_reason="fetch_failed" if last_error else ("ttl" if expired else None),
                                         error=str(last_error) if last_error else (None if last_success else "尚未成功抓取"),
                                         error_code=error_code)
        return self._public_snapshot(source, items=[], last_success=None, last_attempt=None, stale=False,
                                     stale_reason="fetch_failed" if error else None, error=error or "尚未成功抓取", error_code=None)

    def _refresh_locked(self, source: dict[str, object]) -> dict[str, object]:
        url = str(source["url"])
        try:
            validate_public_url(url, resolve_dns=self.validate_dns)
            parsed = fetch_baijing_articles() if source["id"] == "baijingapp" and self.fetcher is fetch_url else parse_feed(self.fetcher(url), source_url=url)
            now = _now()
            cache_value = {"source": {key: source.get(key) for key in ("id", "name", "category", "region", "priority", "homepage", "url")}, "lastSuccessAt": now, "lastAttemptAt": now, "items": [item.as_dict() for item in parsed.items]}
            self._write_cache(url, cache_value)
            resolved_source = {**source, "name": source.get("name") or parsed.name}
            return self._public_snapshot(resolved_source, items=cache_value["items"], last_success=now, last_attempt=now, stale=False, stale_reason=None, error=None, error_code=None)
        except Exception as exc:  # noqa: BLE001 - stale fallback is the public contract
            error_code = self._error_code(exc)
            self._record_failure(source, str(exc), error_code)
            snapshot = self._read_snapshot(source, stale=True, error=str(exc))
            snapshot["errorCode"] = error_code
            return snapshot

    def refresh(self, source: dict[str, object]) -> dict[str, object]:
        url = str(source["url"])
        # The lock intentionally includes fetch + write. A slow failure must not
        # finish after a newer successful refresh and overwrite its cache.
        with self._source_lock(url), self._refresh_slots:
            return self._refresh_locked(source)

    def refresh_identity(self, source_id: str, custom_url: str | None = None) -> str:
        """Validate identity before the HTTP route applies its cooldown.

        Custom domains get syntax/IP checks here but DNS stays in the admitted
        refresh path, so rejected repeat clicks do not perform DNS work.
        """
        builtin = next((source for source in self.source_defs if source["id"] == source_id), None)
        if builtin:
            if custom_url is not None:
                raise ValueError("内置信源不能指定 URL")
            return source_id
        if not custom_url:
            raise KeyError(source_id)
        normalized = validate_public_url(custom_url, resolve_dns=False)
        expected_id = f"custom-{hashlib.sha256(normalized.encode('utf-8')).hexdigest()[:16]}"
        if source_id != expected_id:
            raise KeyError(source_id)
        return expected_id

    def source_for_refresh(self, source_id: str, custom_url: str | None = None) -> dict[str, object]:
        """Resolve a caller's id without ever accepting an alternate built-in URL."""
        builtin = next((source for source in self.source_defs if source["id"] == source_id), None)
        if builtin:
            self.refresh_identity(source_id, custom_url)
            return dict(builtin)
        self.refresh_identity(source_id, custom_url)
        assert custom_url is not None
        # DNS is intentionally deferred to refresh(), where URL admission has
        # already acquired both the per-URL lock and a bounded refresh slot.
        normalized = validate_public_url(custom_url, resolve_dns=False)
        expected_id = f"custom-{hashlib.sha256(normalized.encode('utf-8')).hexdigest()[:16]}"
        if source_id != expected_id:
            raise KeyError(source_id)
        cached = self._read_cache(normalized) or {}
        cached_source = cached.get("source") if isinstance(cached.get("source"), dict) else {}
        return {"id": expected_id, "name": cached_source.get("name") or "自定义媒体", "url": normalized,
                "category": cached_source.get("category") or "tech", "region": "custom",
                "priority": cached_source.get("priority") or 100,
                "homepage": cached_source.get("homepage") or f"{urlsplit(normalized).scheme}://{urlsplit(normalized).netloc}"}

    def refresh_source(self, source_id: str, custom_url: str | None = None) -> dict[str, object]:
        source = self.source_for_refresh(source_id, custom_url)
        url = str(source["url"])
        with self._source_lock(url), self._refresh_slots:
            cached = self._read_cache(url) or {}
            cached_items = cached.get("items") if isinstance(cached.get("items"), list) else []
            cached_ids = {item.get("id") for item in cached_items if isinstance(item, dict) and isinstance(item.get("id"), str)}
            snapshot = self._refresh_locked(source)
            if snapshot["error"] is None:
                refreshed = self._read_cache(url) or {}
                refreshed_items = refreshed.get("items") if isinstance(refreshed.get("items"), list) else []
                refreshed_ids = {item.get("id") for item in refreshed_items if isinstance(item, dict) and isinstance(item.get("id"), str)}
                added_count = len(refreshed_ids - cached_ids)
            else:
                if not snapshot["lastSuccessAt"]:
                    raise HTTPException(status_code=502, detail="刷新失败，请稍后重试。")
                added_count = 0
            outcome = "cached" if snapshot["error"] is not None else ("updated" if added_count > 0 else "current")
            return {"source": snapshot, "outcome": outcome, "addedCount": added_count}

    def resolve(self, url: str, *, source: dict[str, object] | None = None) -> dict[str, object]:
        normalized = validate_public_url(url, resolve_dns=self.validate_dns)
        base = dict(source or {})
        base.setdefault("id", f"custom-{hashlib.sha256(normalized.encode('utf-8')).hexdigest()[:16]}")
        base.setdefault("url", normalized)
        base.setdefault("category", "tech")
        base.setdefault("region", "custom")
        base.setdefault("priority", 100)
        base.setdefault("homepage", f"{urlsplit(normalized).scheme}://{urlsplit(normalized).netloc}")
        with self._source_lock(normalized):
            raw = self.fetcher(normalized)
            parsed = parse_feed(raw, source_url=normalized)
            base["name"] = parsed.name
            now = _now()
            items = [item.as_dict() for item in parsed.items]
            self._write_cache(normalized, {"source": base, "lastSuccessAt": now, "items": items})
            return self._public_snapshot(base, items=items, last_success=now, last_attempt=now, stale=False, stale_reason=None, error=None, error_code=None)

    def sources(self, urls: Iterable[str] | None = None) -> list[dict[str, object]]:
        sources = [self._read_snapshot(source) for source in self.source_defs]
        for url in urls or ():
            try:
                # This path never fetches the URL. DNS outages must not prevent
                # reading a previously validated subscription's local cache.
                normalized = validate_public_url(url, resolve_dns=False)
            except RssSecurityError as exc:
                sources.append(self._public_snapshot({"id": f"custom-{hashlib.sha256(str(url).encode()).hexdigest()[:16]}", "name": "自定义媒体", "url": str(url), "category": "tech", "region": "custom", "priority": 100, "homepage": ""}, items=[], last_success=None, last_attempt=None, stale=False, stale_reason="fetch_failed", error=str(exc), error_code="security"))
                continue
            cached = self._read_cache(normalized)
            if cached and isinstance(cached.get("source"), dict):
                sources.append(self._read_snapshot({**cached["source"], "url": normalized}))
        return sorted(sources, key=lambda item: int(item.get("priority", 100)))

    def record_radar_result(self, source: dict[str, object], items: list[dict[str, object]] | None) -> None:
        """Bootstrap only: filtered radar data must never overwrite RSS snapshots."""
        if not items:
            return
        source_url = str(source.get("url", ""))
        if not source_url or not any(normalize_url(source_url) == normalize_url(str(item["url"])) for item in self.source_defs):
            return
        converted = []
        for item in items:
            converted.append({"id": str(item.get("id") or hashlib.sha256(str(item).encode()).hexdigest()[:20]), "title": item.get("title", ""), "summary": item.get("summary", ""), "publishedAt": item.get("publishedAt") or item.get("time"), "originalUrl": item.get("originalUrl") or item.get("url", "")})
        now = _now()
        with self._cache_lock:
            if self._read_cache(source_url) is None:
                self._write_cache(source_url, {"source": source, "lastSuccessAt": now, "items": converted})

    def refresh_builtins(self) -> list[dict[str, object]]:
        with ThreadPoolExecutor(max_workers=4) as executor:
            results = list(executor.map(self.refresh, self.source_defs))
        try:
            import i18n_translate
            visible = [
                {**src, "items": src["items"][:3]} if isinstance(src, dict) and isinstance(src.get("items"), list) else src
                for src in results
            ]
            i18n_translate.prewarm_payload_en(visible, domain="ai-rss")
        except Exception:  # noqa: BLE001
            pass
        return results

    def is_refreshing_builtins(self) -> bool:
        return self._bulk_refresh_lock.locked()

    def request_refresh_builtins(self) -> dict[str, object]:
        """Start one coalesced refresh of the fixed built-in feed allowlist."""
        started = self._bulk_refresh_lock.acquire(blocking=False)
        if started:
            def run() -> None:
                try:
                    self.refresh_builtins()
                finally:
                    self._bulk_refresh_lock.release()

            threading.Thread(target=run, name="rss-bulk-refresh", daemon=True).start()
        return {
            "refreshing": self.is_refreshing_builtins(),
            "outcome": "started" if started else "already_running",
        }

    def start_scheduler(self, interval: int = 1800) -> None:
        if self._thread and self._thread.is_alive():
            return
        self._stop.clear()
        def run() -> None:
            # Keep each URL on its own cadence. A slow source occupies one
            # worker but never delays another source's next 30-minute check.
            due_at = {normalize_url(str(source["url"])): 0.0 for source in self.source_defs}
            in_flight: dict[str, object] = {}
            with ThreadPoolExecutor(max_workers=MAX_CONCURRENT_REFRESHES, thread_name_prefix="rss-source-refresh") as executor:
                while not self._stop.is_set():
                    now = time.monotonic()
                    for key, future in list(in_flight.items()):
                        if future.done():  # type: ignore[union-attr]
                            try:
                                future.result()  # type: ignore[union-attr]
                            except Exception as exc:
                                # refresh normally converts fetch errors to a stale snapshot;
                                # this only guards unexpected worker failures. Avoid formatting a
                                # full traceback in the scheduler loop, which would delay the
                                # next due source on slow console handlers.
                                logger.warning("RSS refresh worker failed for %s: %s", key, exc)
                            del in_flight[key]
                            due_at[key] = time.monotonic() + interval
                    for source in self.source_defs:
                        key = normalize_url(str(source["url"]))
                        if key not in in_flight and now >= due_at.get(key, 0.0):
                            in_flight[key] = executor.submit(self.refresh, source)
                    remaining = [value - time.monotonic() for key, value in due_at.items() if key not in in_flight]
                    # Poll pending workers briefly so their next deadline is
                    # anchored to completion rather than an unrelated slow URL.
                    self._stop.wait(max(0.01, min(0.05, min(remaining, default=0.05))))
        self._thread = threading.Thread(target=run, name="rss-catalog-refresh", daemon=True)
        self._thread.start()

    def stop_scheduler(self) -> None:
        self._stop.set()


rss_catalog = RssCatalog()
