"use strict";
/* P2P Web Proxy コントロールページ（親ページ）
 * 接続保持（シグナリングWS / RTCDataChannel / デモWS）と、
 * 表示オリジンSW（ブリッジ経由）からのリクエスト中継を担う。
 * 入力済みの agent名・agent secret・product key は localStorage に保存して
 * 次回入力を省く（圭介の指示による）。 */

const _qs = new URLSearchParams(location.search);
const VIEW_ORIGIN =
  _qs.get("view") ||
  (window.__PROXY_CONFIG && window.__PROXY_CONFIG.viewOrigin) ||
  "https://p2p-proxy-view.pages.dev";
const WS_ORIGIN =
  _qs.get("ws") ||
  (window.__PROXY_CONFIG && window.__PROXY_CONFIG.wsOrigin) ||
  "wss://p2p-proxy.aokpcgithub.workers.dev";

const $ = (id) => document.getElementById(id);
const els = {
  modeProd: $("mode-prod"), modeDemo: $("mode-demo"),
  connForm: $("conn-form"), prodFields: $("prod-fields"),
  agentName: $("agent-name"), agentSecret: $("agent-secret"),
  productKey: $("product-key"),
  connectBtn: $("connect-btn"), disconnectBtn: $("disconnect-btn"),
  reconnectBtn: $("reconnect-btn"),
  status: $("status"), demoTime: $("demo-time"),
  backBtn: $("back-btn"), forwardBtn: $("forward-btn"), reloadBtn: $("reload-btn"), swReloadBtn: $("sw-reload-btn"),
  urlForm: $("url-form"), urlBar: $("url-bar"),
  view: $("view"), bridge: $("bridge"),
};

// ---- 定数（DESIGN §7） ----
const T = {
  HELLO: 0x01, HTTP_HEAD: 0x02, DATA: 0x03, EOF: 0x04, RST: 0x05,
  WINDOW_UPDATE: 0x06, WS_OPEN: 0x07, WS_MSG: 0x08, WS_CLOSE: 0x09,
  PING: 0x0a, HELLO_PROOF: 0x0b,
};
const CHUNK_MAX = 64 * 1024;
const INITIAL_CREDIT = 256 * 1024;
const STUN = [
  { urls: "stun:stun.cloudflare.com:3478" },
  { urls: "stun:stun.l.google.com:19302" },
];

// ---- 状態 ----
let mode = "prod"; // "prod" | "demo"
let bridgeReady = false;
let pendingNavUrl = null; // bridge 準備前の遷移を保留
let permalinkUrl = _qs.get("url") || null; // ?url= パーマリンク（接続後に開く）
let currentTargetUrl = "";
let urlBarEditing = false;

// 接続状態。transport: {sendFrame(buf), close(), kind:"dc"|"demo"}
let transport = null;
let transportReady = false; // HTTPストリーム受付可（本番は相互認証後）
let connecting = false;
let secrets = null; // {agentName, agentSecret, productKey} メモリのみ
let streams = new Map(); // streamId -> stream
let nextStreamId = 1; // ブラウザ発は奇数
let releaseLock = null; // Web Locks 解放関数
let demoRemainTimer = null;

// ---- ユーティリティ ----
const enc = new TextEncoder();
const dec = new TextDecoder();

