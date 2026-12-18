"""DNS wire format 生成・解析（A/AAAA/CNAME のみ）。標準ライブラリのみ。"""

from __future__ import annotations

import ipaddress
import secrets
import struct
from dataclasses import dataclass, field

QTYPE_A = 1
QTYPE_CNAME = 5
QTYPE_AAAA = 28
QCLASS_IN = 1

RCODE_NOERROR = 0
RCODE_NXDOMAIN = 3


@dataclass
class Record:
    name: str
    type: int
    ttl: int
    value: str  # A/AAAA: IP 文字列、CNAME: 対象ホスト名


@dataclass
class DnsResponse:
    id: int
    rcode: int
    truncated: bool
    ad: bool  # Authentic Data ビット
    answers: list[Record] = field(default_factory=list)


def encode_name(name: str) -> bytes:
    name = name.rstrip(".")
    if not name:
        return b"\x00"
    out = bytearray()
    for label in name.split("."):
        encoded = label.encode("idna")
        if not (1 <= len(encoded) <= 63):
            raise ValueError(f"bad DNS label: {label!r}")
        out.append(len(encoded))
        out += encoded
    out.append(0)
    if len(out) > 255:
        raise ValueError("DNS name too long")
    return bytes(out)


def build_query(name: str, qtype: int, query_id: int | None = None) -> bytes:
    if query_id is None:
        query_id = secrets.randbelow(65536)
    # flags: RD=1, AD=1（検証結果を返してもらう）
    flags = 0x0100 | 0x0020
    header = struct.pack(">HHHHHH", query_id, flags, 1, 0, 0, 0)
    question = encode_name(name) + struct.pack(">HH", qtype, QCLASS_IN)
    return header + question


def _decode_name(msg: bytes, offset: int) -> tuple[str, int]:
    """圧縮ポインタ対応。戻り値: (名前, 次の読み位置)"""
    labels: list[str] = []
    jumped = False
    next_offset = offset
    seen_pointers = 0
    while True:
        if offset >= len(msg):
            raise ValueError("DNS name out of bounds")
        length = msg[offset]
        if length == 0:
            offset += 1
            if not jumped:
                next_offset = offset
            break
        if length & 0xC0 == 0xC0:
            if offset + 1 >= len(msg):
                raise ValueError("DNS pointer out of bounds")
            pointer = ((length & 0x3F) << 8) | msg[offset + 1]
            if not jumped:
                next_offset = offset + 2
            jumped = True
            seen_pointers += 1
            if seen_pointers > 32:
                raise ValueError("DNS pointer loop")
            offset = pointer
            continue
        if length & 0xC0:
            raise ValueError("bad DNS label type")
        offset += 1
        label = msg[offset : offset + length]
        if len(label) != length:
            raise ValueError("DNS label truncated")
        labels.append(label.decode("idna"))
        offset += length
    return ".".join(labels), next_offset


def parse_response(msg: bytes) -> DnsResponse:
    if len(msg) < 12:
        raise ValueError("DNS response too short")
    qid, flags, qd, an, _ns, _ar = struct.unpack(">HHHHHH", msg[:12])
    offset = 12
    for _ in range(qd):
        _, offset = _decode_name(msg, offset)
        offset += 4
    answers: list[Record] = []
    for _ in range(an):
        name, offset = _decode_name(msg, offset)
        if offset + 10 > len(msg):
            raise ValueError("DNS answer truncated")
        rtype, _rclass, ttl, rdlen = struct.unpack(
            ">HHIH", msg[offset : offset + 10]
        )
        offset += 10
        rdata = msg[offset : offset + rdlen]
        if len(rdata) != rdlen:
            raise ValueError("DNS rdata truncated")
        if rtype == QTYPE_A and rdlen == 4:
            value = str(ipaddress.IPv4Address(rdata))
            answers.append(Record(name, rtype, ttl, value))
        elif rtype == QTYPE_AAAA and rdlen == 16:
            value = str(ipaddress.IPv6Address(rdata))
            answers.append(Record(name, rtype, ttl, value))
        elif rtype == QTYPE_CNAME:
            target, _ = _decode_name(msg, offset)
            answers.append(Record(name, rtype, ttl, target))
        offset += rdlen
    return DnsResponse(
        id=qid,
        rcode=flags & 0x0F,
        truncated=bool(flags & 0x0200),
        ad=bool(flags & 0x0020),
        answers=answers,
    )
