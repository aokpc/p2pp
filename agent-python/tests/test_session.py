"""ローカル HTTP サーバへの中継テスト（実ネットワーク不要）。"""

import asyncio
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from p2p_proxy_agent import framing
from p2p_proxy_agent.config import AgentConfig, DnsConfig
from p2p_proxy_agent.cookies import CookieJar
from p2p_proxy_agent.crypto import dc_proof
from p2p_proxy_agent.policy import Policy
from p2p_proxy_agent.session import Session

SECRET = "test-secret"
LOCAL_FP = "aa:bb"    # agent 側
REMOTE_FP = "cc:dd"   # ブラウザ側


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path == "/hello":
            body = b"hello world"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif self.path == "/set-cookie":
            self.send_response(200)
            self.send_header("Set-Cookie", "sid=xyz; Path=/")
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"ok")
        elif self.path == "/whoami":
            body = (self.headers.get("Cookie") or "none").encode()
            self.send_response(200)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        elif self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "/hello")
            self.send_header("Content-Length", "0")
            self.end_headers()
        else:
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()

    def do_POST(self):
        length = int(self.headers.get("Content-Length") or 0)
        data = self.rfile.read(length) if length else b""
        # chunked の場合は簡易対応
        if self.headers.get("Transfer-Encoding") == "chunked":
            data = b""
            while True:
                size = int(self.rfile.readline().strip(), 16)
                if size == 0:
                    self.rfile.readline()
                    break
                data += self.rfile.read(size)
                self.rfile.readline()
        self.send_response(200)
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class FakeTransport:
    def __init__(self):
        self.frames: list[framing.Frame] = []
        self.cond = asyncio.Condition()

    async def send(self, data: bytes):
        async with self.cond:
            self.frames.append(framing.decode_message(data))
            self.cond.notify_all()

    async def wait_for(self, pred, timeout=5.0):
        async def _wait():
            async with self.cond:
                while True:
                    for f in self.frames:
                        if pred(f):
                            return f
                    await self.cond.wait()

        return await asyncio.wait_for(_wait(), timeout)


class TestSessionRelay(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

        cfg = AgentConfig(
            agent_name="test",
            agent_secret=SECRET,
            product_key="pk",
            policy=Policy(
                allow_direct_ip=True,
                allow_localhost=True,
                allow_http=True,
            ),
            dns=DnsConfig(mode="system"),
        )
        self.transport = FakeTransport()
        self.closed = False
        self.session = Session(
            cfg,
            send=self.transport.send,
            close=lambda: setattr(self, "closed", True),
            local_fp=LOCAL_FP,
            remote_fp=REMOTE_FP,
            jar=CookieJar(),
        )
        await self.session.start()
        # ブラウザ側として相互認証
        hello = await self.transport.wait_for(lambda f: f.type == framing.HELLO)
        our_nonce = hello.json()["nonce"]
        await self.session.handle_message(
            framing.encode_json(
                0, framing.HELLO,
                {"nonce": "browser-nonce", "localFp": REMOTE_FP, "remoteFp": LOCAL_FP},
            )
        )
        proof_frame = await self.transport.wait_for(
            lambda f: f.type == framing.HELLO_PROOF
        )
        expected = dc_proof(SECRET, "server", "browser-nonce", LOCAL_FP, REMOTE_FP)
        self.assertEqual(proof_frame.json()["proof"], expected)
        browser_proof = dc_proof(SECRET, "connect", our_nonce, REMOTE_FP, LOCAL_FP)
        await self.session.handle_message(
            framing.encode_json(0, framing.HELLO_PROOF, {"proof": browser_proof})
        )
        self.assertTrue(self.session.authenticated)
        self.transport.frames.clear()

    async def asyncTearDown(self):
        await self.session.close()
        self.server.shutdown()

    def url(self, path):
        return f"http://127.0.0.1:{self.port}{path}"

    async def request(self, stream_id, method, path, body=b"", headers=None):
        hdrs = headers or []
        if body:
            hdrs = hdrs + [["content-length", str(len(body))]]
        await self.session.handle_message(
            framing.encode_json(
                stream_id, framing.HTTP_HEAD,
                {"method": method, "url": self.url(path), "headers": hdrs},
            )
        )
        if body:
            await self.session.handle_message(
                framing.encode(stream_id, framing.DATA, body)
            )
        await self.session.handle_message(framing.encode(stream_id, framing.EOF))
        await self.transport.wait_for(
            lambda f: f.stream_id == stream_id
            and f.type in (framing.EOF, framing.RST)
        )
        frames = [f for f in self.transport.frames if f.stream_id == stream_id]
        head = next((f for f in frames if f.type == framing.HTTP_HEAD), None)
        data = b"".join(f.payload for f in frames if f.type == framing.DATA)
        rst = next((f for f in frames if f.type == framing.RST), None)
        return head, data, rst

    async def test_get(self):
        head, data, rst = await self.request(1, "GET", "/hello")
        self.assertIsNone(rst)
        self.assertEqual(head.json()["status"], 200)
        self.assertEqual(data, b"hello world")

    async def test_window_update_before_head(self):
        # コントロール側が初期クレジットを HEAD より先に送っても
        # unknown-stream で RST しないこと
        await self.session.handle_message(
            framing.encode(1, framing.WINDOW_UPDATE, (256 * 1024).to_bytes(4, "big"))
        )
        head, data, rst = await self.request(1, "GET", "/hello")
        self.assertIsNone(rst)
        self.assertEqual(head.json()["status"], 200)
        self.assertEqual(data, b"hello world")

    async def test_post_echo(self):
        head, data, rst = await self.request(1, "POST", "/echo", body=b"ping-pong")
        self.assertIsNone(rst)
        self.assertEqual(data, b"ping-pong")

    async def test_cookie_jar(self):
        head, _, _ = await self.request(1, "GET", "/set-cookie")
        header_names = [k.lower() for k, _ in head.json()["headers"]]
        self.assertNotIn("set-cookie", header_names)  # ブラウザへ渡さない
        _, data, _ = await self.request(2, "GET", "/whoami")
        self.assertEqual(data, b"sid=xyz")

    async def test_redirect_not_followed(self):
        head, _, rst = await self.request(1, "GET", "/redirect")
        self.assertIsNone(rst)
        self.assertEqual(head.json()["status"], 302)

    async def test_policy_denied(self):
        # メタデータ IP は常時拒否
        await self.session.handle_message(
            framing.encode_json(
                9, framing.HTTP_HEAD,
                {"method": "GET", "url": "http://169.254.169.254/", "headers": []},
            )
        )
        await self.session.handle_message(framing.encode(9, framing.EOF))
        rst = await self.transport.wait_for(
            lambda f: f.stream_id == 9 and f.type == framing.RST
        )
        self.assertEqual(rst.json()["code"], "policy-denied")


class TestDnsHosts(unittest.IsolatedAsyncioTestCase):
    async def test_hosts_and_localhost(self):
        from p2p_proxy_agent.dns import DnsResolver

        resolver = DnsResolver(
            DnsConfig(mode="doh", hosts={"example.local": "192.168.1.10"})
        )
        self.assertEqual(await resolver.resolve("example.local"), ["192.168.1.10"])
        self.assertEqual(await resolver.resolve("localhost"), ["127.0.0.1", "::1"])
        self.assertEqual(await resolver.resolve("sub.localhost"), ["127.0.0.1", "::1"])


if __name__ == "__main__":
    unittest.main()