function b64urlFromBytes(bytes) {
  let s = "";
  const b = new Uint8Array(bytes);
  for (let i = 0; i < b.length; i += 0x8000) {
    s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
  }
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlFromString(str) {
  return b64urlFromBytes(enc.encode(str));
}
async function sha256(str) {
  return crypto.subtle.digest("SHA-256", enc.encode(str));
}
async function hmacB64url(keyBytes, msg) {
  const key = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return b64urlFromBytes(sig);
}
function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function setStatus(text, cls) {
  els.status.textContent = text;
  els.status.className = "status" + (cls ? " " + cls : "");
}

// ---- フレーミング ----
function encodeFrame(streamId, type, payload, flags) {
  const body = payload == null ? new Uint8Array(0)
    : payload instanceof Uint8Array ? payload
    : new Uint8Array(payload);
  const buf = new ArrayBuffer(10 + body.length);
  const v = new DataView(buf);
  v.setUint32(0, streamId >>> 0, false);
  v.setUint8(4, type);
  v.setUint8(5, flags || 0);
  v.setUint32(6, body.length, false);
  new Uint8Array(buf, 10).set(body);
  return buf;
}
function encodeJsonFrame(streamId, type, obj) {
  return encodeFrame(streamId, type, enc.encode(JSON.stringify(obj)));
}
function decodeFrame(buf) {
  if (buf.byteLength < 10) return null;
  const v = new DataView(buf);
  const streamId = v.getUint32(0, false);
  const type = v.getUint8(4);
  const flags = v.getUint8(5);
  const length = v.getUint32(6, false);
  const payload = new Uint8Array(buf, 10, Math.min(length, buf.byteLength - 10));
  return { streamId, type, flags, payload };
}
function sendFrame(buf) {
  if (transport) transport.sendFrame(buf);
}

// ---- ストリーム管理 ----
function allocStream(kind, port) {
  const id = nextStreamId;
  nextStreamId += 2;
  if (nextStreamId > 0xfffffffd) nextStreamId = 1;
  const st = {
    id, kind, port,
    sendCredit: INITIAL_CREDIT, // 相手の初期ウィンドウ（§7.1）
    outQueue: [], // {chunk:Uint8Array} DATA送信待ち
    outEof: false,
    headSent: false, // 応答headをportへ送ったか（http）
    wsOpened: false,
    closed: false,
  };
  streams.set(id, st);
  return st;
}
function u32be(n) {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n >>> 0, false);
  return b;
}
function closeStream(st) {
  if (st.closed) return;
  st.closed = true;
  streams.delete(st.id);
  try { st.port.close(); } catch (e) { /* noop */ }
}
function failStream(st, code, message) {
  if (st.closed) return;
  try { st.port.postMessage({ t: "error", code: code || "error", message: message || "" }); }
  catch (e) { /* noop */ }
  closeStream(st);
}
function failAllStreams(code, message) {
  for (const st of Array.from(streams.values())) failStream(st, code, message);
}

// DATA送信（クレジットとDCバッファを見てキューイング）
function queueData(st, chunk) {
  for (let off = 0; off < chunk.length; off += CHUNK_MAX) {
    st.outQueue.push(chunk.subarray(off, Math.min(off + CHUNK_MAX, chunk.length)));
  }
  pumpStream(st);
}
function pumpStream(st) {
  if (st.closed || !transport) return;
  while (st.outQueue.length > 0) {
    const head = st.outQueue[0];
    if (head.length > st.sendCredit) break;
    if (transport.bufferedAmount && transport.bufferedAmount() > 1024 * 1024) break;
    st.outQueue.shift();
    st.sendCredit -= head.length;
    sendFrame(encodeFrame(st.id, T.DATA, head));
  }
  if (st.outQueue.length === 0 && st.outEof && !st.eofSent) {
    st.eofSent = true;
    sendFrame(encodeFrame(st.id, T.EOF, null, 1));
  }
}
function pumpAllStreams() {
  for (const st of streams.values()) pumpStream(st);
}

