// product key 認証（DESIGN §5.2）: HMAC チャレンジ・レスポンス
import { b64urlDecode, hmacSha256, randomB64url, sha256, timingSafeEqual, envInt } from "./util.mjs";

export const CLOSE_AUTH = 4401;
export const CLOSE_TIME = 4408;
export const CLOSE_LIMIT = 4429;
export const CLOSE_REPLACED = 4409;
export const CLOSE_SIGNALING_TIMEOUT = 4430;

export function authTimeoutMs(env) {
  return envInt(env, "AUTH_TIMEOUT_MS", 5000);
}

// 接続直後のチャレンジ。attachment に保存する状態を返す。
export function makeChallenge(env) {
  const nonce = randomB64url(32);
  const exp = Date.now() + authTimeoutMs(env);
  return { nonce, exp, message: JSON.stringify({ type: "auth-challenge", nonce, exp }) };
}

// proof = base64url(HMAC-SHA256(key=SHA256("p2p-web-proxy/product/v1\0"+PRODUCT_KEY),
//                               msg="auth/v1\0"+role+"\0"+roomId+"\0"+nonce))
export async function verifyProof(env, role, roomId, nonce, proofB64) {
  if (!env.PRODUCT_KEY || typeof proofB64 !== "string") return false;
  const given = b64urlDecode(proofB64);
  if (!given || given.length !== 32) return false;
  const key = await sha256("p2p-web-proxy/product/v1\0" + env.PRODUCT_KEY);
  const expected = await hmacSha256(key, `auth/v1\0${role}\0${roomId}\0${nonce}`);
  return timingSafeEqual(given, expected);
}

// 最初の1通が正しい auth かどうかを判定する。
// 戻り値: true=認証成功 / false=失敗（切断すべき）
export async function checkAuthMessage(env, att, rawText) {
  if (Date.now() > att.exp) return false;
  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch {
    return false;
  }
  if (!msg || msg.type !== "auth") return false;
  return verifyProof(env, att.role, att.roomId, att.nonce, msg.proof);
}
