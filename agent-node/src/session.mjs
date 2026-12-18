// DataChannelセッション: 相互認証 (§5.3) + フレーム多重化 (§7) + HTTP/WS中継
import {
  FrameType,
  MAX_CHUNK,
  INITIAL_WINDOW,
  encodeFrame,
  encodeJsonFrame,
  decodeFrames,
  parseJsonPayload,
} from "./frame.mjs";
import { dcProof, verifyDcProof, newNonce } from "./auth.mjs";
import { startHttpRequest, connectUpstreamWs } from "./upstream.mjs";
import { CookieJar } from "./cookies.mjs";

export class Session {
  // transport: {send(Buffer), close(), onMessage(cb), onClose(cb)}
  constructor({ config, resolver, transport, localFp, remoteFp, log = console }) {
    this.config = config;
    this.resolver = resolver;
    this.transport = transport;
    this.localFp = localFp;
    this.remoteFp = remoteFp;
    this.log = log;
    this.authed = false;
    this.ourNonce = newNonce();
    this.peerNonce = null;
    this.streams = new Map();
    this.jar = new CookieJar({
      persistFile: config.persistCookies ? (config.cookieFile ?? "cookies.json") : null,
    });
    this.closed = false;
    transport.onMessage((buf) => this.handleMessage(buf));
    transport.onClose(() => this.close());
  }

  start() {
    this.send(
      encodeJsonFrame(0, FrameType.HELLO, {
        nonce: this.ourNonce,
        localFp: this.localFp,
        remoteFp: this.remoteFp,
        version: 1,
      }),
    );
  }

  send(buf) {
    if (!this.closed) {
      try {
        this.transport.send(buf);
      } catch (err) {
        this.log.error?.("session send failed", err);
        this.close();
      }
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const stream of this.streams.values()) stream.destroy?.();
    this.streams.clear();
    try {
      this.transport.close();
    } catch {}
  }

  handleMessage(buf) {
    let frames;
    try {
      frames = decodeFrames(buf);
    } catch (err) {
      this.log.error?.("bad frame", err);
      this.close();
      return;
    }
    for (const frame of frames) {
      try {
        this.handleFrame(frame);
      } catch (err) {
        this.log.error?.("frame handling failed", err);
        if (frame.streamId) this.sendRst(frame.streamId, "internal", String(err.message ?? err));
      }
    }
  }

  handleFrame(frame) {
    const { streamId, type } = frame;
    switch (type) {
      case FrameType.HELLO:
        return this.onHello(frame);
      case FrameType.HELLO_PROOF:
        return this.onHelloProof(frame);
      case FrameType.PING:
        if (!(frame.flags & 0x02)) {
          this.send(encodeFrame(0, FrameType.PING, Buffer.alloc(0), 0x02));
        }
        return;
      case FrameType.HTTP_HEAD:
        if (!this.requireAuth(streamId)) return;
        return this.onHttpHead(frame);
      case FrameType.WS_OPEN:
        if (!this.requireAuth(streamId)) return;
        return this.onWsOpen(frame);
      case FrameType.DATA:
      case FrameType.WS_MSG:
      case FrameType.EOF:
      case FrameType.WS_CLOSE:
      case FrameType.RST:
      case FrameType.WINDOW_UPDATE: {
        const stream = this.streams.get(streamId);
        if (stream) stream.onFrame(frame);
        return;
      }
      default:
        if (streamId) this.sendRst(streamId, "unknown-type", `type ${type}`);
    }
  }

  requireAuth(streamId) {
    if (this.authed) return true;
    this.sendRst(streamId, "auth-required", "mutual authentication not completed");
    return false;
  }

  onHello(frame) {
    const hello = parseJsonPayload(frame);
    // 相手の見るfpが自分の認識と一致するか（SDP差し替え検出の補助）
    if (
      (hello.localFp && this.remoteFp && hello.localFp !== this.remoteFp) ||
      (hello.remoteFp && this.localFp && hello.remoteFp !== this.localFp)
    ) {
      this.log.error?.("HELLO fingerprint mismatch");
      this.close();
      return;
    }
    this.peerNonce = hello.nonce;
    const proof = dcProof(
      this.config.agentSecret,
      "server",
      this.peerNonce,
      this.localFp,
      this.remoteFp,
    );
    this.send(encodeJsonFrame(0, FrameType.HELLO_PROOF, { proof }));
  }

  onHelloProof(frame) {
    const { proof } = parseJsonPayload(frame);
    const ok = verifyDcProof(
      this.config.agentSecret,
      "connect",
      this.ourNonce,
      this.remoteFp,
      this.localFp,
      proof,
    );
    if (!ok) {
      this.log.error?.("mutual authentication failed");
      this.close();
      return;
    }
    this.authed = true;
    this.log.info?.("session authenticated");
  }