// 相手からのフレーム処理
function onFrame(buf) {
  const f = decodeFrame(buf);
  if (!f) return;
  if (f.streamId === 0) { onControlFrame(f); return; }
  const st = streams.get(f.streamId);
  if (!st || st.closed) return;
  switch (f.type) {
    case T.HTTP_HEAD: {
      let head;
      try { head = JSON.parse(dec.decode(f.payload)); } catch (e) {
        failStream(st, "bad-head", "応答ヘッダが不正です"); return;
      }
      if (st.kind === "ws") {
        const status = head.status || 0;
        if (status === 101 || status === 200) {
          st.wsOpened = true;
          let protocol = head.protocol || "";
          if (!protocol && Array.isArray(head.headers)) {
            for (const [k, v] of head.headers) {
              if (String(k).toLowerCase() === "sec-websocket-protocol") protocol = v;
            }
          }
          st.port.postMessage({ t: "ws-open-ok", protocol });
        } else {
          failStream(st, "ws-open-failed", "status " + status);
        }
      } else {
        st.headSent = true;
        st.port.postMessage({
          t: "head",
          status: head.status || 502,
          statusText: head.statusText || "",
          headers: head.headers || [],
        });
      }
      break;
    }
    case T.WS_OPEN: { // WS成否をWS_OPENフレームで返す実装への対応
      if (st.kind !== "ws") break;
      let obj = {};
      try { obj = JSON.parse(dec.decode(f.payload)); } catch (e) { /* noop */ }
      if (obj.ok === false) {
        failStream(st, obj.code || "ws-open-failed", obj.message || "");
      } else {
        st.wsOpened = true;
        st.port.postMessage({ t: "ws-open-ok", protocol: obj.protocol || "" });
      }
      break;
    }
    case T.DATA: {
      const chunk = f.payload.slice(); // 転送用にコピー
      st.port.postMessage({ t: "data", chunk: chunk.buffer }, [chunk.buffer]);
      // クレジット補充は SW からの消費通知（consumed）で行う
      break;
    }
    case T.WS_MSG: {
      if (f.payload.length < 1) break;
      const binary = f.payload[0] === 1;
      const body = f.payload.slice(1);
      if (binary) {
        st.port.postMessage({ t: "ws-msg", binary: true, data: body.buffer }, [body.buffer]);
      } else {
        st.port.postMessage({ t: "ws-msg", binary: false, data: dec.decode(body) });
      }
      sendFrame(encodeFrame(st.id, T.WINDOW_UPDATE, u32be(f.payload.length)));
      break;
    }
    case T.WS_CLOSE: {
      let obj = {};
      try { obj = JSON.parse(dec.decode(f.payload)); } catch (e) { /* noop */ }
      try { st.port.postMessage({ t: "ws-close", code: obj.code || 1000, reason: obj.reason || "" }); }
      catch (e) { /* noop */ }
      closeStream(st);
      break;
    }
    case T.EOF: {
      try { st.port.postMessage({ t: "end" }); } catch (e) { /* noop */ }
      closeStream(st);
      break;
    }
    case T.RST: {
      let obj = {};
      try { obj = JSON.parse(dec.decode(f.payload)); } catch (e) { /* noop */ }
      failStream(st, obj.code || "rst", obj.message || "");
      break;
    }
    case T.WINDOW_UPDATE: {
      if (f.payload.length >= 4) {
        st.sendCredit += new DataView(
          f.payload.buffer, f.payload.byteOffset, 4).getUint32(0, false);
        pumpStream(st);
      }
      break;
    }
    default:
      break;
  }
}

// ---- 相互認証（DESIGN §5.3、本番のみ） ----
let helloState = null; // {myNonce, localFp, remoteFp, verified, resolve, reject, timer}

function extractFingerprint(sdp) {
  if (!sdp) return "";
  const m = sdp.match(/a=fingerprint:sha-256\s+([0-9a-fA-F:]+)/i);
  return m ? m[1].toLowerCase() : "";
}

async function dcProof(role, nonce, localFp, remoteFp) {
  const key = await sha256("p2p-web-proxy/dc/v1\0" + secrets.agentSecret);
  return hmacB64url(key,
    "hello/v1\0" + role + "\0" + nonce + "\0" + localFp + "\0" + remoteFp);
}

function startHello(localFp, remoteFp) {
  return new Promise((resolve, reject) => {
    const nonceBytes = crypto.getRandomValues(new Uint8Array(32));
    helloState = {
      myNonce: b64urlFromBytes(nonceBytes),
      localFp, remoteFp, verified: false, resolve, reject,
      timer: setTimeout(() => {
        if (helloState && !helloState.verified) {
          helloState = null;
          reject(new Error("相互認証タイムアウト"));
        }
      }, 10000),
    };
    sendFrame(encodeJsonFrame(0, T.HELLO, {
      nonce: helloState.myNonce, localFp, remoteFp, version: 1,
    }));
  });
}

async function onControlFrame(f) {
  if (f.type === T.PING) {
    sendFrame(encodeFrame(0, T.PONG || T.PING, null));
    return;
  }
  if (!helloState) return;
  let obj;
  try { obj = JSON.parse(dec.decode(f.payload)); } catch (e) { return; }
  if (f.type === T.HELLO) {
    // 相手nonceへのproofを返す
    try {
      const proof = await dcProof("connect", obj.nonce || "",
        helloState.localFp, helloState.remoteFp);
      sendFrame(encodeJsonFrame(0, T.HELLO_PROOF, { proof }));
    } catch (e) { /* noop */ }
  } else if (f.type === T.HELLO_PROOF) {
    const expected = await dcProof("server", helloState.myNonce,
      helloState.remoteFp, helloState.localFp);
    if (timingSafeEqualStr(obj.proof || "", expected)) {
      helloState.verified = true;
      clearTimeout(helloState.timer);
      const resolve = helloState.resolve;
      helloState = null;
      resolve();
    } else {
      clearTimeout(helloState.timer);
      const reject = helloState.reject;
      helloState = null;
      reject(new Error("相互認証に失敗しました（agent secret不一致の可能性）"));
    }
  }
}

