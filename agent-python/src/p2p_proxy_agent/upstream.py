"""上流 HTTP(S)/WS(S) 接続（aiohttp、カスタム Resolver で IP pinning）。

ポリシー検査済み IP へ接続し、SNI / Host / 証明書検証は元ホスト名で行う
（aiohttp は req.host を server_hostname に使うため両立する）。
"""

from __future__ import annotations

import asyncio
import logging
import socket
import time
from collections.abc import AsyncIterator, Iterable
from typing import Any

import aiohttp
from aiohttp.abc import AbstractResolver, ResolveResult

from .config import AgentConfig
from .cookies import CookieJar
from .dns import DnsError, DnsResolver
from .policy import Policy, PolicyError

log = logging.getLogger(__name__)

_PIN_TTL = 60.0

_HOP_BY_HOP = {
    "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",
    "te", "trailer", "transfer-encoding", "upgrade",
}
_REQUEST_DROP = _HOP_BY_HOP | {"host", "content-length", "cookie"}
_RESPONSE_DROP = _HOP_BY_HOP | {"content-length", "content-encoding", "set-cookie"}


class PinnedResolver(AbstractResolver):
    """事前にポリシー検査・pin した IP だけを aiohttp に返す Resolver。"""

    def __init__(self, dns: DnsResolver, policy: Policy) -> None:
        self._dns = dns
        self._policy = policy
        self._pins: dict[tuple[str, int], tuple[float, list[str]]] = {}

    async def prepare(self, url: str) -> tuple[str, str, int]:
        """URL を検査し、解決・全 IP 検査・ポート検査・pin まで行う。"""
        scheme, host, port, _is_ip = self._policy.check_url(url)
        ips = await self._dns.resolve(host)
        categories = self._policy.check_ips(ips)
        self._policy.check_port(port, categories)
        self._pins[(host.lower(), port)] = (time.monotonic() + _PIN_TTL, ips)
        return scheme, host, port

    async def resolve(
        self, host: str, port: int = 0, family: socket.AddressFamily = socket.AF_INET
    ) -> list[ResolveResult]:
        key = (host.lower(), port)
        pinned = self._pins.get(key)
        if pinned is None or pinned[0] <= time.monotonic():
            # prepare を経ていない経路でも必ず検査する
            ips = await self._dns.resolve(host)
            categories = self._policy.check_ips(ips)
            self._policy.check_port(port, categories)
            self._pins[key] = (time.monotonic() + _PIN_TTL, ips)
        else:
            ips = pinned[1]
        results: list[ResolveResult] = []
        for ip in ips:
            fam = socket.AF_INET6 if ":" in ip else socket.AF_INET
            if family not in (socket.AF_UNSPEC, fam):
                continue
            results.append(
                ResolveResult(
                    hostname=host,
                    host=ip,
                    port=port,
                    family=fam,
                    proto=0,
                    flags=socket.AI_NUMERICHOST,
                )
            )
        if not results:
            raise OSError(f"no pinned addresses for {host}:{port}")
        return results

    async def close(self) -> None:
        self._pins.clear()


class UpstreamResponse:
    def __init__(self, resp: aiohttp.ClientResponse) -> None:
        self._resp = resp
        self.status = resp.status
        self.status_text = resp.reason or ""
        self.headers: list[list[str]] = [
            [k.decode("latin1"), v.decode("latin1")]
            for k, v in resp.raw_headers
            if k.decode("latin1").lower() not in _RESPONSE_DROP
        ]
        self.set_cookies: list[str] = [
            v.decode("latin1")
            for k, v in resp.raw_headers
            if k.decode("latin1").lower() == "set-cookie"
        ]

    async def body_chunks(self, size: int = 64 * 1024) -> AsyncIterator[bytes]:
        async for chunk in self._resp.content.iter_chunked(size):
            if chunk:
                yield chunk

    def release(self) -> None:
        self._resp.release()


class UpstreamClient:
    """DataChannel セッション単位の上流クライアント（Cookie jar もセッション単位）。"""

    def __init__(self, cfg: AgentConfig, jar: CookieJar) -> None:
        self.cfg = cfg
        self.jar = jar
        self.dns = DnsResolver(cfg.dns)
        self.resolver = PinnedResolver(self.dns, cfg.policy)
        connector = aiohttp.TCPConnector(
            resolver=self.resolver,
            family=socket.AF_UNSPEC,
            limit=0,
            ttl_dns_cache=0,  # pinning を迂回させない
        )
        self._session = aiohttp.ClientSession(
            connector=connector,
            cookie_jar=aiohttp.DummyCookieJar(),
            timeout=aiohttp.ClientTimeout(
                total=None, connect=15, sock_connect=15, sock_read=None
            ),
            # 復号はここで行う。圧縮本文をそのまま渡すと SW の HTML 書き換えで文字化けする
            auto_decompress=True,
        )

    async def close(self) -> None:
        await self._session.close()

    def _request_headers(
        self, url: str, headers: Iterable[Iterable[str]]
    ) -> dict[str, str]:
        out: dict[str, str] = {}
        for pair in headers:
            if len(pair) != 2:
                continue
            k, v = str(pair[0]), str(pair[1])
            if k.lower() in _REQUEST_DROP:
                continue
            out[k] = v
        cookie = self.jar.cookie_header(url)
        if cookie:
            out["Cookie"] = cookie
        return out

    async def http_request(
        self,
        method: str,
        url: str,
        headers: list[list[str]],
        body: AsyncIterator[bytes] | None,
    ) -> UpstreamResponse:
        await self.resolver.prepare(url)
        resp = await self._session.request(
            method,
            url,
            headers=self._request_headers(url, headers),
            data=body,
            allow_redirects=False,
        )
        wrapped = UpstreamResponse(resp)
        if wrapped.set_cookies:
            self.jar.store_from_headers(url, wrapped.set_cookies)
        return wrapped

    async def ws_connect(
        self, url: str, protocols: list[str], headers: list[list[str]]
    ) -> aiohttp.ClientWebSocketResponse:
        await self.resolver.prepare(url)
        ws = await self._session.ws_connect(
            url,
            protocols=protocols,
            headers=self._request_headers(url, headers),
            max_msg_size=0,
            heartbeat=30,
            autoping=True,
        )
        # WS ハンドシェイク応答の Set-Cookie も jar へ
        set_cookies = [
            v for k, v in ws._response.headers.items() if k.lower() == "set-cookie"
        ]
        if set_cookies:
            self.jar.store_from_headers(url, set_cookies)
        return ws


def error_code_for(exc: BaseException) -> tuple[str, str]:
    if isinstance(exc, PolicyError):
        return exc.code, exc.message
    if isinstance(exc, DnsError):
        return "dns-error", str(exc)
    if isinstance(exc, asyncio.TimeoutError):
        return "timeout", "upstream timeout"
    if isinstance(exc, aiohttp.ClientError):
        return "upstream-error", str(exc)
    return "internal-error", f"{type(exc).__name__}: {exc}"
