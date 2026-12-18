"""roomId / 認証 proof 計算（DESIGN §5）。標準ライブラリのみ。"""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import secrets


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def room_id(agent_name: str, agent_secret: str) -> str:
    digest = hashlib.sha256(
        b"p2p-web-proxy/room/v1\x00"
        + agent_name.encode("utf-8")
        + b"\x00"
        + agent_secret.encode("utf-8")
    ).digest()
    return b64url(digest)


def product_proof(product_key: str, role: str, room: str, nonce: str) -> str:
    """§5.2: proof = base64url(HMAC-SHA256(SHA256(product), auth/v1\\0role\\0room\\0nonce))"""
    key = hashlib.sha256(
        b"p2p-web-proxy/product/v1\x00" + product_key.encode("utf-8")
    ).digest()
    msg = f"auth/v1\x00{role}\x00{room}\x00{nonce}".encode("utf-8")
    return b64url(hmac.new(key, msg, hashlib.sha256).digest())


def dc_proof(
    agent_secret: str,
    role: str,
    peer_nonce: str,
    local_fp: str,
    peer_fp: str,
) -> str:
    """§5.3: 送信者視点の proof。role は送信者の role。"""
    key = hashlib.sha256(
        b"p2p-web-proxy/dc/v1\x00" + agent_secret.encode("utf-8")
    ).digest()
    msg = (
        f"hello/v1\x00{role}\x00{peer_nonce}\x00{local_fp}\x00{peer_fp}"
    ).encode("utf-8")
    return b64url(hmac.new(key, msg, hashlib.sha256).digest())


def verify_dc_proof(
    agent_secret: str,
    peer_role: str,
    our_nonce: str,
    peer_fp: str,
    our_fp: str,
    proof: str,
) -> bool:
    expected = dc_proof(agent_secret, peer_role, our_nonce, peer_fp, our_fp)
    return hmac.compare_digest(expected, proof)


def new_nonce() -> str:
    return b64url(secrets.token_bytes(32))


def new_agent_secret() -> str:
    return b64url(secrets.token_bytes(32))


_FP_RE = re.compile(r"^a=fingerprint:sha-256\s+([0-9A-Fa-f:]+)\s*$", re.MULTILINE)


def sdp_fingerprint(sdp: str) -> str | None:
    """SDP の a=fingerprint:sha-256 値を小文字化して返す。"""
    m = _FP_RE.search(sdp or "")
    return m.group(1).lower() if m else None