// ---- product key認証（DESIGN §5.2） ----
async function authProof(productKey, role, roomId, nonce) {
  const key = await sha256("p2p-web-proxy/product/v1\0" + productKey);
  return hmacB64url(key, "auth/v1\0" + role + "\0" + roomId + "\0" + nonce);
}
async function computeRoomId(agentName, agentSecret) {
  const digest = await sha256(
    "p2p-web-proxy/room/v1\0" + agentName + "\0" + agentSecret);
  return b64urlFromBytes(digest);
}
function wsUrl(path) {
  return WS_ORIGIN.replace(/\/$/, "") + path;
}

// ---- リーダー選出（Web Locks） ----
function acquireLock() {
  if (!navigator.locks || !navigator.locks.request) {
    return Promise.resolve(true); // 非対応環境では素通し
  }
  return new Promise((resolve) => {
    navigator.locks.request("p2p-web-proxy-leader", { ifAvailable: true },
      async (lock) => {
        if (!lock) { resolve(false); return; }
        resolve(true);
        await new Promise((res) => { releaseLock = res; });
      }).catch(() => resolve(true));
  });
}
function dropLock() {
  if (releaseLock) { const r = releaseLock; releaseLock = null; r(); }
}

// ---- 接続共通 ----
function setConnectedUi(connected) {
  els.connectBtn.hidden = connected;
  els.disconnectBtn.hidden = !connected;
  els.modeProd.disabled = connected || connecting;
  els.modeDemo.disabled = connected || connecting;
  if (connected) els.reconnectBtn.hidden = true;
}
const STORAGE_KEYS = {
  agentName: "p2p-proxy.agentName",
  agentSecret: "p2p-proxy.agentSecret",
  productKey: "p2p-proxy.productKey",
};
function loadSaved(field) {
  try { return localStorage.getItem(STORAGE_KEYS[field]) || ""; }
  catch (e) { return ""; }
}
function saveField(field, value) {
  try {
    if (value) localStorage.setItem(STORAGE_KEYS[field], value);
    else localStorage.removeItem(STORAGE_KEYS[field]);
  } catch (e) { /* 保存不可でも接続は続行 */ }
}
function restoreSavedInputs() {
  els.agentName.value = loadSaved("agentName");
  els.agentSecret.value = loadSaved("agentSecret");
  els.productKey.value = loadSaved("productKey");
}
function clearKeyInputs() {
  els.agentSecret.value = "";
  els.productKey.value = "";
}
function teardownTransport(code, message, keepSecretsForReconnect) {
  failAllStreams(code || "disconnected", message || "切断されました");
  if (transport) { try { transport.close(); } catch (e) { /* noop */ } }
  transport = null;
  transportReady = false;
  connecting = false;
  helloState = null;
  stopDemoTimer();
  dropLock();
  setConnectedUi(false);
  if (!keepSecretsForReconnect) secrets = null;
}

