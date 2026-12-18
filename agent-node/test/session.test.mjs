import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import zlib from "node:zlib";
import { WebSocketServer } from "ws";
import { Session } from "../src/session.mjs";
import { Resolver } from "../src/dns.mjs";
import { dcProof } from "../src/auth.mjs";
import {
  FrameType,
  encodeFrame,
  encodeJsonFrame,
  decodeFrames,
} from "../src/frame.mjs";

const SECRET = "test-secret";
const LOCAL_FP = "aa:bb";
const REMOTE_FP = "cc:dd";

let server;
let port;
let wss;

before(async () => {
  server = http.createServer((req, res) => {
    if (req.url === "/hello") {
      res.writeHead(200, { "content-type": "text/plain", "set-cookie": "sid=abc; Path=/" });
      res.end("hello world");
    } else if (req.url === "/echo-cookie") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(req.headers.cookie ?? "(none)");
    } else if (req.url === "/echo-body") {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/octet-stream" });
        res.end(Buffer.concat(chunks));
      });
    } else if (req.url === "/gzip") {
      res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
      res.end(zlib.gzipSync("gzipped hello"));
    } else if (req.url === "/redirect") {
      res.writeHead(302, { location: "/hello" });
      res.end();
    } else {
      res.writeHead(404);
      res.end("not found");
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  wss = new WebSocketServer({ server, path: "/ws" });
  wss.on("connection", (ws) => {
    ws.on("message", (data, isBinary) => ws.send(data, { binary: isBinary }));
  });
});

after(() => {
  wss.close();
  server.close();
});

function makeSession(policyOverrides = {}) {
  const sent = [];
  let onMessage = null;
  const transport = {
    send: (buf) => sent.push(...decodeFrames(buf)),
    close: () => {},
    onMessage: (cb) => { onMessage = cb; },
    onClose: () => {},
  };
  const config = {
    agentName: "test",
    agentSecret: SECRET,
    productKey: "prod",
    policy: {
      allowDirectIp: false,
      allowLocalhost: true,
      allowLan: false,
      allowHttp: true,
      allowPorts: [80, 443],
      ...policyOverrides,
    },
    maxConcurrentStreams: 64,
    persistCookies: false,
  };
  const session = new Session({
    config,
    resolver: new Resolver({ mode: "system" }),
    transport,
    localFp: LOCAL_FP,
    remoteFp: REMOTE_FP,
    log: { info() {}, error() {} },
  });
  const inject = (buf) => onMessage(buf);
  const waitFor = async (pred, timeoutMs = 3000) => {
    const start = Date.now();
    for (;;) {
      const found = sent.find(pred);
      if (found) return found;
      if (Date.now() - start > timeoutMs) throw new Error("waitFor timeout");
      await new Promise((r) => setTimeout(r, 5));
    }
  };
  return { session, sent, inject, waitFor };
}

async function authenticate({ session, sent, inject, waitFor }) {
  session.start();
  const hello = await waitFor((f) => f.type === FrameType.HELLO);
  const agentNonce = JSON.parse(hello.payload.toString()).nonce;
  inject(
    encodeJsonFrame(0, FrameType.HELLO, {
      nonce: "peernonce",
      localFp: REMOTE_FP,
      remoteFp: LOCAL_FP,
      version: 1,
    }),
  );
  const proofFrame = await waitFor((f) => f.type === FrameType.HELLO_PROOF);
  const { proof } = JSON.parse(proofFrame.payload.toString());
  assert.equal(proof, dcProof(SECRET, "server", "peernonce", LOCAL_FP, REMOTE_FP));
  inject(
    encodeJsonFrame(0, FrameType.HELLO_PROOF, {
      proof: dcProof(SECRET, "connect", agentNonce, REMOTE_FP, LOCAL_FP),
    }),
  );
  assert.equal(session.authed, true);
  sent.length = 0;
}

async function httpRequest(ctx, streamId, method, path, body = null) {
  ctx.inject(
    encodeJsonFrame(streamId, FrameType.HTTP_HEAD, {
      method,
      url: `http://localhost:${port}${path}`,
      headers: body ? [["content-length", String(body.length)]] : [],
    }),
  );
  if (body) ctx.inject(encodeFrame(streamId, FrameType.DATA, body));
  ctx.inject(encodeFrame(streamId, FrameType.EOF));
  const head = await ctx.waitFor(
    (f) => f.streamId === streamId && f.type === FrameType.HTTP_HEAD,
  );
  await ctx.waitFor((f) => f.streamId === streamId && f.type === FrameType.EOF);
  const data = Buffer.concat(
    ctx.sent
      .filter((f) => f.streamId === streamId && f.type === FrameType.DATA)
      .map((f) => f.payload),
  );
  return { head: JSON.parse(head.payload.toString()), data };
}

test("相互認証前はHTTPを受け付けない", async () => {
  const ctx = makeSession();
  ctx.session.start();
  ctx.inject(
    encodeJsonFrame(1, FrameType.HTTP_HEAD, {
      method: "GET",
      url: `http://localhost:${port}/hello`,
      headers: [],
    }),
  );
  const rst = await ctx.waitFor((f) => f.type === FrameType.RST);
  assert.equal(JSON.parse(rst.payload.toString()).code, "auth-required");
});

test("相互認証: 誤ったproofで切断", async () => {
  const ctx = makeSession();
  let closed = false;
  ctx.session.transport.close = () => { closed = true; };
  ctx.session.start();
  ctx.inject(
    encodeJsonFrame(0, FrameType.HELLO_PROOF, { proof: "bogus" }),
  );
  assert.equal(ctx.session.authed, false);
  assert.equal(closed, true);
});

