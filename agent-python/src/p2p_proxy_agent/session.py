"""DataChannel セッション（相互認証 + フレーム多重化、DESIGN §5.3 / §7）。

トランスポート非依存: send(bytes) コールバックと handle_message(bytes) で
aiortc DataChannel と接続する。テストではモックで駆動できる。
"""

from __future__ import annotations

import asyncio
import logging
from collections.abc import Awaitable, Callable
from typing import Any

import aiohttp

from . import framing
from .config import AgentConfig
from .cookies import CookieJar
from .crypto import dc_proof, new_nonce, verify_dc_proof
from .framing import Frame
from .upstream import UpstreamClient, error_code_for

log = logging.getLogger(__name__)

_AUTH_TIMEOUT = 10.0
SendFn = Callable[[bytes], "Awaitable[None] | None"]


class _Stream:
    def __init__(self, stream_id: int, kind: str) -> None:
        self.id = stream_id
        self.kind = kind  # "http" | "ws"
        self.credit_out = framing.INITIAL_WINDOW
        self.credit_cond = asyncio.Condition()
        self.body_queue: asyncio.Queue[bytes | None] = asyncio.Queue()
        self.task: asyncio.Task | None = None
        self.ws: aiohttp.ClientWebSocketResponse | None = None
        self.ws_frag = bytearray()
        self.ws_frag_type: int | None = None
        self.closed = False