// ---- 本番接続 ----
async function connectProd() {
  const roomId = await computeRoomId(secrets.agentName, secrets.agentSecret);
  setStatus("シグナリング接続中…");
  const sig = new WebSocket(wsUrl("/connect/" + roomId));
  let pc = null;
  let dc = null;
  let remoteFp = "";
  let iceRestartTried = false;
  let settled = false;

  const cleanupSignaling = () => { try { sig.close(); } catch (e) { /* noop */ } };

  transport = {
    kind: "dc",
    sendFrame(buf) { if (dc && dc.readyState === "open") dc.send(buf); },
    bufferedAmount() { return dc ? dc.bufferedAmount : 0; },
    close() {
      cleanupSignaling();
      if (dc) try { dc.close(); } catch (e) { /* noop */ }
      if (pc) try { pc.close(); } catch (e) { /* noop */ }
    },
  };

  const fail = (msg) => {
    if (settled && transportReady) {
      // 確立後の切断
      teardownTransport("disconnected", msg, false);
      setStatus(msg, "err");
      return;
    }
    settled = true;
    teardownTransport("connect-failed", msg, false);
    setStatus(msg, "err");
  };

  sig.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.type === "auth-challenge") {
      const proof = await authProof(secrets.productKey, "connect", roomId, msg.nonce);
      sig.send(JSON.stringify({ type: "auth", proof }));
    } else if (msg.type === "auth-ok") {
      setStatus("agent接続中…");
      pc = new RTCPeerConnection({ iceServers: STUN });
      dc = pc.createDataChannel("proxy", { ordered: true });
      dc.binaryType = "arraybuffer";
      dc.bufferedAmountLowThreshold = 256 * 1024;
      dc.onbufferedamountlow = pumpAllStreams;
      dc.onmessage = (e) => { if (e.data instanceof ArrayBuffer) onFrame(e.data); };
      dc.onopen = async () => {
        try {
          setStatus("相互認証中…");
          const localFp = extractFingerprint(pc.localDescription && pc.localDescription.sdp);
          await startHello(localFp, remoteFp);
          transportReady = true;
      if (permalinkUrl) { const u = permalinkUrl; permalinkUrl = null; navigate(normalizeUrl(u)); }
          if (permalinkUrl) { const u = permalinkUrl; permalinkUrl = null; navigate(normalizeUrl(u)); }
          settled = true;
          setStatus("接続中（agent）", "ok");
          setConnectedUi(true);
        } catch (e) {
          fail(e.message || "相互認証に失敗しました");
        }
      };
      dc.onclose = () => {
        if (transport && transport.kind === "dc") fail("DataChannelが切断されました");
      };
      pc.onicecandidate = (e) => {
        if (e.candidate && sig.readyState === WebSocket.OPEN) {
          sig.send(JSON.stringify({ type: "ice", candidate: e.candidate.toJSON() }));
        }
      };
      pc.oniceconnectionstatechange = async () => {
        const s = pc.iceConnectionState;
        if ((s === "failed" || s === "disconnected") && !transportReady) {
          if (!iceRestartTried && sig.readyState === WebSocket.OPEN) {
            iceRestartTried = true;
            try {
              const offer = await pc.createOffer({ iceRestart: true });
              await pc.setLocalDescription(offer);
              sig.send(JSON.stringify({ type: "offer", sdp: pc.localDescription.sdp }));
              return;
            } catch (e) { /* fallthrough */ }
          }
          if (s === "failed") fail("NAT越えに失敗しました（TURNなし）");
        } else if (s === "failed" && transportReady) {
          fail("接続が切断されました");
        }
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      sig.send(JSON.stringify({ type: "offer", sdp: pc.localDescription.sdp }));
    } else if (msg.type === "answer") {
      remoteFp = extractFingerprint(msg.sdp);
      if (pc) {
        try {
          await pc.setRemoteDescription({ type: "answer", sdp: msg.sdp });
          for (const c of pendingIce) {
            try { await pc.addIceCandidate(c); } catch (e) { /* noop */ }
          }
          pendingIce.length = 0;
        } catch (e) { fail("answer処理に失敗しました"); }
      }
    } else if (msg.type === "ice") {
      if (pc && pc.remoteDescription) {
        try { await pc.addIceCandidate(msg.candidate); } catch (e) { /* noop */ }
      } else {
        pendingIce.push(msg.candidate);
      }
    } else if (msg.type === "error") {
      if (msg.code === "agent-offline") {
        fail("agentがオフラインです（agent名/agent secretを確認）");
      } else {
        fail("エラー: " + (msg.code || "unknown"));
      }
    }
  };
  const pendingIce = [];
  sig.onerror = () => { if (!transportReady) fail("シグナリング接続に失敗しました"); };
  sig.onclose = (ev) => {
    // 認証完了から30秒で切れるのは正常（DataChannelは継続）
    if (!transportReady && !settled) {
      if (ev.code === 4401) fail("認証に失敗しました（product keyを確認）");
      else if (connecting) fail("シグナリングが切断されました");
    }
  };
}

// ---- デモ接続 ----
function startDemoTimer(remainSec) {
  stopDemoTimer();
  let remain = remainSec;
  const render = () => {
    const m = Math.floor(remain / 60);
    const s = remain % 60;
    els.demoTime.hidden = false;
    els.demoTime.textContent = "デモ残り " + m + ":" + String(s).padStart(2, "0");
  };
  render();
  demoRemainTimer = setInterval(() => {
    remain = Math.max(0, remain - 1);
    render();
    if (remain <= 0) stopDemoTimer();
  }, 1000);
}
function stopDemoTimer() {
  if (demoRemainTimer) { clearInterval(demoRemainTimer); demoRemainTimer = null; }
  els.demoTime.hidden = true;
}

