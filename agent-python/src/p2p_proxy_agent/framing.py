"""フレーミング（DESIGN §7.1）。標準ライブラリのみ。

streamId u32be | type u8 | flags u8 | length u32be | payload
flags: bit0 = FIN, bit1 = 継続（WS_MSG 分割用拡張）
"""

from __future__ import annotations

import json
import struct
from dataclasses import dataclass

HELLO = 0x01
HTTP_HEAD = 0x02
DATA = 0x03
EOF = 0x04
RST = 0x05
WINDOW_UPDATE = 0x06
WS_OPEN = 0x07
WS_MSG = 0x08
WS_CLOSE = 0x09
PING = 0x0A
HELLO_PROOF = 0x0B

FLAG_FIN = 0x01
FLAG_CONTINUATION = 0x02

HEADER_SIZE = 10
MAX_CHUNK = 64 * 1024
INITIAL_WINDOW = 256 * 1024

_HEADER = struct.Struct(">IBBI")


@dataclass(frozen=True)
class Frame:
    stream_id: int
    type: int
    flags: int
    payload: bytes

    def encode(self) -> bytes:
        return _HEADER.pack(
            self.stream_id, self.type, self.flags, len(self.payload)
        ) + self.payload

    def json(self) -> dict:
        return json.loads(self.payload.decode("utf-8"))


def encode(stream_id: int, type_: int, payload: bytes = b"", flags: int = 0) -> bytes:
    return Frame(stream_id, type_, flags, payload).encode()


def encode_json(stream_id: int, type_: int, obj: dict, flags: int = 0) -> bytes:
    return encode(
        stream_id, type_, json.dumps(obj, separators=(",", ":")).encode("utf-8"), flags
    )


class FrameDecoder:
    """バイト列ストリーム（デモ WS 等）向けの増分デコーダ。
    DataChannel はメッセージ境界があるので decode_message を使う。"""

    def __init__(self) -> None:
        self._buf = bytearray()

    def feed(self, data: bytes) -> list[Frame]:
        self._buf += data
        frames: list[Frame] = []
        while len(self._buf) >= HEADER_SIZE:
            stream_id, type_, flags, length = _HEADER.unpack(
                bytes(self._buf[:HEADER_SIZE])
            )
            if len(self._buf) < HEADER_SIZE + length:
                break
            payload = bytes(self._buf[HEADER_SIZE : HEADER_SIZE + length])
            del self._buf[: HEADER_SIZE + length]
            frames.append(Frame(stream_id, type_, flags, payload))
        return frames


def decode_message(data: bytes) -> Frame:
    """DataChannel の1メッセージ = 1フレームとして解釈する。"""
    if len(data) < HEADER_SIZE:
        raise ValueError("frame too short")
    stream_id, type_, flags, length = _HEADER.unpack(data[:HEADER_SIZE])
    payload = data[HEADER_SIZE:]
    if len(payload) != length:
        raise ValueError(f"frame length mismatch: header={length} actual={len(payload)}")
    return Frame(stream_id, type_, flags, payload)
