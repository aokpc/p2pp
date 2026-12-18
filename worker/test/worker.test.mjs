import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import crypto from "node:crypto";
import { Miniflare } from "miniflare";

const PRODUCT_KEY = "test-product-key";
const ROOM_ID = crypto.createHash("sha256").update("room-test").digest("base64url");

// ---------- 上流 HTTP サーバ（デモ中継先） ----------
let upstream;
let upstreamPort;
before(async () => {
  upstream = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    if (u.pathname === "/hello") {
      res.writeHead(200, { "content-type": "text/plain", "set-cookie": "secret=1" });
      res.end("hello demo");
    } else if (u.pathname === "/echo") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          method: req.method,
          cookie: req.headers.cookie || null,
          body: Buffer.concat(chunks).toString(),
        }));
      });
    } else if (u.pathname === "/big") {
      const n = Number(u.searchParams.get("n") || 2 * 1024 * 1024);
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(Buffer.alloc(n, 0x61));
    } else if (u.pathname === "/redirect") {
      res.writeHead(302, { location: "/hello" });
      res.end();
    } else {
      res.writeHead(404);
      res.end("nf");
    }
  });
  await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
  upstreamPort = upstream.address().port;
});
after(() => upstream.close());

// ---------- Miniflare 起動ヘルパ ----------
async function startWorker(extraBindings = {}) {
  const mf = new Miniflare({
    modules: true,
    scriptPath: new URL("../src/index.mjs", import.meta.url).pathname,
    compatibilityDate: "2025-09-01",
    durableObjects: { ROOM: "Room", DEMO_IP: "DemoIp", DEMO_GLOBAL: "DemoGlobal" },
    bindings: {
      PRODUCT_KEY,
      CONTROL_ORIGIN: "https://p2p-proxy.pages.dev",
      ALLOW_IP_FALLBACK: "1",
      DEMO_ALLOW_HTTP: "1",     // テスト専用: ローカル上流への http を許可
      DEMO_ALLOW_PRIVATE: "1",  // テスト専用: localhost 上流を許可
      DEMO_RATE_BPS: "10485760", // テストでは高速化（既定 128KiB/s は別テストで検証）
      ...extraBindings,
    },
  });
  return mf;
}

// ---------- WS クライアントヘルパ ----------
class WsClient {
  constructor(ws) {
    this.ws = ws;
    this.messages = [];
    this.waiters = [];
    this.closeInfo = null;
    this.closeWaiters = [];
    ws.addEventListener("message", (ev) => {
      this.messages.push(ev.data);
      this.waiters = this.waiters.filter((w) => !w(ev.data));
    });
    ws.addEventListener("close", (ev) => {
      this.closeInfo = { code: ev.code, reason: ev.reason };
      for (const w of this.closeWaiters.splice(0)) w(this.closeInfo);
    });
  }
  static async connect(mf, path, headers = {}) {
    const res = await mf.dispatchFetch("http://worker" + path, {
      headers: { Upgrade: "websocket", ...headers },
    });
    if (res.status !== 101 || !res.webSocket) {
      return { status: res.status, client: null };
    }
    res.webSocket.accept();
    return { status: 101, client: new WsClient(res.webSocket) };
  }
  send(data) { this.ws.send(data); }
  // predicate(data) が true になるメッセージを待つ（受信済みも対象）
  waitFor(predicate, timeoutMs = 5000) {
    for (const m of this.messages) if (predicate(m)) return Promise.resolve(m);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("waitFor timeout: " + JSON.stringify(this.messages.map(String).slice(-5)))), timeoutMs);
      this.waiters.push((m) => {
        if (predicate(m)) { clearTimeout(timer); resolve(m); return true; }
        return false;
      });
    });
  }
  waitJson(type, timeoutMs) {
    return this.waitFor((m) => {
      if (typeof m !== "string") return false;
      try { return JSON.parse(m).type === type; } catch { return false; }
    }, timeoutMs).then((m) => JSON.parse(m));
  }
  waitClose(timeoutMs = 5000) {
    if (this.closeInfo) return Promise.resolve(this.closeInfo);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("waitClose timeout")), timeoutMs);
      this.closeWaiters.push((info) => { clearTimeout(timer); resolve(info); });
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

