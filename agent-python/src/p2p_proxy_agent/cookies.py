"""Cookie jar（セッション単位、DESIGN §7.2）。標準ライブラリのみ。"""

from __future__ import annotations

import json
import os
import time
from dataclasses import dataclass
from email.utils import parsedate_to_datetime
from pathlib import Path
from urllib.parse import urlparse


@dataclass
class Cookie:
    name: str
    value: str
    domain: str
    path: str = "/"
    expires: float | None = None  # unix time、None はセッション Cookie
    secure: bool = False
    host_only: bool = True

    def expired(self, now: float) -> bool:
        return self.expires is not None and self.expires <= now

    def matches(self, scheme: str, host: str, path: str) -> bool:
        if self.secure and scheme not in ("https", "wss"):
            return False
        host = host.lower()
        if self.host_only:
            if host != self.domain:
                return False
        elif host != self.domain and not host.endswith("." + self.domain):
            return False
        if path == self.path:
            return True
        if path.startswith(self.path):
            if self.path.endswith("/") or path[len(self.path)] == "/":
                return True
        return False


class CookieJar:
    def __init__(self, persist_path: Path | None = None) -> None:
        self._cookies: dict[tuple[str, str, str], Cookie] = {}
        self._persist_path = persist_path
        if persist_path is not None and persist_path.exists():
            self._load(persist_path)

    def store_from_headers(self, url: str, set_cookie_values: list[str]) -> None:
        parsed = urlparse(url)
        host = (parsed.hostname or "").lower()
        now = time.time()
        for raw in set_cookie_values:
            cookie = _parse_set_cookie(raw, host, parsed.path or "/", now)
            if cookie is None:
                continue
            key = (cookie.domain, cookie.path, cookie.name)
            if cookie.expired(now):
                self._cookies.pop(key, None)
            else:
                self._cookies[key] = cookie
        self._save()

    def cookie_header(self, url: str) -> str | None:
        parsed = urlparse(url)
        host = (parsed.hostname or "").lower()
        path = parsed.path or "/"
        now = time.time()
        matched = [
            c for c in self._cookies.values()
            if not c.expired(now) and c.matches(parsed.scheme.lower(), host, path)
        ]
        if not matched:
            return None
        # 長い path を優先（RFC 6265 §5.4）
        matched.sort(key=lambda c: -len(c.path))
        return "; ".join(f"{c.name}={c.value}" for c in matched)

    def _load(self, path: Path) -> None:
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            for item in data:
                cookie = Cookie(**item)
                self._cookies[(cookie.domain, cookie.path, cookie.name)] = cookie
        except (OSError, ValueError, TypeError):
            pass

    def _save(self) -> None:
        if self._persist_path is None:
            return
        now = time.time()
        data = [
            {
                "name": c.name, "value": c.value, "domain": c.domain,
                "path": c.path, "expires": c.expires, "secure": c.secure,
                "host_only": c.host_only,
            }
            for c in self._cookies.values() if not c.expired(now)
        ]
        fd = os.open(self._persist_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f)


def _parse_set_cookie(
    raw: str, request_host: str, request_path: str, now: float
) -> Cookie | None:
    parts = [p.strip() for p in raw.split(";")]
    if not parts or "=" not in parts[0]:
        return None
    name, value = parts[0].split("=", 1)
    name = name.strip()
    if not name:
        return None
    domain = request_host
    host_only = True
    path = _default_path(request_path)
    expires: float | None = None
    secure = False
    for attr in parts[1:]:
        if "=" in attr:
            k, v = attr.split("=", 1)
            k, v = k.strip().lower(), v.strip()
        else:
            k, v = attr.strip().lower(), ""
        if k == "domain" and v:
            candidate = v.lower().lstrip(".")
            # 要求ホストが Domain 属性に一致しない場合は無視（RFC 6265 §5.3）
            if request_host == candidate or request_host.endswith("." + candidate):
                domain = candidate
                host_only = False
        elif k == "path" and v.startswith("/"):
            path = v
        elif k == "max-age":
            try:
                expires = now + int(v)
            except ValueError:
                pass
        elif k == "expires" and expires is None:
            try:
                dt = parsedate_to_datetime(v)
                if dt is not None:
                    expires = dt.timestamp()
            except (TypeError, ValueError):
                pass
        elif k == "secure":
            secure = True
    return Cookie(
        name=name, value=value.strip(), domain=domain, path=path,
        expires=expires, secure=secure, host_only=host_only,
    )


def _default_path(request_path: str) -> str:
    if not request_path.startswith("/") or request_path.count("/") <= 1:
        return "/"
    return request_path[: request_path.rindex("/")]