function connectDemo() {
  setStatus("デモ接続中…");
  const ws = new WebSocket(wsUrl("/demo"));
  ws.binaryType = "arraybuffer";
  let authed = false;

  transport = {
    kind: "demo",
    sendFrame(buf) { if (ws.readyState === WebSocket.OPEN) ws.send(buf); },
    bufferedAmount() { return ws.bufferedAmount; },
    close() { try { ws.close(); } catch (e) { /* noop */ } },
  };

  ws.onmessage = async (ev) => {
    if (ev.data instanceof ArrayBuffer) { onFrame(ev.data); return; }
    let msg;
    try { msg = JSON.parse(ev.data); } catch (e) { return; }
    if (msg.type === "auth-challenge") {
      const proof = await authProof(secrets.productKey, "demo", "-", msg.nonce);
      ws.send(JSON.stringify({ type: "auth", proof }));
    } else if (msg.type === "auth-ok") {
      authed = true;
      transportReady = true;
      connecting = false;
      setStatus("接続中（デモ）", "ok");
      setConnectedUi(true);
    } else if (msg.type === "demo-time") {
      if (typeof msg.remainSec === "number") startDemoTimer(msg.remainSec);
    } else if (msg.type === "error") {
      setStatus("エラー: " + (msg.code || "unknown"), "err");
    }
  };
  ws.onerror = () => { if (!authed) setStatus("デモ接続に失敗しました", "err"); };
  ws.onclose = (ev) => {
    if (!transport || transport.kind !== "demo") return;
    let msg = "デモ接続が切断されました";
    if (ev.code === 4401) msg = "認証に失敗しました（product keyを確認）";
    else if (ev.code === 4408) msg = "デモ接続時間（5分）が終了しました";
    else if (ev.code === 4429) msg = "IP単位の日次上限に達しました";
    // 自動再接続はしない。再接続ボタン用にキーはメモリに残す
    teardownTransport("disconnected", msg, ev.code !== 4401);
    setStatus(msg, "err");
    if (secrets) els.reconnectBtn.hidden = false;
  };
}

// ---- ブリッジ（表示オリジンSWとの中継） ----
els.bridge.src = VIEW_ORIGIN + "/bridge.html?control=" +
  encodeURIComponent(location.origin);

function handleProxyRequest(msg, port) {
  if (!transportReady) {
    port.postMessage({
      t: "error", code: "not-connected",
      message: "未接続です。先に接続してください",
    });
    port.close();
    return;
  }
  const st = allocStream("http", port);
  // UA/言語の最終補完（SW が古い/欠けている場合の保険。window の navigator は確実）
  const reqHeaders = (msg.headers || []).filter(([k, v]) => {
    const lk = String(k).toLowerCase();
    return !((lk === "user-agent" || lk === "accept-language") && !String(v).trim());
  });
  if (!reqHeaders.some(([k]) => String(k).toLowerCase() === "user-agent")) {
    reqHeaders.push(["user-agent", navigator.userAgent]);
  }
  if (!reqHeaders.some(([k]) => String(k).toLowerCase() === "accept-language")) {
    const langs = navigator.languages && navigator.languages.length
      ? navigator.languages : [navigator.language].filter(Boolean);
    if (langs.length) {
      reqHeaders.push(["accept-language",
        langs.map((l, i) => i === 0 ? l : `${l};q=${Math.max(0.1, 1 - i * 0.1).toFixed(1)}`).join(",")]);
    }
  }
  sendFrame(encodeJsonFrame(st.id, T.HTTP_HEAD, {
    method: msg.method || "GET",
    url: msg.url,
    headers: reqHeaders,
  }));
  // 受信側クレジットを明示的に付与（HEAD の後。先送りすると agent が
  // unknown-stream で RST する場合がある）
  sendFrame(encodeFrame(st.id, T.WINDOW_UPDATE, u32be(INITIAL_CREDIT)));
  port.onmessage = (ev) => {
    const m = ev.data || {};
    if (m.t === "req-data" && m.chunk) {
      queueData(st, new Uint8Array(m.chunk));
    } else if (m.t === "req-end") {
      st.outEof = true;
      pumpStream(st);
    } else if (m.t === "consumed" && m.bytes > 0) {
      st.creditPending = (st.creditPending || 0) + m.bytes;
      if (st.creditPending >= 65536) {
        sendFrame(encodeFrame(st.id, T.WINDOW_UPDATE, u32be(st.creditPending)));
        st.creditPending = 0;
      }
    } else if (m.t === "abort") {
      sendFrame(encodeJsonFrame(st.id, T.RST,
        { code: "aborted", message: "client aborted" }));
      closeStream(st);
    }
  };
  port.start && port.start();
}