  sendRst(streamId, code, message) {
    this.send(encodeJsonFrame(streamId, FrameType.RST, { code, message }));
  }

  newStream(streamId, kind) {
    if (this.streams.has(streamId)) {
      this.sendRst(streamId, "stream-exists", `stream ${streamId}`);
      return null;
    }
    if (this.streams.size >= (this.config.maxConcurrentStreams ?? 64)) {
      this.sendRst(streamId, "too-many-streams", "maxConcurrentStreams reached");
      return null;
    }
    const stream = new Stream(this, streamId, kind);
    this.streams.set(streamId, stream);
    return stream;
  }

  onHttpHead(frame) {
    const head = parseJsonPayload(frame);
    const stream = this.newStream(frame.streamId, "http");
    if (stream) stream.startHttp(head);
  }

  onWsOpen(frame) {
    const open = parseJsonPayload(frame);
    const stream = this.newStream(frame.streamId, "ws");
    if (stream) stream.startWs(open);
  }
}

class Stream {
  constructor(session, id, kind) {
    this.session = session;
    this.id = id;
    this.kind = kind;
    this.creditOut = INITIAL_WINDOW; // 相手へ送れる残量
    this.outQueue = []; // {type, payload} | {eof:true}
    this.recvWindow = INITIAL_WINDOW; // 相手が送ってよい残量（消費で補充）
    this.pendingIn = []; // 上流準備前に届いたDATA/WS_MSG
    this.req = null;
    this.res = null;
    this.ws = null;
    this.wsOpen = false;
    this.inDone = false; // 相手→自分 EOF/WS_CLOSE
    this.outDone = false; // 自分→相手 EOF/WS_CLOSE 送信済み
    this.destroyed = false;
  }

  // ---- 送信（クレジット制御付き） ----
  enqueue(type, payload) {
    if (this.destroyed || this.outDone) return;
    // 64KiB以下に分割
    if (type === FrameType.DATA && payload.length > MAX_CHUNK) {
      for (let off = 0; off < payload.length; off += MAX_CHUNK) {
        this.outQueue.push({ type, payload: payload.subarray(off, off + MAX_CHUNK) });
      }
    } else {
      this.outQueue.push({ type, payload });
    }
    this.flushOut();
    if (this.outQueue.length > 0) this.res?.pause();
  }

  enqueueEof() {
    this.outQueue.push({ eof: true });
    this.flushOut();
  }

  flushOut() {
    while (this.outQueue.length > 0) {
      const item = this.outQueue[0];
      if (item.eof) {
        this.outQueue.shift();
        this.outDone = true;
        this.session.send(encodeFrame(this.id, FrameType.EOF));
        this.maybeFinish();
        continue;
      }
      if (item.payload.length > this.creditOut) {
        if (this.creditOut <= 0) break;
        // クレジット分だけ切り出して送る（DATAのみ。WS_MSGは分割不可なので待つ）
        if (item.type !== FrameType.DATA) break;
        const part = item.payload.subarray(0, this.creditOut);
        item.payload = item.payload.subarray(this.creditOut);
        this.creditOut = 0;
        this.session.send(encodeFrame(this.id, item.type, part));
        break;
      }
      this.outQueue.shift();
      this.creditOut -= item.payload.length;
      this.session.send(encodeFrame(this.id, item.type, item.payload));
    }
    if (this.outQueue.length === 0 && !this.destroyed) this.res?.resume();
  }

  // ---- 受信 ----
  onFrame(frame) {
    switch (frame.type) {
      case FrameType.DATA:
      case FrameType.WS_MSG: {
        this.recvWindow -= frame.payload.length;
        if (this.recvWindow < -MAX_CHUNK) {
          this.fail("flow-control", "peer exceeded window");
          return;
        }
        if (this.kind === "http" && this.req) {
          this.writeToReq(frame.payload);
        } else if (this.kind === "ws" && this.wsOpen) {
          this.sendToWs(frame.payload);
          this.grantCredit(frame.payload.length);
        } else {
          this.pendingIn.push(frame.payload);
        }
        return;
      }
      case FrameType.EOF: {
        this.inDone = true;
        if (this.req) this.req.end();
        else this.pendingEof = true;
        this.maybeFinish();
        return;
      }
      case FrameType.WS_CLOSE: {
        this.inDone = true;
        let code = 1000, reason = "";
        try {
          ({ code = 1000, reason = "" } = parseJsonPayload(frame));
        } catch {}
        if (this.ws && this.ws.readyState <= 1) {
          try { this.ws.close(code, reason); } catch { this.ws.terminate(); }
        }
        this.maybeFinish();
        return;
      }
      case FrameType.RST:
        this.destroy();
        return;
      case FrameType.WINDOW_UPDATE: {
        if (frame.payload.length >= 4) {
          this.creditOut += frame.payload.readUInt32BE(0);
          this.flushOut();
        }
        return;
      }
    }
  }

