"""ポリシー判定（DESIGN §9.2）。標準ライブラリのみ。"""

from __future__ import annotations

import ipaddress
from dataclasses import dataclass, field
from urllib.parse import urlparse

# 常時拒否帯域
_ALWAYS_DENY_V4 = [
    ipaddress.ip_network("0.0.0.0/8"),        # "this host" / 予約
    ipaddress.ip_network("100.64.0.0/10"),    # CGNAT 共有アドレス空間
    ipaddress.ip_network("169.254.0.0/16"),   # リンクローカル（メタデータ含む）
    ipaddress.ip_network("192.0.0.0/24"),     # IETF プロトコル割当
    ipaddress.ip_network("192.0.2.0/24"),     # TEST-NET-1
    ipaddress.ip_network("198.51.100.0/24"),  # TEST-NET-2
    ipaddress.ip_network("198.18.0.0/15"),    # ベンチマーク
    ipaddress.ip_network("203.0.113.0/24"),   # TEST-NET-3
    ipaddress.ip_network("224.0.0.0/4"),      # マルチキャスト
    ipaddress.ip_network("240.0.0.0/4"),      # 予約（255.255.255.255 含む）
]
_ALWAYS_DENY_V6 = [
    ipaddress.ip_network("::/128"),           # unspecified
    ipaddress.ip_network("100::/64"),         # discard-only
    ipaddress.ip_network("2001:db8::/32"),    # ドキュメント
    ipaddress.ip_network("fe80::/10"),        # リンクローカル
    ipaddress.ip_network("ff00::/8"),         # マルチキャスト
]
_LOCALHOST_V4 = [ipaddress.ip_network("127.0.0.0/8")]
_LOCALHOST_V6 = [ipaddress.ip_network("::1/128")]
_LAN_V4 = [
    ipaddress.ip_network("10.0.0.0/8"),
    ipaddress.ip_network("172.16.0.0/12"),
    ipaddress.ip_network("192.168.0.0/16"),
]
_LAN_V6 = [ipaddress.ip_network("fc00::/7")]


class PolicyError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass
class Policy:
    allow_direct_ip: bool = False
    allow_localhost: bool = False
    allow_lan: bool = False
    allow_http: bool = False
    allow_ports: list[int] = field(default_factory=lambda: [80, 443])

    @classmethod
    def from_config(cls, cfg: dict | None) -> "Policy":
        cfg = cfg or {}
        return cls(
            allow_direct_ip=bool(cfg.get("allowDirectIp", False)),
            allow_localhost=bool(cfg.get("allowLocalhost", False)),
            allow_lan=bool(cfg.get("allowLan", False)),
            allow_http=bool(cfg.get("allowHttp", False)),
            allow_ports=[int(p) for p in cfg.get("allowPorts", [80, 443])],
        )

    def ip_category(self, ip: ipaddress.IPv4Address | ipaddress.IPv6Address) -> str:
        """'deny' | 'localhost' | 'lan' | 'public'"""
        if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
            ip = ip.ipv4_mapped
        v4 = isinstance(ip, ipaddress.IPv4Address)
        for net in _ALWAYS_DENY_V4 if v4 else _ALWAYS_DENY_V6:
            if ip in net:
                return "deny"
        for net in _LOCALHOST_V4 if v4 else _LOCALHOST_V6:
            if ip in net:
                return "localhost"
        for net in _LAN_V4 if v4 else _LAN_V6:
            if ip in net:
                return "lan"
        if ip.is_global:
            return "public"
        # 上記に当たらない非グローバルは安全側で拒否
        return "deny"

    def check_ip(self, ip_str: str) -> str:
        """IP 1件を検査しカテゴリを返す。禁止なら PolicyError。"""
        try:
            ip = ipaddress.ip_address(ip_str)
        except ValueError:
            raise PolicyError("bad-ip", f"invalid IP: {ip_str}")
        cat = self.ip_category(ip)
        if cat == "deny":
            raise PolicyError("policy-denied", f"IP {ip_str} is in a denied range")
        if cat == "localhost" and not self.allow_localhost:
            raise PolicyError("policy-denied", f"localhost access not allowed: {ip_str}")
        if cat == "lan" and not self.allow_lan:
            raise PolicyError("policy-denied", f"LAN access not allowed: {ip_str}")
        return cat

    def check_ips(self, ip_strs: list[str]) -> list[str]:
        """解決した全 IP を検査する（1つでも禁止なら全体拒否 §9.2）。"""
        if not ip_strs:
            raise PolicyError("dns-empty", "no addresses resolved")
        return [self.check_ip(s) for s in ip_strs]

    def check_url(self, url: str) -> tuple[str, str, int, bool]:
        """スキーム・直接IP・ポートの事前検査。
        戻り値: (scheme, host, port, is_ip_literal)"""
        parsed = urlparse(url)
        scheme = parsed.scheme.lower()
        if scheme in ("http", "ws"):
            if not self.allow_http:
                raise PolicyError("policy-denied", f"{scheme}:// not allowed")
        elif scheme in ("https", "wss"):
            pass
        else:
            raise PolicyError("policy-denied", f"scheme not allowed: {scheme!r}")
        host = parsed.hostname
        if not host:
            raise PolicyError("bad-url", f"no host in URL: {url}")
        default_port = 443 if scheme in ("https", "wss") else 80
        try:
            port = parsed.port or default_port
        except ValueError:
            raise PolicyError("bad-url", f"bad port in URL: {url}")
        is_ip = _is_ip_literal(host)
        if is_ip and not self.allow_direct_ip:
            raise PolicyError("policy-denied", f"direct IP access not allowed: {host}")
        return scheme, host, port, is_ip

    def check_port(self, port: int, categories: list[str]) -> None:
        """公開先は allowPorts のみ。localhost/LAN のみで構成される場合は任意ポート可。"""
        if all(c in ("localhost", "lan") for c in categories):
            return
        if port not in self.allow_ports:
            raise PolicyError("policy-denied", f"port {port} not allowed")


def _is_ip_literal(host: str) -> bool:
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def is_localhost_name(host: str) -> bool:
    h = host.lower().rstrip(".")
    return h == "localhost" or h.endswith(".localhost")
