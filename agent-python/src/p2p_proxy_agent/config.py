"""設定ファイル（DESIGN §9.1、Node 版と共通形式）。"""

from __future__ import annotations

import getpass
import json
import os
from dataclasses import dataclass, field
from pathlib import Path

from .crypto import new_agent_secret
from .policy import Policy

DEFAULT_SERVER_URL = "wss://p2p-proxy.aokpcgithub.workers.dev/server"
DEFAULT_DOH_ENDPOINTS = ["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"]


@dataclass
class DnsConfig:
    mode: str = "doh"
    endpoints: list[str] = field(default_factory=lambda: list(DEFAULT_DOH_ENDPOINTS))
    hosts: dict[str, str] = field(default_factory=dict)
    cache_ttl_max_sec: int = 300
    fallback: str = "none"
    fallback_system_for_local: bool = True
    require_ad: bool = False

    @classmethod
    def from_config(cls, cfg: dict | None) -> "DnsConfig":
        cfg = cfg or {}
        mode = str(cfg.get("mode", "doh")).lower()
        if mode not in ("system", "doh", "dot", "plain"):
            raise ValueError(f"dns.mode invalid: {mode!r}")
        endpoints = cfg.get("endpoints")
        if endpoints is None:
            endpoints = {
                "doh": list(DEFAULT_DOH_ENDPOINTS),
                "dot": ["1.1.1.1", "8.8.8.8"],
                "plain": ["1.1.1.1", "8.8.8.8"],
                "system": [],
            }[mode]
        return cls(
            mode=mode,
            endpoints=[str(e) for e in endpoints],
            hosts={str(k).lower().rstrip("."): str(v)
                   for k, v in (cfg.get("hosts") or {}).items()},
            cache_ttl_max_sec=int(cfg.get("cacheTtlMaxSec", 300)),
            fallback=str(cfg.get("fallback", "none")).lower(),
            fallback_system_for_local=bool(cfg.get("fallbackSystemForLocal", True)),
            require_ad=bool(cfg.get("requireAd", False)),
        )

    def to_config(self) -> dict:
        return {
            "mode": self.mode,
            "endpoints": self.endpoints,
            "hosts": self.hosts,
            "cacheTtlMaxSec": self.cache_ttl_max_sec,
            "fallback": self.fallback,
            "fallbackSystemForLocal": self.fallback_system_for_local,
            "requireAd": self.require_ad,
        }


@dataclass
class AgentConfig:
    server_url: str = DEFAULT_SERVER_URL
    agent_name: str = ""
    agent_secret: str = ""
    product_key: str = ""
    policy: Policy = field(default_factory=Policy)
    dns: DnsConfig = field(default_factory=DnsConfig)
    max_concurrent_streams: int = 64
    persist_cookies: bool = False

    @classmethod
    def from_dict(cls, data: dict) -> "AgentConfig":
        return cls(
            server_url=str(data.get("serverUrl", DEFAULT_SERVER_URL)),
            agent_name=str(data.get("agentName", "")),
            agent_secret=str(data.get("agentSecret", "")),
            product_key=str(data.get("productKey", "")),
            policy=Policy.from_config(data.get("policy")),
            dns=DnsConfig.from_config(data.get("dns")),
            max_concurrent_streams=int(data.get("maxConcurrentStreams", 64)),
            persist_cookies=bool(data.get("persistCookies", False)),
        )

    def to_dict(self) -> dict:
        return {
            "serverUrl": self.server_url,
            "agentName": self.agent_name,
            "agentSecret": self.agent_secret,
            "productKey": self.product_key,
            "policy": {
                "allowDirectIp": self.policy.allow_direct_ip,
                "allowLocalhost": self.policy.allow_localhost,
                "allowLan": self.policy.allow_lan,
                "allowHttp": self.policy.allow_http,
                "allowPorts": self.policy.allow_ports,
            },
            "dns": self.dns.to_config(),
            "maxConcurrentStreams": self.max_concurrent_streams,
            "persistCookies": self.persist_cookies,
        }

    def validate(self) -> None:
        if not self.agent_name:
            raise ValueError("agentName is required")
        if not self.agent_secret:
            raise ValueError("agentSecret is required")
        if not self.product_key:
            raise ValueError("productKey is required")


def load_config(path: Path) -> AgentConfig:
    data = json.loads(path.read_text(encoding="utf-8"))
    cfg = AgentConfig.from_dict(data)
    cfg.validate()
    return cfg


def save_config(path: Path, cfg: AgentConfig) -> None:
    """0600 で保存する（キー類は平文）。"""
    path.parent.mkdir(parents=True, exist_ok=True)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        os.fchmod(fd, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(cfg.to_dict(), f, ensure_ascii=False, indent=2)
            f.write("\n")
    except BaseException:
        try:
            os.close(fd)
        except OSError:
            pass
        raise


def _ask(prompt: str, default: str = "") -> str:
    suffix = f" [{default}]" if default else ""
    value = input(f"{prompt}{suffix}: ").strip()
    return value or default


def _ask_bool(prompt: str, default: bool = False) -> bool:
    suffix = "Y/n" if default else "y/N"
    value = input(f"{prompt} [{suffix}]: ").strip().lower()
    if not value:
        return default
    return value in ("y", "yes", "true", "1")


def interactive_create(path: Path) -> AgentConfig:
    print(f"設定ファイル {path} が無いため対話入力で作成します。")
    print("注意: agent secret / product key は平文で保存されます（0600）。")
    agent_name = _ask("agent名")
    while not agent_name:
        agent_name = _ask("agent名（必須）")
    agent_secret = getpass.getpass("agent secret（空なら生成）: ").strip()
    generated = False
    if not agent_secret:
        agent_secret = new_agent_secret()
        generated = True
    product_key = getpass.getpass("product key: ").strip()
    while not product_key:
        product_key = getpass.getpass("product key（必須）: ").strip()
    server_url = _ask("serverUrl", DEFAULT_SERVER_URL)
    policy = Policy(
        allow_direct_ip=_ask_bool("直接IP URLを許可"),
        allow_localhost=_ask_bool("localhost を許可"),
        allow_lan=_ask_bool("LAN（プライベート帯域）を許可"),
        allow_http=_ask_bool("http:// を許可"),
    )
    dns_mode = _ask("dns mode (system/doh/dot/plain)", "doh").lower()
    if dns_mode not in ("system", "doh", "dot", "plain"):
        print(f"不正な dns mode {dns_mode!r}、doh にします。")
        dns_mode = "doh"
    cfg = AgentConfig(
        server_url=server_url,
        agent_name=agent_name,
        agent_secret=agent_secret,
        product_key=product_key,
        policy=policy,
        dns=DnsConfig.from_config({"mode": dns_mode}),
    )
    cfg.validate()
    save_config(path, cfg)
    print(f"設定を保存しました: {path}")
    if generated:
        print(f"生成した agent secret: {agent_secret}")
        print("ブラウザ側の入力欄に agent名・この agent secret・product key を入力してください。")
    return cfg


def load_or_create(path: Path) -> AgentConfig:
    if path.exists():
        return load_config(path)
    return interactive_create(path)