  grantCredit(n) {
    if (n <= 0 || this.destroyed) return;
    this.recvWindow += n;
    const payload = Buffer.alloc(4);
    payload.writeUInt32BE(n >>> 0, 0);
    this.session.send(encodeFrame(this.id, FrameType.WINDOW_UPDATE, payload));
  }

  writeToReq(payload) {
    const ok = this.req.write(payload);
    if (ok) {
      this.grantCredit(payload.length);
    } else {
      this.req.once("drain", () => this.grantCredit(payload.length));
    }
  }

  sendToWs(payload) {
    if (payload.length < 1) return;
    const isBinary = payload[0] === 1;
    const data = payload.subarray(1);
    this.ws.send(isBinary ? data : data.toString("utf8"), { binary: isBinary });
  }

  flushPendingIn() {
    const pending = this.pendingIn;
    this.pendingIn = [];
    for (const payload of pending) {
      if (this.kind === "http" && this.req) this.writeToReq(payload);
      else if (this.kind === "ws" && this.wsOpen) {
        this.sendToWs(payload);
        this.grantCredit(payload.length);
      }
    }
    if (this.pendingEof && this.req) this.req.end();
  }

  // ---- HTTP ----
  async startHttp(head) {
    const { config, resolver, jar } = this.session;
    try {
      const { req, response } = await startHttpRequest({
        method: head.method,
        url: head.url,
        headers: head.headers,
        policy: config.policy,
        resolver,
        jar,
      });
      if (this.destroyed) {
        req.destroy();
        return;
      }
      this.req = req;
      this.flushPendingIn();
      const { status, statusText, headers, res } = await response;
      if (this.destroyed) {
        res.destroy();
        return;
      }
      this.res = res;
      this.session.send(
        encodeJsonFrame(this.id, FrameType.HTTP_HEAD, { status, statusText, headers }),
      );
      res.on("data", (chunk) => this.enqueue(FrameType.DATA, chunk));
      res.on("end", () => this.enqueueEof());
      res.on("error", (err) => this.fail(err.code ?? "upstream-error", err.message));
    } catch (err) {
      this.fail(err.code ?? "upstream-error", err.message);
    }
  }

  // ---- WS ----
  async startWs(open) {
    const { config, resolver, jar } = this.session;
    try {
      const ws = await connectUpstreamWs({
        url: open.url,
        protocols: open.protocols,
        headers: open.headers,
        policy: config.policy,
        resolver,
        jar,
      });
      if (this.destroyed) {
        ws.terminate();
        return;
      }
      this.ws = ws;
      ws.once("open", () => {
        this.wsOpen = true;
        const headers = ws.protocol ? [["sec-websocket-protocol", ws.protocol]] : [];
        this.session.send(
          encodeJsonFrame(this.id, FrameType.HTTP_HEAD, {
            status: 101,
            statusText: "Switching Protocols",
            headers,
          }),
        );
        this.flushPendingIn();
      });
      ws.on("message", (data, isBinary) => {
        const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
        const payload = Buffer.concat([Buffer.from([isBinary ? 1 : 0]), body]);
        this.enqueue(FrameType.WS_MSG, payload);
      });
      ws.once("close", (code, reason) => {
        if (!this.outDone && !this.destroyed) {
          this.outDone = true;
          this.session.send(
            encodeJsonFrame(this.id, FrameType.WS_CLOSE, {
              code: code || 1000,
              reason: reason?.toString() ?? "",
            }),
          );
        }
        this.inDone = true;
        this.maybeFinish();
      });
      ws.once("error", (err) => {
        if (!this.wsOpen) this.fail(err.code ?? "ws-error", err.message);
      });
    } catch (err) {
      this.fail(err.code ?? "ws-error", err.message);
    }
  }

  fail(code, message) {
    if (this.destroyed) return;
    this.session.sendRst(this.id, code, message);
    this.destroy();
  }

  maybeFinish() {
    if (this.inDone && this.outDone) this.destroy();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.outQueue = [];
    try { this.req?.destroy(); } catch {}
    try { this.res?.destroy(); } catch {}
    try { this.ws?.terminate(); } catch {}
    this.session.streams.delete(this.id);
  }
}
