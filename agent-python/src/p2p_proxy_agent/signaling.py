"""シグナリング WS クライアント + aiortc PeerConnection 管理（DESIGN §3 / §9.1）。

aiortc は遅延 import する（単体テストが aiortc なしでも通るように）。
"""

from __future__ import annotations

import asyncio
import json
import logging
import random
import time
from pathlib import Path
from typing import Any

import websockets

from .config import AgentConfig
from .cookies import CookieJar
from .crypto import product_proof, room_id, sdp_fingerprint
from .session import Session

log = logging.getLogger(__name__)

STUN_SERVERS = [
    "stun:stun.cloudflare.com:3478",
    "stun:stun.l.google.com:19302",
]


class _Peer:
    def __init__(self, session_id: str) -> None:
        self.session_id = session_id
        self.pc: Any = None
        self.channel: Any = None
        self.session: Session | None = None
        self.remote_fp = ""
        self.local_fp = ""


PING_TIMEOUT_SEC = 120.0  # CF の毎分 ping が2分以上来なければ再接続


class SignalingClient:
    def __init__(self, cfg: AgentConfig, config_dir: Path) -> None:
        self.cfg = cfg
        self.config_dir = config_dir
        self.room = room_id(cfg.agent_name, cfg.agent_secret)
        self.peers: dict[str, _Peer] = {}
        self._ws: Any = None
        self._send_lock = asyncio.Lock()
        self._last_ping = 0.0

    @property
    def url(self) -> str:
        return f"{self.cfg.server_url.rstrip('/')}/{self.room}"

    async def run_forever(self) -> None:
        backoff = 1.0
        while True:
            try:
                await self._connect_once()
                backoff = 1.0
            except asyncio.CancelledError:
                raise
            except Exception as e:
                log.warning("signaling disconnected: %s", e)
            delay = min(backoff, 60.0) * (0.5 + random.random())
            log.info("reconnecting in %.1fs", delay)
            await asyncio.sleep(delay)
            backoff = min(backoff * 2, 60.0)

    async def _connect_once(self) -> None:
        log.info("connecting to %s", self.url)
        async with websockets.connect(
            self.url, max_size=64 * 1024, ping_interval=None
        ) as ws:
            self._ws = ws
            await self._authenticate(ws)
            self._last_ping = time.monotonic()
            log.info("signaling authenticated (room=%s…)", self.room[:8])
            watchdog = asyncio.create_task(self._ping_watchdog(ws))
            try:
                async for raw in ws:
                    await self._handle_message(raw)
            finally:
                watchdog.cancel()

    async def _authenticate(self, ws: Any) -> None:
        raw = await asyncio.wait_for(ws.recv(), timeout=10)
        msg = json.loads(raw)
        if msg.get("type") != "auth-challenge":
            raise RuntimeError(f"expected auth-challenge, got {msg.get('type')!r}")
        proof = product_proof(
            self.cfg.product_key, "server", self.room, str(msg["nonce"])
        )
        await ws.send(json.dumps({"type": "auth", "proof": proof}))
        raw = await asyncio.wait_for(ws.recv(), timeout=10)
        msg = json.loads(raw)
        if msg.get("type") != "auth-ok":
            raise RuntimeError(f"auth failed: {msg}")

    async def _ping_watchdog(self, ws: Any) -> None:
        while True:
            await asyncio.sleep(5)
            if time.monotonic() - self._last_ping > PING_TIMEOUT_SEC:
                log.warning("signaling ping timeout, reconnecting")
                await ws.close()
                return

    async def _send(self, obj: dict) -> None:
        if self._ws is None:
            return
        async with self._send_lock:
            await self._ws.send(json.dumps(obj))

    async def _handle_message(self, raw: str | bytes) -> None:
        try:
            msg = json.loads(raw)
        except ValueError:
            log.warning("bad signaling message")
            return
        type_ = msg.get("type")
        session_id = str(msg.get("sessionId", ""))
        if type_ == "ping":
            self._last_ping = time.monotonic()  # pong は送らない
        elif type_ == "offer":
            await self._handle_offer(session_id, str(msg.get("sdp", "")))
        elif type_ == "ice":
            await self._handle_ice(session_id, msg.get("candidate"))
        elif type_ == "bye":
            await self._close_peer(session_id)
        else:
            log.debug("ignoring signaling message type=%s", type_)

    # --- PeerConnection -----------------------------------------------------

    async def _handle_offer(self, session_id: str, sdp: str) -> None:
        from aiortc import (
            RTCConfiguration,
            RTCIceServer,
            RTCPeerConnection,
            RTCSessionDescription,
        )

        await self._close_peer(session_id)
        peer = _Peer(session_id)
        peer.remote_fp = sdp_fingerprint(sdp) or ""
        pc = RTCPeerConnection(
            RTCConfiguration(
                iceServers=[RTCIceServer(urls=STUN_SERVERS)]
            )
        )
        peer.pc = pc
        self.peers[session_id] = peer

        @pc.on("datachannel")
        def on_datachannel(channel: Any) -> None:
            peer.channel = channel
            jar = CookieJar(
                self.config_dir / "cookies.json"
                if self.cfg.persist_cookies
                else None
            )
            session = Session(
                self.cfg,
                send=channel.send,
                close=lambda: asyncio.create_task(self._close_peer(session_id)),
                local_fp=peer.local_fp,
                remote_fp=peer.remote_fp,
                jar=jar,
            )
            peer.session = session

            @channel.on("open")
            def on_open() -> None:
                asyncio.create_task(session.start())

            @channel.on("message")
            def on_message(message: Any) -> None:
                if isinstance(message, str):
                    message = message.encode("utf-8")
                asyncio.create_task(session.handle_message(bytes(message)))

            @channel.on("close")
            def on_close() -> None:
                asyncio.create_task(session.close())

            if channel.readyState == "open":
                asyncio.create_task(session.start())

        @pc.on("connectionstatechange")
        async def on_state() -> None:
            log.info("peer %s state=%s", session_id[:8], pc.connectionState)
            if pc.connectionState in ("failed", "closed"):
                await self._close_peer(session_id)

        await pc.setRemoteDescription(RTCSessionDescription(sdp=sdp, type="offer"))
        answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)
        # aiortc は trickle 送信しないため、候補収集完了を待って answer に含める
        await self._wait_ice_complete(pc)
        local_sdp = pc.localDescription.sdp
        peer.local_fp = sdp_fingerprint(local_sdp) or ""
        await self._send(
            {"type": "answer", "sessionId": session_id, "sdp": local_sdp}
        )

    async def _wait_ice_complete(self, pc: Any, timeout: float = 10.0) -> None:
        if pc.iceGatheringState == "complete":
            return
        done = asyncio.Event()

        @pc.on("icegatheringstatechange")
        def on_change() -> None:
            if pc.iceGatheringState == "complete":
                done.set()

        try:
            await asyncio.wait_for(done.wait(), timeout)
        except asyncio.TimeoutError:
            log.warning("ICE gathering timeout, sending answer with partial candidates")

    async def _handle_ice(self, session_id: str, candidate: Any) -> None:
        peer = self.peers.get(session_id)
        if peer is None or peer.pc is None or not candidate:
            return
        from aiortc.sdp import candidate_from_sdp

        try:
            cand_str = str(candidate.get("candidate", ""))
            if cand_str.startswith("candidate:"):
                cand_str = cand_str[len("candidate:"):]
            if not cand_str:
                return  # end-of-candidates
            ice = candidate_from_sdp(cand_str)
            ice.sdpMid = candidate.get("sdpMid")
            ice.sdpMLineIndex = candidate.get("sdpMLineIndex")
            await peer.pc.addIceCandidate(ice)
        except Exception as e:
            log.warning("addIceCandidate failed: %s", e)

    async def _close_peer(self, session_id: str) -> None:
        peer = self.peers.pop(session_id, None)
        if peer is None:
            return
        if peer.session is not None:
            await peer.session.close()
        if peer.pc is not None:
            await peer.pc.close()