function proofFor(role, roomId, nonce, key = PRODUCT_KEY) {
  const k = crypto.createHash("sha256").update("p2p-web-proxy/product/v1\0" + key).digest();
  return crypto.createHmac("sha256", k)
    .update(`auth/v1\0${role}\0${roomId}\0${nonce}`)
    .digest("base64url");
}

async function authed(mf, path, role, roomId, headers = {}) {
  const { status, client } = await WsClient.connect(mf, path, headers);
  assert.equal(status, 101, `upgrade ${path}`);
  const challenge = await client.waitJson("auth-challenge");
  client.send(JSON.stringify({ type: "auth", proof: proofFor(role, roomId, challenge.nonce) }));
  const ok = await client.waitJson("auth-ok");
  return { client, ok, challenge };
}

// ---------- フレームヘルパ（DESIGN §7） ----------
const FT = { HELLO: 1, HTTP_HEAD: 2, DATA: 3, EOF: 4, RST: 5, WINDOW_UPDATE: 6, WS_OPEN: 7, PING: 10 };
function frame(streamId, type, payload = Buffer.alloc(0)) {
  const body = typeof payload === "string" ? Buffer.from(payload) : payload;
  const out = Buffer.alloc(10 + body.length);
  out.writeUInt32BE(streamId, 0);
  out[4] = type;
  out.writeUInt32BE(body.length, 6);
  body.copy(out, 10);
  return out;
}
function parseFrames(messages) {
  const frames = [];
  for (const m of messages) {
    if (typeof m === "string") continue;
    const buf = Buffer.from(m);
    let off = 0;
    while (off + 10 <= buf.length) {
      const streamId = buf.readUInt32BE(off);
      const type = buf[off + 4];
      const len = buf.readUInt32BE(off + 6);
      frames.push({ streamId, type, payload: buf.subarray(off + 10, off + 10 + len) });
      off += 10 + len;
    }
  }
  return frames;
}
// デモで HTTP リクエストを1本流し、応答フレームを集める
async function demoRequest(client, streamId, head, body) {
  const before = client.messages.length;
  client.send(frame(streamId, FT.HTTP_HEAD, JSON.stringify(head)));
  if (body) client.send(frame(streamId, FT.DATA, Buffer.from(body)));
  client.send(frame(streamId, FT.EOF));
  // WINDOW_UPDATE で十分なクレジットを付与
  const credit = Buffer.alloc(4);
  credit.writeUInt32BE(16 * 1024 * 1024);
  client.send(frame(0, FT.WINDOW_UPDATE, credit));
  await client.waitFor((m) => {
    if (typeof m === "string") return false;
    return parseFrames(client.messages.slice(before))
      .some((f) => f.streamId === streamId && (f.type === FT.EOF || f.type === FT.RST));
  }, 15000);
  return parseFrames(client.messages.slice(before)).filter((f) => f.streamId === streamId);
}
function demoResponse(frames) {
  const head = frames.find((f) => f.type === FT.HTTP_HEAD);
  const data = Buffer.concat(frames.filter((f) => f.type === FT.DATA).map((f) => f.payload));
  const rst = frames.find((f) => f.type === FT.RST);
  return {
    head: head ? JSON.parse(head.payload.toString()) : null,
    data,
    rst: rst ? JSON.parse(rst.payload.toString()) : null,
  };
}

// ---------- ルーティング / Origin ----------
test("health と 404、roomId 形式不正は 404", async () => {
  const mf = await startWorker();
  try {
    const health = await mf.dispatchFetch("http://worker/health");
    assert.equal(health.status, 200);
    assert.equal((await mf.dispatchFetch("http://worker/")).status, 404);
    assert.equal((await mf.dispatchFetch("http://worker/config.js")).status, 404);
    const bad = await WsClient.connect(mf, "/connect/short");
    assert.equal(bad.status, 404);
  } finally { await mf.dispose(); }
});