class Session:
    def __init__(
        self,
        cfg: AgentConfig,
        send: SendFn,
        close: Callable[[], None],
        local_fp: str,
        remote_fp: str,
        jar: CookieJar,
    ) -> None:
        self.cfg = cfg
        self._send_raw = send
        self._close_cb = close
        self.local_fp = local_fp
        self.remote_fp = remote_fp
        self.jar = jar
        self.upstream = UpstreamClient(cfg, jar)
        self.authenticated = False
        self._closed = False
        self._our_nonce = new_nonce()
        self._peer_nonce: str | None = None
        self._pending_proof: str | None = None
        self._streams: dict[int, _Stream] = {}
        self._pending_credit: dict[int, int] = {}  # HEAD 前に届いた WINDOW_UPDATE
        self._auth_task: asyncio.Task | None = None

    # --- ライフサイクル ---------------------------------------------------

    async def start(self) -> None:
        await self._send_json(
            0,
            framing.HELLO,
            {
                "nonce": self._our_nonce,
                "localFp": self.local_fp,
                "remoteFp": self.remote_fp,
                "version": 1,
            },
        )
        self._auth_task = asyncio.create_task(self._auth_timeout())

    async def _auth_timeout(self) -> None:
        await asyncio.sleep(_AUTH_TIMEOUT)
        if not self.authenticated:
            log.warning("mutual auth timeout, closing session")
            await self.close()

    async def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        if self._auth_task:
            self._auth_task.cancel()
        for stream in list(self._streams.values()):
            await self._close_stream(stream, notify=False)
        self._streams.clear()
        await self.upstream.close()
        self._close_cb()

    # --- 送信 -------------------------------------------------------------

    async def _send(self, data: bytes) -> None:
        result = self._send_raw(data)
        if asyncio.iscoroutine(result):
            await result

    async def _send_json(self, stream_id: int, type_: int, obj: dict) -> None:
        await self._send(framing.encode_json(stream_id, type_, obj))

    async def _send_rst(self, stream_id: int, code: str, message: str) -> None:
        try:
            await self._send_json(
                stream_id, framing.RST, {"code": code, "message": message}
            )
        except Exception:
            pass

    async def _send_data(self, stream: _Stream, data: bytes) -> None:
        """クレジット制御付き DATA 送信（64KiB 以下に分割）。"""
        view = memoryview(data)
        offset = 0
        while offset < len(view):
            async with stream.credit_cond:
                while stream.credit_out <= 0 and not stream.closed and not self._closed:
                    await stream.credit_cond.wait()
                if stream.closed or self._closed:
                    raise asyncio.CancelledError
                n = min(len(view) - offset, stream.credit_out, framing.MAX_CHUNK)
                stream.credit_out -= n
            await self._send(
                framing.encode(stream.id, framing.DATA, bytes(view[offset : offset + n]))
            )
            offset += n

    # --- 受信 -------------------------------------------------------------

    async def handle_message(self, data: bytes) -> None:
        if self._closed:
            return
        try:
            frame = framing.decode_message(data)
        except ValueError as e:
            log.warning("bad frame: %s", e)
            return
        if frame.stream_id == 0:
            await self._handle_control(frame)
            return
        if not self.authenticated:
            await self._send_rst(frame.stream_id, "not-authenticated", "mutual auth pending")
            return
        stream = self._streams.get(frame.stream_id)
        if frame.type == framing.HTTP_HEAD and stream is None:
            self._start_http_stream(frame)
        elif frame.type == framing.WS_OPEN and stream is None:
            self._start_ws_stream(frame)
        elif stream is None:
            # HEAD より先に届く WINDOW_UPDATE（コントロール側が初期クレジットを
            # 先送りする）と RST はエラーにしない。クレジットは保持して
            # ストリーム作成時に適用する。
            if frame.type == framing.WINDOW_UPDATE and len(frame.payload) == 4:
                amount = int.from_bytes(frame.payload, "big")
                self._pending_credit[frame.stream_id] = (
                    self._pending_credit.get(frame.stream_id, 0) + amount
                )
            elif frame.type == framing.RST:
                self._pending_credit.pop(frame.stream_id, None)
            else:
                await self._send_rst(frame.stream_id, "unknown-stream", "no such stream")
        elif frame.type == framing.DATA:
            stream.body_queue.put_nowait(frame.payload)
        elif frame.type == framing.EOF:
            stream.body_queue.put_nowait(None)
        elif frame.type == framing.WINDOW_UPDATE:
            if len(frame.payload) == 4:
                amount = int.from_bytes(frame.payload, "big")
                async with stream.credit_cond:
                    stream.credit_out += amount
                    stream.credit_cond.notify_all()
        elif frame.type == framing.WS_MSG:
            await self._handle_ws_msg(stream, frame)
        elif frame.type == framing.WS_CLOSE:
            await self._handle_ws_close(stream, frame)
        elif frame.type == framing.RST:
            await self._close_stream(stream, notify=False)
            self._streams.pop(stream.id, None)

    async def _handle_control(self, frame: Frame) -> None:
        if frame.type == framing.HELLO:
            try:
                obj = frame.json()
                self._peer_nonce = str(obj["nonce"])
            except (ValueError, KeyError):
                await self.close()
                return
            proof = dc_proof(
                self.cfg.agent_secret,
                "server",
                self._peer_nonce,
                self.local_fp,
                self.remote_fp,
            )
            await self._send_json(0, framing.HELLO_PROOF, {"proof": proof})
            if self._pending_proof is not None:
                await self._verify_proof(self._pending_proof)
                self._pending_proof = None
        elif frame.type == framing.HELLO_PROOF:
            try:
                proof = str(frame.json()["proof"])
            except (ValueError, KeyError):
                await self.close()
                return
            if self._peer_nonce is None:
                self._pending_proof = proof
            else:
                await self._verify_proof(proof)
        elif frame.type == framing.PING:
            if frame.payload != b"pong":
                await self._send(framing.encode(0, framing.PING, b"pong"))

    async def _verify_proof(self, proof: str) -> None:
        ok = verify_dc_proof(
            self.cfg.agent_secret,
            peer_role="connect",
            our_nonce=self._our_nonce,
            peer_fp=self.remote_fp,
            our_fp=self.local_fp,
            proof=proof,
        )
        if not ok:
            log.warning("mutual auth proof mismatch, closing session")
            await self.close()
            return
        self.authenticated = True
        if self._auth_task:
            self._auth_task.cancel()
        log.info("mutual auth ok")

    # --- HTTP ストリーム ----------------------------------------------------

    def _new_stream(self, frame: Frame, kind: str) -> _Stream | None:
        if len(self._streams) >= self.cfg.max_concurrent_streams:
            asyncio.create_task(
                self._send_rst(frame.stream_id, "too-many-streams", "stream limit")
            )
            return None
        stream = _Stream(frame.stream_id, kind)
        stream.credit_out += self._pending_credit.pop(frame.stream_id, 0)
        self._streams[frame.stream_id] = stream
        return stream

    def _start_http_stream(self, frame: Frame) -> None:
        stream = self._new_stream(frame, "http")
        if stream is None:
            return
        try:
            head = frame.json()
            method = str(head["method"]).upper()
            url = str(head["url"])
            headers = head.get("headers") or []
        except (ValueError, KeyError) as e:
            asyncio.create_task(self._send_rst(frame.stream_id, "bad-request", str(e)))
            self._streams.pop(frame.stream_id, None)
            return
        has_body = any(
            str(k).lower() in ("content-length", "transfer-encoding")
            and str(v) not in ("0", "")
            for k, v in headers
            if isinstance(k, str)
        ) or method in ("POST", "PUT", "PATCH")
        stream.task = asyncio.create_task(
            self._run_http(stream, method, url, headers, has_body)
        )

    async def _request_body(self, stream: _Stream):
        while True:
            chunk = await stream.body_queue.get()
            if chunk is None:
                return
            if chunk:
                yield chunk
                # 消費した分だけクレジットを返す
                await self._send(
                    framing.encode(
                        stream.id,
                        framing.WINDOW_UPDATE,
                        len(chunk).to_bytes(4, "big"),
                    )
                )

    async def _run_http(
        self,
        stream: _Stream,
        method: str,
        url: str,
        headers: list,
        has_body: bool,
    ) -> None:
        try:
            body = self._request_body(stream) if has_body else None
            resp = await self.upstream.http_request(method, url, headers, body)
            try:
                await self._send_json(
                    stream.id,
                    framing.HTTP_HEAD,
                    {
                        "status": resp.status,
                        "statusText": resp.status_text,
                        "headers": resp.headers,
                    },
                )
                if method != "HEAD":
                    async for chunk in resp.body_chunks():
                        await self._send_data(stream, chunk)
                await self._send(framing.encode(stream.id, framing.EOF))
            finally:
                resp.release()
        except asyncio.CancelledError:
            raise
        except Exception as e:
            code, message = error_code_for(e)
            log.info("http stream %s %s failed: %s %s", method, url, code, message)
            await self._send_rst(stream.id, code, message)
        finally:
            stream.closed = True
            self._streams.pop(stream.id, None)

    # --- WS ストリーム ------------------------------------------------------

    def _start_ws_stream(self, frame: Frame) -> None:
        stream = self._new_stream(frame, "ws")
        if stream is None:
            return
        try:
            head = frame.json()
            url = str(head["url"])
            protocols = [str(p) for p in (head.get("protocols") or [])]
            headers = head.get("headers") or []
        except (ValueError, KeyError) as e:
            asyncio.create_task(self._send_rst(frame.stream_id, "bad-request", str(e)))
            self._streams.pop(frame.stream_id, None)
            return
        stream.task = asyncio.create_task(self._run_ws(stream, url, protocols, headers))

    async def _run_ws(
        self, stream: _Stream, url: str, protocols: list[str], headers: list
    ) -> None:
        try:
            ws = await self.upstream.ws_connect(url, protocols, headers)
            stream.ws = ws
            await self._send_json(
                stream.id,
                framing.HTTP_HEAD,
                {
                    "status": 101,
                    "statusText": "Switching Protocols",
                    "headers": [["sec-websocket-protocol", ws.protocol]]
                    if ws.protocol
                    else [],
                },
            )
            async for msg in ws:
                if msg.type == aiohttp.WSMsgType.TEXT:
                    await self._send_ws_msg(stream, 0, msg.data.encode("utf-8"))
                elif msg.type == aiohttp.WSMsgType.BINARY:
                    await self._send_ws_msg(stream, 1, msg.data)
                elif msg.type in (
                    aiohttp.WSMsgType.CLOSE,
                    aiohttp.WSMsgType.CLOSING,
                    aiohttp.WSMsgType.CLOSED,
                ):
                    break
                elif msg.type == aiohttp.WSMsgType.ERROR:
                    raise ws.exception() or RuntimeError("upstream ws error")
            await self._send_json(
                stream.id,
                framing.WS_CLOSE,
                {"code": ws.close_code or 1000, "reason": ""},
            )
        except asyncio.CancelledError:
            raise
        except Exception as e:
            code, message = error_code_for(e)
            log.info("ws stream %s failed: %s %s", url, code, message)
            await self._send_rst(stream.id, code, message)
        finally:
            stream.closed = True
            self._streams.pop(stream.id, None)

    async def _send_ws_msg(self, stream: _Stream, kind: int, data: bytes) -> None:
        # 先頭1バイト種別。64KiB 超は継続フラグで分割する拡張。
        payload = bytes([kind]) + data
        offset = 0
        while True:
            chunk = payload[offset : offset + framing.MAX_CHUNK]
            offset += len(chunk)
            flags = framing.FLAG_CONTINUATION if offset < len(payload) else 0
            await self._send(framing.encode(stream.id, framing.WS_MSG, chunk, flags))
            if offset >= len(payload):
                break

    async def _handle_ws_msg(self, stream: _Stream, frame: Frame) -> None:
        if stream.ws is None or stream.ws.closed:
            return
        stream.ws_frag += frame.payload
        if frame.flags & framing.FLAG_CONTINUATION:
            return
        payload = bytes(stream.ws_frag)
        stream.ws_frag.clear()
        if not payload:
            return
        kind, data = payload[0], payload[1:]
        if kind == 0:
            await stream.ws.send_str(data.decode("utf-8", "replace"))
        else:
            await stream.ws.send_bytes(data)

    async def _handle_ws_close(self, stream: _Stream, frame: Frame) -> None:
        code, reason = 1000, ""
        try:
            obj = frame.json()
            code = int(obj.get("code", 1000))
            reason = str(obj.get("reason", ""))
        except ValueError:
            pass
        if stream.ws is not None and not stream.ws.closed:
            await stream.ws.close(code=code, message=reason.encode("utf-8"))
        await self._close_stream(stream, notify=False)
        self._streams.pop(stream.id, None)

    async def _close_stream(self, stream: _Stream, notify: bool) -> None:
        stream.closed = True
        async with stream.credit_cond:
            stream.credit_cond.notify_all()
        if stream.ws is not None and not stream.ws.closed:
            await stream.ws.close()
        if stream.task is not None and not stream.task.done():
            stream.task.cancel()