function handleWsOpen(msg, port) {
  if (!transportReady) {
    port.postMessage({
      t: "error", code: "not-connected",
      message: "未接続です。先に接続してください",
    });
    port.close();
    return;
  }
  const st = allocStream("ws", port);
  sendFrame(encodeJsonFrame(st.id, T.WS_OPEN, {
    url: msg.url,
    protocols: msg.protocols || [],
    headers: msg.headers || [],
  }));
  sendFrame(encodeFrame(st.id, T.WINDOW_UPDATE, u32be(INITIAL_CREDIT)));
  port.onmessage = (ev) => {
    const m = ev.data || {};
    if (m.t === "ws-msg") {
      let body;
      if (m.binary) {
        const data = m.data instanceof ArrayBuffer
          ? new Uint8Array(m.data) : new Uint8Array(m.data || []);
        body = new Uint8Array(1 + data.length);
        body[0] = 1;
        body.set(data, 1);
      } else {
        const data = enc.encode(String(m.data == null ? "" : m.data));
        body = new Uint8Array(1 + data.length);
        body[0] = 0;
        body.set(data, 1);
      }
      // WS_MSGはメッセージ境界を保つためクレジット待ちせず直接送る
      // （64KiB超は分割しない。SCTP上限に当たる場合は相手側でエラー）
      sendFrame(encodeFrame(st.id, T.WS_MSG, body));
    } else if (m.t === "ws-close") {
      sendFrame(encodeJsonFrame(st.id, T.WS_CLOSE,
        { code: m.code || 1000, reason: m.reason || "" }));
      closeStream(st);
    }
  };
  port.start && port.start();
}

window.addEventListener("message", (ev) => {
  if (ev.origin !== VIEW_ORIGIN) return;
  if (ev.source !== els.bridge.contentWindow) return;
  const msg = ev.data || {};
  if (msg.kind === "bridge-ready") {
    bridgeReady = true;
    if (pendingNavUrl) {
      const url = pendingNavUrl;
      pendingNavUrl = null;
      navigate(url);
    }
  } else if (msg.kind === "proxy-request") {
    const port = ev.ports && ev.ports[0];
    if (port) handleProxyRequest(msg, port);
  } else if (msg.kind === "ws-open") {
    const port = ev.ports && ev.ports[0];
    if (port) handleWsOpen(msg, port);
  } else if (msg.kind === "nav") {
    if (msg.url) {
      currentTargetUrl = msg.url;
      if (!urlBarEditing) els.urlBar.value = msg.url;
    }
    if (msg.title) document.title = msg.title + " - P2P Web Proxy";
  }
});

// ---- UI ----
function setMode(next) {
  mode = next;
  els.modeProd.classList.toggle("active", mode === "prod");
  els.modeDemo.classList.toggle("active", mode === "demo");
  els.prodFields.style.display = mode === "prod" ? "" : "none";
}
els.modeProd.addEventListener("click", () => setMode("prod"));
els.modeDemo.addEventListener("click", () => setMode("demo"));

async function startConnect() {
  if (connecting || transportReady) return;
  if (!secrets) {
    secrets = {
      agentName: els.agentName.value.trim(),
      agentSecret: els.agentSecret.value,
      productKey: els.productKey.value,
    };
    if (mode === "prod" && (!secrets.agentName || !secrets.agentSecret)) {
      secrets = null;
      setStatus("agent名とagent secretを入力してください", "err");
      return;
    }
    if (!secrets.productKey) {
      secrets = null;
      setStatus("product keyを入力してください", "err");
      return;
    }
    saveField("agentName", secrets.agentName);
    saveField("agentSecret", secrets.agentSecret);
    saveField("productKey", secrets.productKey);
  }
  connecting = true;
  setConnectedUi(false);
  els.reconnectBtn.hidden = true;
  const leader = await acquireLock();
  if (!leader) {
    connecting = false;
    secrets = null;
    setStatus("別タブで接続中です", "err");
    setConnectedUi(false);
    return;
  }
  clearKeyInputs();
  try {
    if (mode === "prod") await connectProd();
    else connectDemo();
  } catch (e) {
    teardownTransport("connect-failed", e.message || "接続に失敗しました", false);
    setStatus(e.message || "接続に失敗しました", "err");
  }
}