test("Origin チェック: 不一致は403、一致と無しは許可", async () => {
  const mf = await startWorker();
  try {
    const bad = await WsClient.connect(mf, `/connect/${ROOM_ID}`, { Origin: "https://evil.example" });
    assert.equal(bad.status, 403);
    const badDemo = await WsClient.connect(mf, "/demo", { Origin: "https://evil.example" });
    assert.equal(badDemo.status, 403);
    const good = await authed(mf, `/connect/${ROOM_ID}`, "connect", ROOM_ID,
      { Origin: "https://p2p-proxy.pages.dev" });
    good.client.close();
    // server は Origin 無し（agent）で許可
    const srv = await authed(mf, `/server/${ROOM_ID}`, "server", ROOM_ID);
    srv.client.close();
  } finally { await mf.dispose(); }
});

// ---------- Room 認証・ペアリング ----------
test("認証失敗とリプレイは 4401", async () => {
  const mf = await startWorker();
  try {
    // 誤った proof
    const { client } = await WsClient.connect(mf, `/server/${ROOM_ID}`);
    const ch = await client.waitJson("auth-challenge");
    client.send(JSON.stringify({ type: "auth", proof: proofFor("server", ROOM_ID, ch.nonce, "wrong-key") }));
    assert.equal((await client.waitClose()).code, 4401);

    // 正しい proof を取得し、別接続でリプレイ（nonce が違うので失敗する）
    const a = await WsClient.connect(mf, `/server/${ROOM_ID}`);
    const chA = await a.client.waitJson("auth-challenge");
    const proof = proofFor("server", ROOM_ID, chA.nonce);
    const b = await WsClient.connect(mf, `/server/${ROOM_ID}`);
    await b.client.waitJson("auth-challenge");
    b.client.send(JSON.stringify({ type: "auth", proof }));
    assert.equal((await b.client.waitClose()).code, 4401);
    a.client.close();
  } finally { await mf.dispose(); }
});

test("ペアリング中継と sessionId 強制、agent-offline", async () => {
  const mf = await startWorker();
  try {
    // server 不在で connect → agent-offline
    const lonely = await authed(mf, `/connect/${ROOM_ID}`, "connect", ROOM_ID);
    const err = await lonely.client.waitJson("error");
    assert.equal(err.code, "agent-offline");
    lonely.client.close();

    const srv = await authed(mf, `/server/${ROOM_ID}`, "server", ROOM_ID);
    const cli = await authed(mf, `/connect/${ROOM_ID}`, "connect", ROOM_ID);
    assert.ok(cli.ok.sessionId);
    const joined = await srv.client.waitJson("peer-joined");
    assert.equal(joined.sessionId, cli.ok.sessionId);

    // connect → server: sessionId を偽っても強制される
    cli.client.send(JSON.stringify({ type: "offer", sdp: "v=0...", sessionId: "forged" }));
    const offer = await srv.client.waitJson("offer");
    assert.equal(offer.sdp, "v=0...");
    assert.equal(offer.sessionId, cli.ok.sessionId);

    // server → connect: 宛先 sessionId 必須
    srv.client.send(JSON.stringify({ type: "answer", sdp: "v=0 ans", sessionId: cli.ok.sessionId }));
    const answer = await cli.client.waitJson("answer");
    assert.equal(answer.sdp, "v=0 ans");

    // 不明 sessionId 宛はエラー返信
    srv.client.send(JSON.stringify({ type: "ice", candidate: {}, sessionId: "nope" }));
    const unknown = await srv.client.waitJson("error");
    assert.equal(unknown.code, "unknown-session");

    cli.client.close();
    srv.client.close();
  } finally { await mf.dispose(); }
});

test("server 再登録で旧接続が切断される", async () => {
  const mf = await startWorker();
  try {
    const first = await authed(mf, `/server/${ROOM_ID}`, "server", ROOM_ID);
    const second = await authed(mf, `/server/${ROOM_ID}`, "server", ROOM_ID);
    assert.equal((await first.client.waitClose()).code, 4409);
    second.client.close();
  } finally { await mf.dispose(); }
});

