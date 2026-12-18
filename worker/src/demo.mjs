// DemoIp / DemoGlobal Durable Objects: /demo 中継と全制限（DESIGN §4/§4.1）
import {
  CLOSE_AUTH, CLOSE_LIMIT, CLOSE_TIME,
  authTimeoutMs, checkAuthMessage, makeChallenge,
} from "./auth.mjs";
import { FT, FrameParser, encodeFrame, encodeJsonFrame, parseJsonPayload } from "./frame.mjs";
import { envFlag, envInt, isIpLiteral, jstDateString, nextJstMidnight } from "./util.mjs";

const MiB = 1024 * 1024;
const HOP_BY_HOP = new Set([
  "connection", "keep-alive", "proxy-connection", "te", "trailer",
  "transfer-encoding", "upgrade", "proxy-authorization", "proxy-authenticate",
]);
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

function limits(env) {
  return {
    responseMax: envInt(env, "DEMO_RESPONSE_MAX_BYTES", 1 * MiB),
    requestMax: envInt(env, "DEMO_REQUEST_MAX_BYTES", 4 * MiB),
    rateBps: envInt(env, "DEMO_RATE_BPS", 128 * 1024), // 1Mbps
    chunkBytes: envInt(env, "DEMO_CHUNK_BYTES", 32 * 1024),
    wsMaxBytes: envInt(env, "DEMO_WS_MAX_BYTES", 20 * MiB),
    maxMs: envInt(env, "DEMO_MAX_MS", 5 * 60 * 1000),
    notifyMs: envInt(env, "DEMO_TIME_NOTIFY_MS", 10000),
    ipDailyBytes: envInt(env, "DEMO_IP_DAILY_BYTES", 100 * MiB),
    ipDailyConns: envInt(env, "DEMO_IP_DAILY_CONNECTIONS", 20),
    ipConcurrent: envInt(env, "DEMO_IP_CONCURRENT", 2),
    authFailDaily: envInt(env, "DEMO_AUTH_FAIL_DAILY", 20),
    initialWindow: envInt(env, "DEMO_INITIAL_WINDOW", 256 * 1024),
  };
}

// 対象 URL の検証。問題なければ URL、あればエラーコード文字列を返す。
export function validateDemoUrl(env, raw) {
  let url;
  try { url = new URL(raw); } catch { return "bad-url"; }
  const allowHttp = envFlag(env, "DEMO_ALLOW_HTTP"); // テスト専用。本番既定は https のみ
  const allowPrivate = envFlag(env, "DEMO_ALLOW_PRIVATE"); // テスト専用
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) {
    return "https-only";
  }
  if (url.username || url.password) return "bad-url";
  const host = url.hostname.toLowerCase();
  if (!allowPrivate) {
    if (isIpLiteral(host)) return "direct-ip-blocked";
    if (
      host === "localhost" || host.endsWith(".localhost") ||
      host.endsWith(".local") || host.endsWith(".internal") ||
      !host.includes(".")
    ) return "private-blocked";
  }
  return url;
}

function filterHeaders(headers, { request }) {
  const out = [];
  for (const [k, v] of headers || []) {
    const key = String(k).toLowerCase();
    if (HOP_BY_HOP.has(key)) continue;
    if (key === "cookie" || key === "set-cookie") continue;
    if (request && (key === "host" || key === "content-length")) continue;
    if (key.startsWith("cf-") || key.startsWith("x-forwarded-")) continue;
    if (!request && (key === "content-encoding" || key === "content-length")) continue; // fetch が復号済み
    out.push([key, String(v)]);
  }
  return out;
}

