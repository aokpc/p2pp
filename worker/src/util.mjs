// 共通ユーティリティ: base64url / SHA-256 / HMAC / 定数時間比較 / IP処理 / JST日付

const enc = new TextEncoder();

export function b64urlEncode(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(str) {
  if (typeof str !== "string" || !/^[A-Za-z0-9_-]*$/.test(str)) return null;
  let s = str.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  try {
    const bin = atob(s);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

export async function sha256(data) {
  const buf = typeof data === "string" ? enc.encode(data) : data;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
}

export async function sha256Hex(str) {
  const h = await sha256(str);
  return [...h].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hmacSha256(keyBytes, msg) {
  const key = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(msg));
  return new Uint8Array(sig);
}

export function timingSafeEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export function randomB64url(nBytes = 32) {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(nBytes)));
}

// JST の日付文字列 "YYYY-MM-DD"
export function jstDateString(now = Date.now()) {
  return new Date(now + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

// 次の JST 00:00 の epoch ms
export function nextJstMidnight(now = Date.now()) {
  const jst = new Date(now + 9 * 3600 * 1000);
  const next = Date.UTC(jst.getUTCFullYear(), jst.getUTCMonth(), jst.getUTCDate() + 1);
  return next - 9 * 3600 * 1000;
}

// IP 集計プレフィックス: IPv4 は /32、IPv6 は /64
export function ipPrefix(ip) {
  if (!ip) return null;
  ip = ip.trim().toLowerCase();
  if (/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return ip;
  // IPv4-mapped IPv6
  const mapped = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return mapped[1];
  if (ip.includes(":")) {
    const [head, tail] = ip.split("::");
    let parts;
    if (tail === undefined) {
      parts = head.split(":");
    } else {
      const h = head ? head.split(":") : [];
      const t = tail ? tail.split(":") : [];
      parts = [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
    }
    if (parts.length < 4) return null;
    const norm = parts.slice(0, 4).map((p) => parseInt(p || "0", 16).toString(16));
    return norm.join(":") + "::/64";
  }
  return null;
}

export function isIpLiteral(hostname) {
  const h = hostname.replace(/^\[|\]$/g, "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(h)) return true;
  if (h.includes(":")) return true;
  // 整数・16進表記の IPv4（URL パーサが正規化するが念のため）
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) return true;
  return false;
}

export function envInt(env, name, def) {
  const v = env?.[name];
  if (v === undefined || v === null || v === "") return def;
  const n = Number(v);
  return Number.isFinite(n) ? n : def;
}

export function envFlag(env, name) {
  const v = env?.[name];
  return v === "1" || v === "true" || v === true;
}