test("connect WS は認証後 CONNECT_MAX_MS で切断", async () => {
  const mf = await startWorker({ CONNECT_MAX_MS: "300" });
  try {
    const cli = await authed(mf, `/connect/${ROOM_ID}`, "connect", ROOM_ID);
    assert.equal((await cli.client.waitClose()).code, 4430);
  } finally { await mf.dispose(); }
});

// ---------- デモ中継 ----------
test("デモ中継: GET/POST、Cookie 除去、WS_OPEN 拒否", async () => {
  const mf = await startWorker();
  try {
    const { client } = await authed(mf, "/demo", "demo", "-");
    const time = await client.waitJson("demo-time");
    assert.ok(time.remainSec > 0 && time.remainSec <= 300);

    const frames = await demoRequest(client, 1, {
      method: "GET",
      url: `http://localhost:${upstreamPort}/hello`,
      headers: [["cookie", "a=b"]],
    });
    const res = demoResponse(frames);
    assert.equal(res.head.status, 200);
    assert.equal(res.data.toString(), "hello demo");
    assert.ok(!res.head.headers.some(([k]) => k === "set-cookie"), "set-cookie removed");

    const frames2 = await demoRequest(client, 2, {
      method: "POST",
      url: `http://localhost:${upstreamPort}/echo`,
      headers: [["content-type", "text/plain"], ["cookie", "a=b"]],
    }, "post-body");
    const res2 = demoResponse(frames2);
    const echoed = JSON.parse(res2.data.toString());
    assert.equal(echoed.method, "POST");
    assert.equal(echoed.body, "post-body");
    assert.equal(echoed.cookie, null, "cookie header stripped");

    client.send(frame(3, FT.WS_OPEN, JSON.stringify({ url: "wss://example.com/" })));
    await client.waitFor((m) => typeof m !== "string" &&
      parseFrames([m]).some((f) => f.type === FT.RST));
    const rst = parseFrames(client.messages).find((f) => f.type === FT.RST && f.streamId === 3);
    assert.equal(JSON.parse(rst.payload.toString()).code, "ws-not-supported-in-demo");
    client.close();
  } finally { await mf.dispose(); }
});

test("デモ中継: リダイレクトを追わず 302 を返す", async () => {
  const mf = await startWorker();
  try {
    const { client } = await authed(mf, "/demo", "demo", "-");
    const res = demoResponse(await demoRequest(client, 1, {
      method: "GET", url: `http://localhost:${upstreamPort}/redirect`, headers: [],
    }));
    assert.equal(res.head.status, 302);
    assert.ok(res.head.headers.some(([k, v]) => k === "location" && v === "/hello"));
    client.close();
  } finally { await mf.dispose(); }
});

test("デモ制限: https のみ・直接IP遮断（本番既定）", async () => {
  const mf = await startWorker({ DEMO_ALLOW_HTTP: "0", DEMO_ALLOW_PRIVATE: "0" });
  try {
    const { client } = await authed(mf, "/demo", "demo", "-");
    let res = demoResponse(await demoRequest(client, 1, {
      method: "GET", url: "http://example.com/", headers: [],
    }));
    assert.equal(res.rst.code, "https-only");
    res = demoResponse(await demoRequest(client, 2, {
      method: "GET", url: "https://127.0.0.1/admin", headers: [],
    }));
    assert.equal(res.rst.code, "direct-ip-blocked");
    res = demoResponse(await demoRequest(client, 3, {
      method: "GET", url: "https://localhost/admin", headers: [],
    }));
    assert.equal(res.rst.code, "private-blocked");
    client.close();
  } finally { await mf.dispose(); }
});

