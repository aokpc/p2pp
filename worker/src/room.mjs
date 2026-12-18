// Room Durable Object: /connect/<roomId> と /server/<roomId> のペアリング（DESIGN §3.2/§3.3）
import {
  CLOSE_AUTH, CLOSE_REPLACED, CLOSE_SIGNALING_TIMEOUT,
  authTimeoutMs, checkAuthMessage, makeChallenge,
} from "./auth.mjs";
import { envInt, randomB64url } from "./util.mjs";

const SIGNALING_TYPES = new Set(["offer", "answer", "ice", "bye", "error"]);
const MAX_MSG_BYTES = 64 * 1024;

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.timers = new Map(); // ws -> timeout id 群（hibernation 中は消えるため期限は attachment でも判定）
  }

  connectMaxMs() {
    return envInt(this.env, "CONNECT_MAX_MS", 30000);
  }

  pingMs() {
    return envInt(this.env, "ROOM_PING_MS", 60000);
  }

  // agent 常駐 WS へ毎分 ping（pong は求めない）。agent は2分以上
  // ping が来なければ死活不良として再接続する。
  async alarm() {
    const server = this.authedServer();
    if (!server) return;
    this.sendJson(server, { type: "ping" });
    await this.ctx.storage.setAlarm(Date.now() + this.pingMs());
  }

  async fetch(request) {
    const url = new URL(request.url);
    const role = url.searchParams.get("role");
    const roomId = url.searchParams.get("roomId");
    const ipHash = url.searchParams.get("ipHash") || "-";
    if (role !== "connect" && role !== "server") return new Response("bad role", { status: 400 });
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("websocket required", { status: 426 });
    }
    if (!this.env.PRODUCT_KEY) return new Response("PRODUCT_KEY not configured", { status: 500 });

    // IP 単位の接続試行レート制限（room 内集計: 60回/分）
    if (!(await this.checkAttemptRate(ipHash))) {
      return new Response("rate limited", { status: 429 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const { nonce, exp, message } = makeChallenge(this.env);
    const att = {
      role, roomId, nonce, exp,
      authed: false,
      sessionId: role === "connect" ? randomB64url(16) : null,
      authAt: 0,
      deadline: 0, // connect: 認証完了+30秒
    };
    this.ctx.acceptWebSocket(server, [role]);
    server.serializeAttachment(att);
    server.send(message);
    this.armTimer(server, authTimeoutMs(this.env) + 100, () => {
      const a = server.deserializeAttachment();
      if (a && !a.authed) this.closeWs(server, CLOSE_AUTH, "auth timeout");
    });
    return new Response(null, { status: 101, webSocket: client });
  }

  async checkAttemptRate(ipHash) {
    const limit = envInt(this.env, "ROOM_ATTEMPT_LIMIT_PER_MIN", 60);
    const key = "attempts:" + ipHash;
    const now = Date.now();
    const cur = (await this.ctx.storage.get(key)) || { count: 0, windowStart: now };
    if (now - cur.windowStart >= 60000) {
      cur.count = 0;
      cur.windowStart = now;
    }
    cur.count++;
    await this.ctx.storage.put(key, cur);
    return cur.count <= limit;
  }

  armTimer(ws, ms, fn) {
    const id = setTimeout(fn, ms);
    if (!this.timers.has(ws)) this.timers.set(ws, new Set());
    this.timers.get(ws).add(id);
  }

  closeWs(ws, code, reason) {
    try { ws.close(code, reason); } catch { /* already closed */ }
  }

  sockets(role) {
    return this.ctx.getWebSockets(role);
  }

  authedServer() {
    return this.sockets("server").find((ws) => ws.deserializeAttachment()?.authed) || null;
  }

  authedConnect(sessionId) {
    return this.sockets("connect").find((ws) => {
      const a = ws.deserializeAttachment();
      return a?.authed && a.sessionId === sessionId;
    }) || null;
  }

  sendJson(ws, obj) {
    try { ws.send(JSON.stringify(obj)); } catch { /* ignore */ }
  }

  async webSocketMessage(ws, message) {
    const att = ws.deserializeAttachment();
    if (!att) return this.closeWs(ws, CLOSE_AUTH, "no state");
    const text = typeof message === "string" ? message : new TextDecoder().decode(message);
    if (new TextEncoder().encode(text).length > MAX_MSG_BYTES) {
      return this.closeWs(ws, 4413, "message too large");
    }

    if (!att.authed) {
      const ok = await checkAuthMessage(this.env, att, text);
      if (!ok) return this.closeWs(ws, CLOSE_AUTH, "auth failed");
      att.authed = true;
      att.nonce = ""; // 単回使用
      att.authAt = Date.now();
      if (att.role === "connect") att.deadline = att.authAt + this.connectMaxMs();
      ws.serializeAttachment(att);
      this.onAuthed(ws, att);
      return;
    }

    // connect の30秒期限（タイマー消失時のバックストップ）
    if (att.role === "connect" && att.deadline && Date.now() > att.deadline) {
      return this.closeWs(ws, CLOSE_SIGNALING_TIMEOUT, "signaling timeout");
    }

    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || !SIGNALING_TYPES.has(msg.type)) return;

    if (att.role === "connect") {
      const server = this.authedServer();
      if (!server) {
        this.sendJson(ws, { type: "error", code: "agent-offline" });
        return;
      }
      msg.sessionId = att.sessionId; // 自分の sessionId を強制
      this.sendJson(server, msg);
    } else {
      // server 発は宛先 sessionId 必須
      if (typeof msg.sessionId !== "string" || !msg.sessionId) return;
      const target = this.authedConnect(msg.sessionId);
      if (!target) {
        this.sendJson(ws, { type: "error", code: "unknown-session", sessionId: msg.sessionId });
        return;
      }
      this.sendJson(target, msg);
    }
  }

  onAuthed(ws, att) {
    if (att.role === "server") {
      // 旧 server を蹴る
      for (const other of this.sockets("server")) {
        if (other !== ws && other.deserializeAttachment()?.authed) {
          this.closeWs(other, CLOSE_REPLACED, "replaced");
        }
      }
      this.sendJson(ws, { type: "auth-ok" });
      this.ctx.storage.setAlarm(Date.now() + this.pingMs()).catch(() => {});
      // 待機中 connect に通知
      for (const c of this.sockets("connect")) {
        const a = c.deserializeAttachment();
        if (a?.authed) this.sendJson(ws, { type: "peer-joined", sessionId: a.sessionId });
      }
    } else {
      this.sendJson(ws, { type: "auth-ok", sessionId: att.sessionId });
      const server = this.authedServer();
      if (!server) {
        this.sendJson(ws, { type: "error", code: "agent-offline" });
      } else {
        this.sendJson(server, { type: "peer-joined", sessionId: att.sessionId });
      }
      // 認証完了から30秒で切断
      this.armTimer(ws, this.connectMaxMs(), () => {
        this.closeWs(ws, CLOSE_SIGNALING_TIMEOUT, "signaling timeout");
      });
    }
  }

  async webSocketClose(ws) {
    const att = ws.deserializeAttachment();
    const ids = this.timers.get(ws);
    if (ids) { for (const id of ids) clearTimeout(id); this.timers.delete(ws); }
    if (!att?.authed) return;
    if (att.role === "connect") {
      const server = this.authedServer();
      if (server) this.sendJson(server, { type: "peer-left", sessionId: att.sessionId });
    } else if (att.role === "server") {
      // 置き換えでない server 切断時は待機中 connect へ通知
      if (!this.authedServer()) {
        for (const c of this.sockets("connect")) {
          if (c.deserializeAttachment()?.authed) {
            this.sendJson(c, { type: "error", code: "agent-offline" });
          }
        }
      }
    }
  }

  async webSocketError(ws) {
    await this.webSocketClose(ws);
  }
}
