// 認証まわり: roomId / product key proof (§5.2) / DataChannel相互認証 (§5.3)
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const b64url = (buf) => Buffer.from(buf).toString("base64url");
export const sha256 = (data) => createHash("sha256").update(data).digest();

export function roomId(agentName, agentSecret) {
  return b64url(sha256(`p2p-web-proxy/room/v1\0${agentName}\0${agentSecret}`));
}

// §5.2: proof = base64url(HMAC-SHA256(SHA256("p2p-web-proxy/product/v1\0"+productKey),
//        "auth/v1\0"+role+"\0"+roomId+"\0"+nonce))
export function productProof(productKey, role, room, nonce) {
  const key = sha256(`p2p-web-proxy/product/v1\0${productKey}`);
  return b64url(
    createHmac("sha256", key).update(`auth/v1\0${role}\0${room}\0${nonce}`).digest(),
  );
}

// §5.3: proof = base64url(HMAC-SHA256(SHA256("p2p-web-proxy/dc/v1\0"+agentSecret),
//        "hello/v1\0"+role+"\0"+peerNonce+"\0"+localFp+"\0"+remoteFp))
export function dcProof(agentSecret, role, peerNonce, localFp, remoteFp) {
  const key = sha256(`p2p-web-proxy/dc/v1\0${agentSecret}`);
  return b64url(
    createHmac("sha256", key)
      .update(`hello/v1\0${role}\0${peerNonce}\0${localFp}\0${remoteFp}`)
      .digest(),
  );
}

export function verifyDcProof(agentSecret, role, ourNonce, peerFp, ourFp, proof) {
  const expected = dcProof(agentSecret, role, ourNonce, peerFp, ourFp);
  const a = Buffer.from(expected);
  const b = Buffer.from(String(proof ?? ""));
  return a.length === b.length && timingSafeEqual(a, b);
}

export function newNonce() {
  return b64url(randomBytes(32));
}

export function generateSecret() {
  return b64url(randomBytes(32));
}

// SDP の a=fingerprint:sha-256 値を小文字化して返す。無ければ null。
export function fingerprintFromSdp(sdp) {
  if (!sdp) return null;
  const m = /^a=fingerprint:sha-256[ \t]+([0-9A-Fa-f:]+)[ \t]*$/im.exec(sdp);
  return m ? m[1].toLowerCase() : null;
}