test("デモ制限: 応答 1MiB 打ち切り", async () => {
  const mf = await startWorker();
  try {
    const { client } = await authed(mf, "/demo", "demo", "-");
    const res = demoResponse(await demoRequest(client, 1, {
      method: "GET", url: `http://localhost:${upstreamPort}/big?n=${2 * 1024 * 1024}`, headers: [],
    }));
    assert.equal(res.data.length, 1024 * 1024);
    assert.equal(res.rst.code, "response-too-large");
    client.close();
  } finally { await mf.dispose(); }
});

test("デモ制限: 1Mbps スロットル実測", async () => {
  const mf = await startWorker({ DEMO_RATE_BPS: "131072" }); // 設計既定値
  try {
    const { client } = await authed(mf, "/demo", "demo", "-");
    const start = Date.now();
    const res = demoResponse(await demoRequest(client, 1, {
      method: "GET", url: `http://localhost:${upstreamPort}/big?n=${128 * 1024}`, headers: [],
    }));
    const elapsed = Date.now() - start;
    assert.equal(res.data.length, 128 * 1024);
    // 先頭32KiBは即時、残り96KiBは 250ms×3 = 750ms 程度かかる
    assert.ok(elapsed >= 600, `elapsed ${elapsed}ms should be >= 600ms`);
    assert.ok(elapsed < 5000, `elapsed ${elapsed}ms too slow`);
    client.close();
  } finally { await mf.dispose(); }
});

test("デモ制限: IP 日次上限カウンタ（再接続でも残る）", async () => {
  const mf = await startWorker({ DEMO_IP_DAILY_BYTES: "10000" });
  try {
    const first = await authed(mf, "/demo", "demo", "-");
    const res = demoResponse(await demoRequest(first.client, 1, {
      method: "GET", url: `http://localhost:${upstreamPort}/big?n=8000`, headers: [],
    }));
    assert.equal(res.data.length, 8000);
    first.client.close();

    // 再接続してもカウンタは残り、残り2000Bを超える転送で切断される
    const second = await authed(mf, "/demo", "demo", "-");
    second.client.send(frame(1, FT.HTTP_HEAD, JSON.stringify({
      method: "GET", url: `http://localhost:${upstreamPort}/big?n=8000`, headers: [],
    })));
    second.client.send(frame(1, FT.EOF));
    const credit = Buffer.alloc(4);
    credit.writeUInt32BE(16 * 1024 * 1024);
    second.client.send(frame(0, FT.WINDOW_UPDATE, credit));
    assert.equal((await second.client.waitClose(10000)).code, 4429);
  } finally { await mf.dispose(); }
});

test("デモ制限: IP 日次接続回数と同時接続", async () => {
  const mf = await startWorker({ DEMO_IP_DAILY_CONNECTIONS: "1" });
  try {
    const first = await authed(mf, "/demo", "demo", "-");
    first.client.close();
    const { client } = await WsClient.connect(mf, "/demo");
    const ch = await client.waitJson("auth-challenge");
    client.send(JSON.stringify({ type: "auth", proof: proofFor("demo", "-", ch.nonce) }));
    assert.equal((await client.waitClose()).code, 4429);
  } finally { await mf.dispose(); }
});

test("デモ制限: 5分切断（短縮 env で検証）と残り時間通知", async () => {
  const mf = await startWorker({ DEMO_MAX_MS: "600", DEMO_TIME_NOTIFY_MS: "150" });
  try {
    const { client } = await authed(mf, "/demo", "demo", "-");
    const t1 = await client.waitJson("demo-time");
    assert.ok(t1.remainSec >= 0);
    assert.equal((await client.waitClose()).code, 4408);
    const notices = client.messages
      .filter((m) => typeof m === "string")
      .map((m) => JSON.parse(m))
      .filter((m) => m.type === "demo-time");
    assert.ok(notices.length >= 2, `demo-time notices: ${notices.length}`);
  } finally { await mf.dispose(); }
});

test("Room: server へ ping を周期送信する", async () => {
  const mf = await startWorker({ ROOM_PING_MS: "200" });
  try {
    const { client } = await authed(mf, `/server/${ROOM_ID}`, "server", ROOM_ID);
    await client.waitJson("ping", 3000);
    client.close();
  } finally { await mf.dispose(); }
});