export class DemoIp {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.lim = limits(env);
    this.wsState = new Map(); // ws -> 状態（接続中はタイマーがあるため hibernate しない）
  }

  async counters() {
    return (await this.ctx.storage.get("counters")) || { bytes: 0, connections: 0, authFails: 0 };
  }

  async saveCounters(c) {
    await this.ctx.storage.put("counters", c);
    // 翌日以降に掃除
    const alarm = await this.ctx.storage.getAlarm();
    if (!alarm) await this.ctx.storage.setAlarm(nextJstMidnight() + 3600 * 1000);
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }

  async fetch(request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("websocket required", { status: 426 });
    }
    if (!this.env.PRODUCT_KEY) return new Response("PRODUCT_KEY not configured", { status: 500 });

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const { nonce, exp, message } = makeChallenge(this.env);
    const att = { role: "demo", roomId: "-", nonce, exp, authed: false, authAt: 0 };
    this.ctx.acceptWebSocket(server, ["demo"]);
    server.serializeAttachment(att);

    const st = {
      att,
      parser: new FrameParser(),
      streams: new Map(),
      wsBytes: 0,
      tokens: this.lim.chunkBytes, // バーストは1チャンク分
      lastRefill: Date.now(),
      sendChain: Promise.resolve(),
      unreportedGlobal: 0,
      timers: [],
      closed: false,
    };
    this.wsState.set(server, st);

    // 同時接続数（認証前含む）
    const concurrent = this.ctx.getWebSockets("demo").length;
    const counters = await this.counters();
    if (concurrent > this.lim.ipConcurrent || counters.authFails >= this.lim.authFailDaily) {
      try { server.close(CLOSE_LIMIT, "ip limit"); } catch { /* ignore */ }
      return new Response(null, { status: 101, webSocket: client });
    }

    server.send(message);
    st.timers.push(setTimeout(() => {
      if (!st.att.authed) this.closeWs(server, CLOSE_AUTH, "auth timeout");
    }, authTimeoutMs(this.env) + 100));
    return new Response(null, { status: 101, webSocket: client });
  }

  closeWs(ws, code, reason) {
    const st = this.wsState.get(ws);
    if (st) st.closed = true;
    try { ws.close(code, reason); } catch { /* ignore */ }
  }

  async webSocketMessage(ws, message) {
    const st = this.wsState.get(ws);
    if (!st) return this.closeWs(ws, CLOSE_AUTH, "no state");

    if (!st.att.authed) {
      const text = typeof message === "string" ? message : new TextDecoder().decode(message);
      const ok = await checkAuthMessage(this.env, st.att, text);
      if (!ok) {
        const c = await this.counters();
        c.authFails++;
        await this.saveCounters(c);
        return this.closeWs(ws, CLOSE_AUTH, "auth failed");
      }
      // IP 日次接続回数
      const c = await this.counters();
      if (c.connections >= this.lim.ipDailyConns || c.bytes >= this.lim.ipDailyBytes) {
        return this.closeWs(ws, CLOSE_LIMIT, "ip daily limit");
      }
      // 全体上限チェック
      if (await this.globalStopped(0)) {
        return this.closeWs(ws, CLOSE_LIMIT, "demo stopped (global limit)");
      }
      c.connections++;
      await this.saveCounters(c);
      st.att.authed = true;
      st.att.nonce = "";
      st.att.authAt = Date.now();
      ws.serializeAttachment(st.att);
      ws.send(JSON.stringify({ type: "auth-ok" }));
      this.startLifetime(ws, st);
      return;
    }

    // 認証後はバイナリフレームのみ
    if (typeof message === "string") return;
    let frames;
    try {
      frames = st.parser.push(new Uint8Array(message));
    } catch {
      return this.closeWs(ws, 4413, "bad frame");
    }
    for (const frame of frames) {
      this.handleFrame(ws, st, frame).catch(() => { /* stream 側で RST 済み */ });
    }
  }

  startLifetime(ws, st) {
    const deadline = st.att.authAt + this.lim.maxMs;
    const notify = () => {
      const remainSec = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
      try { ws.send(JSON.stringify({ type: "demo-time", remainSec })); } catch { /* ignore */ }
    };
    notify();
    if (this.lim.notifyMs > 0) {
      st.timers.push(setInterval(notify, this.lim.notifyMs));
    }
    st.timers.push(setTimeout(() => {
      this.closeWs(ws, CLOSE_TIME, "demo time limit");
    }, this.lim.maxMs));
  }

  async globalStopped(reportBytes) {
    try {
      const id = this.env.DEMO_GLOBAL.idFromName("global");
      const stub = this.env.DEMO_GLOBAL.get(id);
      const res = await stub.fetch("https://demo-global/report", {
        method: "POST",
        body: JSON.stringify({ bytes: reportBytes }),
      });
      const data = await res.json();
      return !!data.stopped;
    } catch {
      return false; // 概算管理の障害でデモ全体を止めない
    }
  }

  sendFrame(ws, frameBytes) {
    try { ws.send(frameBytes); } catch { /* ignore */ }
  }

  sendRst(ws, streamId, code, message) {
    this.sendFrame(ws, encodeJsonFrame(streamId, FT.RST, { code, message: message || code }));
  }

  async handleFrame(ws, st, frame) {
    const { streamId, type, payload } = frame;
    switch (type) {
      case FT.PING:
        this.sendFrame(ws, encodeFrame(streamId, FT.PING, payload, 0x02));
        return;
      case FT.HELLO:
        this.sendFrame(ws, encodeJsonFrame(0, FT.HELLO, { version: 1, demo: true }));
        return;
      case FT.WS_OPEN:
        this.sendRst(ws, streamId, "ws-not-supported-in-demo");
        return;
      case FT.WINDOW_UPDATE: {
        const credit = payload.length >= 4 ? new DataView(payload.buffer, payload.byteOffset).getUint32(0) : 0;
        // streamId 指定時はそのストリームのみ、0 なら全ストリームへ
        const targets = streamId === 0
          ? [...st.streams.values()]
          : [st.streams.get(streamId)].filter(Boolean);
        for (const s of targets) {
          s.credit += credit;
          const waiters = s.creditWaiters.splice(0);
          for (const w of waiters) w();
        }
        return;
      }
      case FT.HTTP_HEAD: {
        if (streamId === 0 || st.streams.has(streamId)) {
          return this.sendRst(ws, streamId, "bad-stream");
        }
        let head;
        try { head = parseJsonPayload(payload); } catch {
          return this.sendRst(ws, streamId, "bad-head");
        }
        st.streams.set(streamId, {
          head,
          bodyChunks: [],
          bodyBytes: 0,
          credit: this.lim.initialWindow,
          creditWaiters: [],
          abort: new AbortController(),
          done: false,
        });
        return;
      }
      case FT.DATA: {
        const s = st.streams.get(streamId);
        if (!s) return;
        s.bodyBytes += payload.length;
        if (s.bodyBytes > this.lim.requestMax) {
          st.streams.delete(streamId);
          return this.sendRst(ws, streamId, "request-too-large");
        }
        s.bodyChunks.push(payload);
        return;
      }
      case FT.EOF: {
        const s = st.streams.get(streamId);
        if (!s) return;
        await this.runRequest(ws, st, streamId, s);
        return;
      }
      case FT.RST: {
        const s = st.streams.get(streamId);
        if (s) {
          s.abort.abort();
          st.streams.delete(streamId);
        }
        return;
      }
      default:
        this.sendRst(ws, streamId, "unknown-frame-type");
    }
  }

  async runRequest(ws, st, streamId, s) {
    const finish = () => { st.streams.delete(streamId); };
    try {
      const method = String(s.head.method || "GET").toUpperCase();
      if (!METHODS.has(method)) return this.sendRst(ws, streamId, "bad-method"), finish();
      const urlOrErr = validateDemoUrl(this.env, String(s.head.url || ""));
      if (typeof urlOrErr === "string") return this.sendRst(ws, streamId, urlOrErr), finish();
      const url = urlOrErr;

      const headers = new Headers();
      for (const [k, v] of filterHeaders(s.head.headers, { request: true })) {
        try { headers.append(k, v); } catch { /* 不正ヘッダは無視 */ }
      }
      const hasBody = s.bodyBytes > 0 && method !== "GET" && method !== "HEAD";
      let body;
      if (hasBody) {
        body = new Uint8Array(s.bodyBytes);
        let off = 0;
        for (const c of s.bodyChunks) { body.set(c, off); off += c.length; }
      }

      let res;
      try {
        res = await fetch(url.toString(), {
          method,
          headers,
          body,
          redirect: "manual",
          signal: s.abort.signal,
        });
      } catch (e) {
        return this.sendRst(ws, streamId, "upstream-error", String(e?.message || e)), finish();
      }

      const resHeaders = [];
      res.headers.forEach((v, k) => resHeaders.push([k, v]));
      this.sendFrame(ws, encodeJsonFrame(streamId, FT.HTTP_HEAD, {
        status: res.status,
        statusText: res.statusText || "",
        headers: filterHeaders(resHeaders, { request: false }),
      }));

      if (!res.body || method === "HEAD") {
        this.sendFrame(ws, encodeFrame(streamId, FT.EOF));
        return finish();
      }

      const reader = res.body.getReader();
      let sent = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (st.closed) { await reader.cancel().catch(() => {}); return finish(); }
        let chunk = value;
        let truncated = false;
        if (sent + chunk.length > this.lim.responseMax) {
          chunk = chunk.slice(0, this.lim.responseMax - sent);
          truncated = true;
        }
        if (chunk.length > 0) {
          const ok = await this.sendData(ws, st, s, streamId, chunk);
          if (!ok) { await reader.cancel().catch(() => {}); return finish(); }
          sent += chunk.length;
        }
        if (truncated) {
          await reader.cancel().catch(() => {});
          this.sendRst(ws, streamId, "response-too-large", "demo: response exceeds 1MiB");
          return finish();
        }
      }
      this.sendFrame(ws, encodeFrame(streamId, FT.EOF));
      finish();
    } catch (e) {
      if (!st.closed) this.sendRst(ws, streamId, "internal-error", String(e?.message || e));
      finish();
    }
  }

  // クレジット＋トークンバケット＋各種カウンタを通して DATA を送る。
  // 上限到達で WS を切断したら false。
  async sendData(ws, st, s, streamId, bytes) {
    for (let off = 0; off < bytes.length; off += this.lim.chunkBytes) {
      const chunk = bytes.slice(off, off + this.lim.chunkBytes);
      // クレジット待ち
      while (s.credit < chunk.length) {
        if (st.closed) return false;
        await new Promise((resolve) => {
          s.creditWaiters.push(resolve);
          setTimeout(resolve, 1000); // 切断検知用の保険
        });
      }
      s.credit -= chunk.length;
      // トークンバケット＋送信を直列化
      const result = await this.enqueueSend(ws, st, streamId, chunk);
      if (!result) return false;
    }
    return true;
  }

  enqueueSend(ws, st, streamId, chunk) {
    const task = async () => {
      if (st.closed) return false;
      // トークンバケット
      const now = Date.now();
      st.tokens = Math.min(
        this.lim.chunkBytes,
        st.tokens + ((now - st.lastRefill) / 1000) * this.lim.rateBps,
      );
      st.lastRefill = now;
      if (st.tokens < chunk.length) {
        const waitMs = ((chunk.length - st.tokens) / this.lim.rateBps) * 1000;
        await new Promise((r) => setTimeout(r, waitMs));
        st.tokens = 0;
        st.lastRefill = Date.now();
      } else {
        st.tokens -= chunk.length;
      }
      if (st.closed) return false;

      // カウンタ判定
      const counters = await this.counters();
      if (
        st.wsBytes + chunk.length > this.lim.wsMaxBytes ||
        counters.bytes + chunk.length > this.lim.ipDailyBytes
      ) {
        this.closeWs(ws, CLOSE_LIMIT, "demo byte limit");
        return false;
      }
      st.wsBytes += chunk.length;
      counters.bytes += chunk.length;
      await this.saveCounters(counters);
      this.sendFrame(ws, encodeFrame(streamId, FT.DATA, chunk));

      // 全体上限へ 1MiB ごとに報告
      st.unreportedGlobal += chunk.length;
      if (st.unreportedGlobal >= MiB) {
        const report = st.unreportedGlobal;
        st.unreportedGlobal = 0;
        if (await this.globalStopped(report)) {
          this.closeWs(ws, CLOSE_LIMIT, "demo stopped (global limit)");
          return false;
        }
      }
      return true;
    };
    const p = st.sendChain.then(task, task);
    st.sendChain = p.catch(() => {});
    return p;
  }

  async webSocketClose(ws) {
    const st = this.wsState.get(ws);
    if (st) {
      st.closed = true;
      for (const t of st.timers) { clearTimeout(t); clearInterval(t); }
      for (const s of st.streams.values()) {
        s.abort.abort();
        for (const w of s.creditWaiters.splice(0)) w();
      }
      // 未報告分を全体カウンタへ
      if (st.unreportedGlobal > 0) {
        const report = st.unreportedGlobal;
        st.unreportedGlobal = 0;
        this.globalStopped(report).catch(() => {});
      }
      this.wsState.delete(ws);
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}

export class DemoGlobal {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
  }

  async fetch(request) {
    const today = jstDateString();
    let state = (await this.ctx.storage.get("state")) || { date: today, bytes: 0 };
    if (state.date !== today) state = { date: today, bytes: 0 };
    if (request.method === "POST") {
      try {
        const { bytes } = await request.json();
        if (Number.isFinite(bytes) && bytes > 0) state.bytes += bytes;
      } catch { /* ignore */ }
      await this.ctx.storage.put("state", state);
      const alarm = await this.ctx.storage.getAlarm();
      if (!alarm) await this.ctx.storage.setAlarm(nextJstMidnight() + 3600 * 1000);
    }
    const cap = envInt(this.env, "DEMO_GLOBAL_DAILY_BYTES", 2 * 1024 * MiB);
    return Response.json({ date: state.date, bytes: state.bytes, cap, stopped: state.bytes >= cap });
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
