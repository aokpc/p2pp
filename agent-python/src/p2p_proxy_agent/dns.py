"""DNS 解決（DESIGN §9.3）。system/doh/dot/plain、hosts 上書き、TTL キャッシュ。

標準ライブラリのみ（DoH は asyncio + ssl で自前 HTTP/1.1）。
"""

from __future__ import annotations

import asyncio
import ipaddress
import logging
import socket
import ssl
import struct
import time
from urllib.parse import urlparse

from .config import DnsConfig
from .dnswire import (
    QTYPE_A,
    QTYPE_AAAA,
    QTYPE_CNAME,
    RCODE_NXDOMAIN,
    build_query,
    parse_response,
)
from .policy import is_localhost_name

log = logging.getLogger(__name__)

_NEGATIVE_TTL = 60
_QUERY_TIMEOUT = 5.0


class DnsError(Exception):
    pass


class DnsResolver:
    def __init__(self, cfg: DnsConfig) -> None:
        self.cfg = cfg
        # (name, qtype) -> (expiry, [values])  values 空はネガティブ
        self._cache: dict[tuple[str, int], tuple[float, list[str]]] = {}
        self._ssl_ctx: ssl.SSLContext | None = None

    async def resolve(self, host: str) -> list[str]:
        """ホスト名 → IP 文字列リスト（A+AAAA、CNAME 追跡込み）。"""
        host = host.lower().rstrip(".")
        # 1. hosts 上書き最優先
        if host in self.cfg.hosts:
            return [self.cfg.hosts[host]]
        # IP リテラルはそのまま
        try:
            return [str(ipaddress.ip_address(host))]
        except ValueError:
            pass
        # 2. localhost 特別扱い
        if is_localhost_name(host):
            return ["127.0.0.1", "::1"]
        # .local 例外
        if host.endswith(".local") and self.cfg.mode != "system":
            if self.cfg.fallback_system_for_local:
                return await self._resolve_system(host)
            raise DnsError(f".local name cannot be resolved via {self.cfg.mode}: {host}")
        if self.cfg.mode == "system":
            return await self._resolve_system(host)
        try:
            return await self._resolve_wire(host)
        except DnsError:
            if self.cfg.fallback == "system":
                log.warning("DNS %s failed, falling back to system resolver", self.cfg.mode)
                return await self._resolve_system(host)
            raise

    # --- system ---------------------------------------------------------

    async def _resolve_system(self, host: str) -> list[str]:
        loop = asyncio.get_running_loop()
        try:
            infos = await loop.getaddrinfo(host, None, proto=socket.IPPROTO_TCP)
        except OSError as e:
            raise DnsError(f"system DNS failed for {host}: {e}") from e
        ips: list[str] = []
        for info in infos:
            ip = info[4][0]
            if ip not in ips:
                ips.append(ip)
        if not ips:
            raise DnsError(f"no addresses for {host}")
        return ips

    # --- wire format 経由（doh/dot/plain） -------------------------------

    async def _resolve_wire(self, host: str) -> list[str]:
        current = host
        for _ in range(8):  # CNAME 追跡上限
            a, aaaa = await asyncio.gather(
                self._query_cached(current, QTYPE_A),
                self._query_cached(current, QTYPE_AAAA),
            )
            ips = a + aaaa
            if ips:
                return ips
            cname = await self._query_cached(current, QTYPE_CNAME)
            if not cname:
                raise DnsError(f"no A/AAAA records for {host}")
            current = cname[0].lower().rstrip(".")
            if current in self.cfg.hosts:
                return [self.cfg.hosts[current]]
        raise DnsError(f"CNAME chain too long for {host}")

    async def _query_cached(self, name: str, qtype: int) -> list[str]:
        key = (name, qtype)
        now = time.monotonic()
        cached = self._cache.get(key)
        if cached and cached[0] > now:
            return list(cached[1])
        values, ttl = await self._query(name, qtype)
        ttl = min(ttl, self.cfg.cache_ttl_max_sec) if values else _NEGATIVE_TTL
        self._cache[key] = (now + max(ttl, 1), list(values))
        return values

    async def _query(self, name: str, qtype: int) -> tuple[list[str], int]:
        query = build_query(name, qtype)
        last_error: Exception | None = None
        for endpoint in self.cfg.endpoints:
            try:
                raw = await self._send_query(endpoint, query)
                resp = parse_response(raw)
            except Exception as e:  # 次のエンドポイントへ
                last_error = e
                continue
            if self.cfg.require_ad and not resp.ad:
                last_error = DnsError(f"AD bit not set from {endpoint}")
                continue
            if resp.rcode == RCODE_NXDOMAIN:
                return [], _NEGATIVE_TTL
            if resp.rcode != 0:
                last_error = DnsError(f"DNS rcode {resp.rcode} from {endpoint}")
                continue
            # 応答内の CNAME 先レコードも拾う
            values = [r.value for r in resp.answers if r.type == qtype]
            if not values and qtype != QTYPE_CNAME:
                cnames = [r.value for r in resp.answers if r.type == QTYPE_CNAME]
                if cnames:
                    return await self._query_cached(
                        cnames[0].lower().rstrip("."), qtype
                    ), _NEGATIVE_TTL
            ttl = min((r.ttl for r in resp.answers if r.type == qtype), default=60)
            return values, ttl
        raise DnsError(f"DNS query failed for {name} qtype={qtype}: {last_error}")

    async def _send_query(self, endpoint: str, query: bytes) -> bytes:
        if self.cfg.mode == "doh":
            return await self._send_doh(endpoint, query)
        if self.cfg.mode == "dot":
            return await self._send_dot(endpoint, query)
        return await self._send_plain(endpoint, query)

    def _tls_context(self) -> ssl.SSLContext:
        if self._ssl_ctx is None:
            self._ssl_ctx = ssl.create_default_context()
        return self._ssl_ctx

    async def _send_doh(self, endpoint: str, query: bytes) -> bytes:
        parsed = urlparse(endpoint)
        host = parsed.hostname or ""
        port = parsed.port or 443
        path = parsed.path or "/dns-query"
        # エンドポイントは IP リテラル想定。証明書の IP SAN で検証される。
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(
                host, port, ssl=self._tls_context(), server_hostname=host
            ),
            _QUERY_TIMEOUT,
        )
        try:
            request = (
                f"POST {path} HTTP/1.1\r\n"
                f"Host: {host}\r\n"
                "Content-Type: application/dns-message\r\n"
                "Accept: application/dns-message\r\n"
                f"Content-Length: {len(query)}\r\n"
                "Connection: close\r\n\r\n"
            ).encode("ascii") + query
            writer.write(request)
            await writer.drain()
            raw = await asyncio.wait_for(reader.read(), _QUERY_TIMEOUT)
        finally:
            writer.close()
        head, _, body = raw.partition(b"\r\n\r\n")
        status_line = head.split(b"\r\n", 1)[0].decode("latin1", "replace")
        if " 200 " not in f" {status_line} " and not status_line.endswith(" 200"):
            raise DnsError(f"DoH HTTP error: {status_line}")
        # chunked 転送対応
        if b"transfer-encoding: chunked" in head.lower():
            body = _decode_chunked(body)
        return body

    async def _send_dot(self, endpoint: str, query: bytes) -> bytes:
        host, _, port_s = endpoint.rpartition(":")
        if not host or not port_s.isdigit():
            host, port = endpoint, 853
        else:
            port = int(port_s)
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(
                host, port, ssl=self._tls_context(), server_hostname=host
            ),
            _QUERY_TIMEOUT,
        )
        try:
            writer.write(struct.pack(">H", len(query)) + query)
            await writer.drain()
            header = await asyncio.wait_for(reader.readexactly(2), _QUERY_TIMEOUT)
            (length,) = struct.unpack(">H", header)
            return await asyncio.wait_for(reader.readexactly(length), _QUERY_TIMEOUT)
        finally:
            writer.close()

    async def _send_plain(self, endpoint: str, query: bytes) -> bytes:
        host, _, port_s = endpoint.rpartition(":")
        if not host or not port_s.isdigit():
            host, port = endpoint, 53
        else:
            port = int(port_s)
        loop = asyncio.get_running_loop()
        family = socket.AF_INET6 if ":" in host else socket.AF_INET
        transport, protocol = await loop.create_datagram_endpoint(
            _UdpDnsProtocol, remote_addr=(host, port), family=family
        )
        try:
            protocol.send(query)
            raw = await asyncio.wait_for(protocol.response(), _QUERY_TIMEOUT)
        finally:
            transport.close()
        if parse_response(raw).truncated:
            return await self._send_plain_tcp(host, port, query)
        return raw

    async def _send_plain_tcp(self, host: str, port: int, query: bytes) -> bytes:
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(host, port), _QUERY_TIMEOUT
        )
        try:
            writer.write(struct.pack(">H", len(query)) + query)
            await writer.drain()
            header = await asyncio.wait_for(reader.readexactly(2), _QUERY_TIMEOUT)
            (length,) = struct.unpack(">H", header)
            return await asyncio.wait_for(reader.readexactly(length), _QUERY_TIMEOUT)
        finally:
            writer.close()


class _UdpDnsProtocol(asyncio.DatagramProtocol):
    def __init__(self) -> None:
        self._future: asyncio.Future[bytes] = asyncio.get_running_loop().create_future()
        self._transport: asyncio.DatagramTransport | None = None

    def connection_made(self, transport: asyncio.BaseTransport) -> None:
        self._transport = transport  # type: ignore[assignment]

    def send(self, data: bytes) -> None:
        assert self._transport is not None
        self._transport.sendto(data)

    async def response(self) -> bytes:
        return await self._future

    def datagram_received(self, data: bytes, addr) -> None:
        if not self._future.done():
            self._future.set_result(data)

    def error_received(self, exc: Exception) -> None:
        if not self._future.done():
            self._future.set_exception(exc)


def _decode_chunked(body: bytes) -> bytes:
    out = bytearray()
    pos = 0
    while pos < len(body):
        line_end = body.find(b"\r\n", pos)
        if line_end < 0:
            break
        try:
            size = int(body[pos:line_end].split(b";")[0].strip(), 16)
        except ValueError:
            break
        if size == 0:
            break
        start = line_end + 2
        out += body[start : start + size]
        pos = start + size + 2
    return bytes(out)
