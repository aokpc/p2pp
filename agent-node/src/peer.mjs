// werift RTCPeerConnection ラッパ: sessionごとに1PC、DataChannelをSessionへ接続
import { RTCPeerConnection } from "werift";
import { Session } from "./session.mjs";
import { fingerprintFromSdp } from "./auth.mjs";

export const ICE_SERVERS = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

export class PeerSession {
  // sendSignaling(obj): シグナリングWSへJSON送信
  constructor({ config, resolver, sessionId, sendSignaling, log = console }) {
    this.config = config;
    this.resolver = resolver;
    this.sessionId = sessionId;
    this.sendSignaling = sendSignaling;
    this.log = log;
    this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.session = null;
    this.pendingIce = [];
    this.remoteDescSet = false;
    this.closed = false;

    this.pc.onIceCandidate.subscribe((candidate) => {
      this.sendSignaling({
        type: "ice",
        sessionId,
        candidate: candidate ? candidate.toJSON() : null,
      });
    });
    this.pc.onDataChannel.subscribe((channel) => this.onChannel(channel));
    this.pc.connectionStateChange.subscribe((state) => {
      this.log.info?.(`[${sessionId}] connectionState=${state}`);
      if (state === "failed" || state === "closed") this.close();
      if (state === "disconnected") {
        this.disconnectTimer = setTimeout(() => this.close(), 10_000);
      } else if (this.disconnectTimer) {
        clearTimeout(this.disconnectTimer);
        this.disconnectTimer = null;
      }
    });
  }

  async handleOffer(sdp) {
    await this.pc.setRemoteDescription({ type: "offer", sdp });
    this.remoteDescSet = true;
    for (const c of this.pendingIce.splice(0)) {
      await this.pc.addIceCandidate(c).catch((e) => this.log.error?.("addIceCandidate", e));
    }
    const answer = await this.pc.createAnswer();
    await this.pc.setLocalDescription(answer);
    this.sendSignaling({
      type: "answer",
      sessionId: this.sessionId,
      sdp: this.pc.localDescription.sdp,
    });
  }

  async handleIce(candidate) {
    if (!candidate) return; // end-of-candidates
    if (!this.remoteDescSet) {
      this.pendingIce.push(candidate);
      return;
    }
    await this.pc.addIceCandidate(candidate).catch((e) => this.log.error?.("addIceCandidate", e));
  }

  onChannel(channel) {
    const localFp = fingerprintFromSdp(this.pc.localDescription?.sdp);
    const remoteFp = fingerprintFromSdp(this.pc.remoteDescription?.sdp);
    const transport = {
      send: (buf) => channel.send(buf),
      close: () => {
        try { channel.close(); } catch {}
      },
      onMessage: (cb) => channel.onMessage.subscribe((data) => cb(Buffer.from(data))),
      onClose: (cb) => {
        channel.onclose = cb;
      },
    };
    this.session = new Session({
      config: this.config,
      resolver: this.resolver,
      transport,
      localFp,
      remoteFp,
      log: this.log,
    });
    if (channel.readyState === "open") {
      this.session.start();
    } else {
      channel.onopen = () => this.session.start();
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.session?.close();
    this.pc.close().catch(() => {});
  }
}
