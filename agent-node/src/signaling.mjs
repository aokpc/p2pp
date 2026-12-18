// シグナリングWS: /server/<roomId> 常駐、認証応答、指数バックオフ再接続、session振り分け
import WebSocket from "ws";
import { roomId, productProof } from "./auth.mjs";
import { PeerSession } from "./peer.mjs";

export class SignalingClient {
  constructor({ config, resolver, log = console, pingTimeoutMs = 120_000 }) {
    this.pingTimeoutMs = pingTimeoutMs;
    this.config = config;
    this.resolver = resolver;
    this.log = log;
    this.room = roomId(config.agentName, config.agentSecret);
    this.url = `${config.serverUrl.replace(/\/$/, "")}/${this.room}`;
    this.peers = new Map(); // sessionId -> PeerSession
    this.ws = null;
    this.stopped = false;
    this.backoffMs = 1000;
  }

  start() {
    this.connect();
  }

  stop() {
    this.stopped = true;
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
    this.ws?.close();
  }

  connect() {
    if (this.stopped) return;
    this.log.info?.(`signaling connect: ${this.url}`);
    const ws = new WebSocket(this.url);
    this.ws = ws;
    let authed = false;
    let lastPingAt = Date.now();
    const watchdog = setInterval(() => {
      if (authed && Date.now() - lastPingAt > this.pingTimeoutMs) {
        this.log.error?.("signaling ping timeout, reconnecting");
        ws.terminate(); // close ハンドラが再接続する
      }
    }, Math.min(5000, this.pingTimeoutMs));
    watchdog.unref?.();

    ws.on("message", async (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      try {
        switch (msg.type) {
          case "auth-challenge": {
            const proof = productProof(
              this.config.productKey,
              "server",
              this.room,
              msg.nonce,
            );
            ws.send(JSON.stringify({ type: "auth", proof }));
            break;
          }
          case "ping":
            lastPingAt = Date.now(); // pong は送らない
            break;
          case "auth-ok":
            authed = true;
            lastPingAt = Date.now();
            this.backoffMs = 1000;
            this.log.info?.("signaling authenticated, waiting for sessions");
            break;
          case "offer": {
            const peer = this.getOrCreatePeer(msg.sessionId);
            await peer.handleOffer(msg.sdp);
            break;
          }
          case "ice": {
            const peer = this.peers.get(msg.sessionId);
            if (peer) await peer.handleIce(msg.candidate);
            break;
          }
          case "bye": {
            const peer = this.peers.get(msg.sessionId);
            if (peer) {
              peer.close();
              this.peers.delete(msg.sessionId);
            }
            break;
          }
          case "error":
            this.log.error?.("signaling error", msg.code ?? msg);
            break;
        }
      } catch (err) {
        this.log.error?.("signaling message handling failed", err);
      }
    });

    ws.on("error", (err) => this.log.error?.("signaling ws error", err.message));
    ws.on("close", (code) => {
      clearInterval(watchdog);
      this.log.info?.(`signaling closed code=${code} authed=${authed}`);
      if (this.stopped) return;
      const delay = Math.min(this.backoffMs, 30_000) * (0.8 + Math.random() * 0.4);
      this.backoffMs = Math.min(this.backoffMs * 2, 30_000);
      setTimeout(() => this.connect(), delay);
    });
  }

  getOrCreatePeer(sessionId) {
    let peer = this.peers.get(sessionId);
    if (!peer) {
      peer = new PeerSession({
        config: this.config,
        resolver: this.resolver,
        sessionId,
        log: this.log,
        sendSignaling: (obj) => {
          if (this.ws?.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify(obj));
          }
        },
      });
      this.peers.set(sessionId, peer);
    }
    return peer;
  }
}