els.connForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  startConnect();
});
els.reconnectBtn.addEventListener("click", () => {
  // secretsはメモリに残っている前提（デモ切断時）
  startConnect();
});
els.disconnectBtn.addEventListener("click", () => {
  teardownTransport("disconnected", "切断しました", false);
  restoreSavedInputs();
  setStatus("未接続");
});
els.agentName.addEventListener("change", () => saveField("agentName", els.agentName.value.trim()));
els.agentSecret.addEventListener("change", () => saveField("agentSecret", els.agentSecret.value));
els.productKey.addEventListener("change", () => saveField("productKey", els.productKey.value));

function normalizeUrl(input) {
  let url = input.trim();
  if (!url) return "";
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)) url = "https://" + url;
  return url;
}
function navigate(url) {
  currentTargetUrl = url;
  els.urlBar.value = url;
  try {
    const u = new URL(location.href);
    u.searchParams.set("url", url);
    history.replaceState(null, "", u);
  } catch { /* ignore */ }
  if (!bridgeReady) {
    // SW 未有効のまま遷移すると fallback ページになるため保留する。
    // ただし bridge-ready が来ないまま固まらないよう数秒で強制遷移する
    pendingNavUrl = url;
    setStatus("表示側の準備待ち…", "");
    setTimeout(() => {
      if (!bridgeReady && pendingNavUrl === url) {
        pendingNavUrl = null;
        bridgeReady = true; // 以降は通常遷移
        navigate(url);
      }
    }, 4000);
    return;
  }
  try {
    const u = new URL(url);
    els.view.src = VIEW_ORIGIN + "/p/" + b64urlFromString(u.origin) +
      u.pathname + u.search + u.hash;
  } catch {
    els.view.src = VIEW_ORIGIN + "/p/" + b64urlFromString(url);
  }
}
// IME変換確定のEnterで遷移しないようにする
els.urlBar.addEventListener("keydown", (ev) => {
  if (ev.key === "Enter" && (ev.isComposing || ev.keyCode === 229)) {
    ev.preventDefault();
  }
});
els.urlForm.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const url = normalizeUrl(els.urlBar.value);
  if (url) navigate(url);
});
els.urlBar.addEventListener("focus", () => { urlBarEditing = true; });
els.urlBar.addEventListener("blur", () => { urlBarEditing = false; });
els.backBtn.addEventListener("click", () => {
  if (els.bridge.contentWindow) {
    els.bridge.contentWindow.postMessage({ kind: "history", dir: -1 }, VIEW_ORIGIN);
  }
});
els.forwardBtn.addEventListener("click", () => {
  if (els.bridge.contentWindow) {
    els.bridge.contentWindow.postMessage({ kind: "history", dir: 1 }, VIEW_ORIGIN);
  }
});
els.reloadBtn.addEventListener("click", () => {
  if (currentTargetUrl) navigate(currentTargetUrl);
});
els.swReloadBtn.addEventListener("click", () => {
  // bridge に SW 更新確認＋再接続を依頼し、bridge-ready 後に現在ページを再遷移する
  bridgeReady = false;
  if (currentTargetUrl) pendingNavUrl = currentTargetUrl;
  setStatus("SW更新中…");
  if (els.bridge.contentWindow) {
    els.bridge.contentWindow.postMessage({ kind: "sw-force-reload" }, VIEW_ORIGIN);
  }
  // bridge-ready が来ない場合の保険
  setTimeout(() => {
    if (!bridgeReady && pendingNavUrl) {
      const url = pendingNavUrl;
      pendingNavUrl = null;
      bridgeReady = true;
      navigate(url);
    }
  }, 5000);
});

restoreSavedInputs();
if (permalinkUrl) els.urlBar.value = permalinkUrl;
setMode("prod");
setStatus("未接続");