test("HTTP中継: GET + Set-Cookieは渡さずjar保存、次回Cookie付与", async () => {
  const ctx = makeSession();
  await authenticate(ctx);
  const r1 = await httpRequest(ctx, 1, "GET", "/hello");
  assert.equal(r1.head.status, 200);
  assert.equal(r1.data.toString(), "hello world");
  assert.ok(
    !r1.head.headers.some(([k]) => k.toLowerCase() === "set-cookie"),
    "set-cookie must not be forwarded",
  );
  ctx.sent.length = 0;
  const r2 = await httpRequest(ctx, 3, "GET", "/echo-cookie");
  assert.equal(r2.data.toString(), "sid=abc");
});

test("HTTP中継: POSTボディ往復", async () => {
  const ctx = makeSession();
  await authenticate(ctx);
  const body = Buffer.alloc(300 * 1024, 0x61); // 初期ウィンドウ超え
  // クレジット補充に応答しながら送る簡易クライアント
  ctx.inject(
    encodeJsonFrame(1, FrameType.HTTP_HEAD, {
      method: "POST",
      url: `http://localhost:${port}/echo-body`,
      headers: [["content-length", String(body.length)]],
    }),
  );
  let credit = 256 * 1024;
  let sentBytes = 0;
  let seen = 0;
  const deadline = Date.now() + 5000;
  while (sentBytes < body.length) {
    // WINDOW_UPDATEを回収
    for (; seen < ctx.sent.length; seen++) {
      const f = ctx.sent[seen];
      if (f.type === FrameType.WINDOW_UPDATE) credit += f.payload.readUInt32BE(0);
    }
    if (credit > 0) {
      const n = Math.min(credit, 64 * 1024, body.length - sentBytes);
      ctx.inject(encodeFrame(1, FrameType.DATA, body.subarray(sentBytes, sentBytes + n)));
      sentBytes += n;
      credit -= n;
    } else {
      if (Date.now() > deadline) throw new Error("upload stall");
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  ctx.inject(encodeFrame(1, FrameType.EOF));
  // 応答側クレジットも補充する
  const grantTimer = setInterval(() => {
    const payload = Buffer.alloc(4);
    payload.writeUInt32BE(256 * 1024, 0);
    ctx.inject(encodeFrame(1, FrameType.WINDOW_UPDATE, payload));
  }, 10);
  try {
    await ctx.waitFor((f) => f.streamId === 1 && f.type === FrameType.EOF, 5000);
  } finally {
    clearInterval(grantTimer);
  }
  const data = Buffer.concat(
    ctx.sent.filter((f) => f.streamId === 1 && f.type === FrameType.DATA).map((f) => f.payload),
  );
  assert.equal(data.length, body.length);
  assert.ok(data.equals(body));
});

test("HTTP中継: リダイレクトは追わない", async () => {
  const ctx = makeSession();
  await authenticate(ctx);
  const r = await httpRequest(ctx, 1, "GET", "/redirect");
  assert.equal(r.head.status, 302);
  assert.ok(r.head.headers.some(([k, v]) => k.toLowerCase() === "location" && v === "/hello"));
});

test("ポリシー: allowLocalhost無効なら遮断", async () => {
  const ctx = makeSession({ allowLocalhost: false });
  await authenticate(ctx);
  ctx.inject(
    encodeJsonFrame(1, FrameType.HTTP_HEAD, {
      method: "GET",
      url: `http://localhost:${port}/hello`,
      headers: [],
    }),
  );
  ctx.inject(encodeFrame(1, FrameType.EOF));
  const rst = await ctx.waitFor((f) => f.streamId === 1 && f.type === FrameType.RST);
  assert.equal(JSON.parse(rst.payload.toString()).code, "policy-localhost");
});

test("WS中継: echo", async () => {
  const ctx = makeSession();
  await authenticate(ctx);
  ctx.inject(
    encodeJsonFrame(1, FrameType.WS_OPEN, {
      url: `ws://localhost:${port}/ws`,
      protocols: [],
      headers: [],
    }),
  );
  const head = await ctx.waitFor(
    (f) => f.streamId === 1 && f.type === FrameType.HTTP_HEAD,
  );
  assert.equal(JSON.parse(head.payload.toString()).status, 101);
  ctx.inject(
    encodeFrame(1, FrameType.WS_MSG, Buffer.concat([Buffer.from([0]), Buffer.from("ping-payload")])),
  );
  const msg = await ctx.waitFor((f) => f.streamId === 1 && f.type === FrameType.WS_MSG);
  assert.equal(msg.payload[0], 0);
  assert.equal(msg.payload.subarray(1).toString(), "ping-payload");
  ctx.inject(encodeJsonFrame(1, FrameType.WS_CLOSE, { code: 1000, reason: "" }));
  await ctx.waitFor((f) => f.streamId === 1 && f.type === FrameType.WS_CLOSE);
});

test("gzip 応答は復号して中継する", async () => {
  const ctx = makeSession();
  await authenticate(ctx);
  const r = await httpRequest(ctx, 21, "GET", "/gzip");
  assert.equal(r.head.status, 200);
  assert.equal(r.data.toString(), "gzipped hello");
  assert.ok(!r.head.headers.some(([k]) => k.toLowerCase() === "content-encoding"));
});
