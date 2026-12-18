import base64
import hashlib
import hmac
import struct
import unittest

from p2p_proxy_agent import framing
from p2p_proxy_agent.cookies import CookieJar
from p2p_proxy_agent.crypto import (
    dc_proof,
    product_proof,
    room_id,
    sdp_fingerprint,
    verify_dc_proof,
)
from p2p_proxy_agent.dnswire import (
    QTYPE_A,
    QTYPE_AAAA,
    QTYPE_CNAME,
    build_query,
    encode_name,
    parse_response,
)
from p2p_proxy_agent.policy import Policy, PolicyError


def b64url(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


class TestCrypto(unittest.TestCase):
    def test_room_id_vector(self):
        expected = b64url(hashlib.sha256(b"p2p-web-proxy/room/v1\x00agent1\x00s3cret").digest())
        self.assertEqual(room_id("agent1", "s3cret"), expected)
        self.assertEqual(len(expected), 43)

    def test_product_proof_vector(self):
        key = hashlib.sha256(b"p2p-web-proxy/product/v1\x00pk").digest()
        expected = b64url(
            hmac.new(key, b"auth/v1\x00server\x00ROOM\x00NONCE", hashlib.sha256).digest()
        )
        self.assertEqual(product_proof("pk", "server", "ROOM", "NONCE"), expected)

    def test_dc_proof_roundtrip(self):
        # server が connect の nonce に対して作る proof
        proof = dc_proof("sec", "server", "peer-nonce", "aa:bb", "cc:dd")
        # connect 側の検証（自 nonce=peer-nonce、相手 fp=aa:bb、自 fp=cc:dd）
        self.assertTrue(
            verify_dc_proof("sec", "server", "peer-nonce", "aa:bb", "cc:dd", proof)
        )
        self.assertFalse(
            verify_dc_proof("sec", "server", "peer-nonce", "aa:bb", "ee:ff", proof)
        )
        self.assertFalse(
            verify_dc_proof("wrong", "server", "peer-nonce", "aa:bb", "cc:dd", proof)
        )

    def test_sdp_fingerprint(self):
        sdp = "v=0\r\na=fingerprint:sha-256 AB:CD:EF\r\na=setup:actpass\r\n"
        self.assertEqual(sdp_fingerprint(sdp), "ab:cd:ef")
        self.assertIsNone(sdp_fingerprint("v=0\r\n"))


class TestFraming(unittest.TestCase):
    def test_roundtrip(self):
        data = framing.encode_json(7, framing.HTTP_HEAD, {"method": "GET"})
        frame = framing.decode_message(data)
        self.assertEqual(frame.stream_id, 7)
        self.assertEqual(frame.type, framing.HTTP_HEAD)
        self.assertEqual(frame.json(), {"method": "GET"})

    def test_decoder_split_feed(self):
        blob = framing.encode(1, framing.DATA, b"hello") + framing.encode(
            2, framing.EOF
        )
        dec = framing.FrameDecoder()
        frames = []
        for i in range(len(blob)):
            frames += dec.feed(blob[i : i + 1])
        self.assertEqual([f.stream_id for f in frames], [1, 2])
        self.assertEqual(frames[0].payload, b"hello")

    def test_decode_message_length_mismatch(self):
        with self.assertRaises(ValueError):
            framing.decode_message(framing.encode(1, framing.DATA, b"abc") + b"x")


class TestPolicy(unittest.TestCase):
    def test_default_denies(self):
        p = Policy()
        with self.assertRaises(PolicyError):
            p.check_url("http://example.com/")
        with self.assertRaises(PolicyError):
            p.check_url("https://192.168.1.1/")
        with self.assertRaises(PolicyError):
            p.check_ip("127.0.0.1")
        with self.assertRaises(PolicyError):
            p.check_ip("192.168.0.5")
        self.assertEqual(p.check_ip("93.184.216.34"), "public")

    def test_always_deny(self):
        p = Policy(allow_direct_ip=True, allow_localhost=True, allow_lan=True,
                   allow_http=True)
        for ip in ("169.254.169.254", "169.254.1.1", "224.0.0.1", "0.0.0.0",
                   "255.255.255.255", "fe80::1", "ff02::1", "::", "100.64.1.1"):
            with self.assertRaises(PolicyError, msg=ip):
                p.check_ip(ip)
        self.assertEqual(p.check_ip("127.0.0.1"), "localhost")
        self.assertEqual(p.check_ip("10.0.0.9"), "lan")
        self.assertEqual(p.check_ip("fd00::1"), "lan")
        # IPv4-mapped IPv6 は中身で判定
        with self.assertRaises(PolicyError):
            p.check_ip("::ffff:169.254.169.254")

    def test_check_ips_any_denied(self):
        p = Policy()
        with self.assertRaises(PolicyError):
            p.check_ips(["93.184.216.34", "10.0.0.1"])

    def test_ports(self):
        p = Policy()
        p.check_port(443, ["public"])
        with self.assertRaises(PolicyError):
            p.check_port(8443, ["public"])
        p.check_port(8080, ["localhost"])  # localhost のみなら任意ポート
        with self.assertRaises(PolicyError):
            p.check_port(8080, ["localhost", "public"])


class TestDnsWire(unittest.TestCase):
    def test_build_query(self):
        q = build_query("example.com", QTYPE_A, query_id=0x1234)
        qid, flags, qd, an, ns, ar = struct.unpack(">HHHHHH", q[:12])
        self.assertEqual((qid, qd, an), (0x1234, 1, 0))
        self.assertTrue(flags & 0x0100)  # RD
        self.assertEqual(q[12:], encode_name("example.com") + struct.pack(">HH", 1, 1))

    def _response(self) -> bytes:
        # example.com A 93.184.216.34 (圧縮ポインタ) + CNAME は別名義
        header = struct.pack(">HHHHHH", 0x1234, 0x8180 | 0x20, 1, 2, 0, 0)
        question = encode_name("example.com") + struct.pack(">HH", QTYPE_A, 1)
        answer1 = (
            b"\xc0\x0c"
            + struct.pack(">HHIH", QTYPE_A, 1, 300, 4)
            + bytes([93, 184, 216, 34])
        )
        answer2 = (
            encode_name("www.example.com")
            + struct.pack(">HHIH", QTYPE_CNAME, 1, 60, len(encode_name("example.com")))
            + encode_name("example.com")
        )
        return header + question + answer1 + answer2

    def test_parse_response(self):
        resp = parse_response(self._response())
        self.assertEqual(resp.rcode, 0)
        self.assertTrue(resp.ad)
        self.assertFalse(resp.truncated)
        a = [r for r in resp.answers if r.type == QTYPE_A]
        self.assertEqual(a[0].value, "93.184.216.34")
        self.assertEqual(a[0].ttl, 300)
        cname = [r for r in resp.answers if r.type == QTYPE_CNAME]
        self.assertEqual(cname[0].value, "example.com")

    def test_parse_aaaa(self):
        header = struct.pack(">HHHHHH", 1, 0x8180, 1, 1, 0, 0)
        question = encode_name("example.com") + struct.pack(">HH", QTYPE_AAAA, 1)
        import ipaddress

        answer = (
            b"\xc0\x0c"
            + struct.pack(">HHIH", QTYPE_AAAA, 1, 120, 16)
            + ipaddress.IPv6Address("2606:2800:220:1:248:1893:25c8:1946").packed
        )
        resp = parse_response(header + question + answer)
        self.assertEqual(resp.answers[0].value, "2606:2800:220:1:248:1893:25c8:1946")


class TestCookies(unittest.TestCase):
    def test_store_and_match(self):
        jar = CookieJar()
        jar.store_from_headers(
            "https://example.com/login",
            ["sid=abc; Path=/; Secure", "pref=dark; Domain=example.com; Path=/app"],
        )
        self.assertEqual(jar.cookie_header("https://example.com/"), "sid=abc")
        self.assertIn("pref=dark", jar.cookie_header("https://sub.example.com/app/x"))
        self.assertIsNone(jar.cookie_header("http://example.com/"))  # Secure
        # 期限切れで削除
        jar.store_from_headers("https://example.com/", ["sid=; Path=/; Max-Age=0"])
        self.assertIsNone(jar.cookie_header("https://example.com/"))

    def test_domain_mismatch_ignored(self):
        jar = CookieJar()
        jar.store_from_headers(
            "https://evil.example/", ["x=1; Domain=example.com; Path=/"]
        )
        # Domain 属性が要求ホストに合わないので host-only として保存される
        self.assertIsNone(jar.cookie_header("https://example.com/"))


if __name__ == "__main__":
    unittest.main()
