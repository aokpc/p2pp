// §9.2 ポリシー判定: IP帯域分類とURL/解決結果の検査
import { isIP } from "node:net";

// 分類: "loopback" | "private" | "linklocal" | "multicast" | "reserved" | "public"

function parseIpv4(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

const v4 = (a, b, c, d) => ((a << 24) | (b << 16) | (c << 8) | d) >>> 0;
const inV4 = (n, base, prefix) => {
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return (n & mask) === (base & mask);
};

function classifyIpv4(ip) {
  const n = parseIpv4(ip);
  if (n === null) return "reserved";
  if (inV4(n, v4(127, 0, 0, 0), 8)) return "loopback";
  if (inV4(n, v4(10, 0, 0, 0), 8)) return "private";
  if (inV4(n, v4(172, 16, 0, 0), 12)) return "private";
  if (inV4(n, v4(192, 168, 0, 0), 16)) return "private";
  if (inV4(n, v4(100, 64, 0, 0), 10)) return "private"; // CGNAT
  if (inV4(n, v4(169, 254, 0, 0), 16)) return "linklocal"; // メタデータ169.254.169.254含む
  if (inV4(n, v4(224, 0, 0, 0), 4)) return "multicast";
  if (inV4(n, v4(0, 0, 0, 0), 8)) return "reserved";
  if (inV4(n, v4(192, 0, 0, 0), 24)) return "reserved"; // IETF特殊用途（192.0.0.0/29等）
  if (inV4(n, v4(192, 0, 2, 0), 24)) return "reserved"; // TEST-NET-1
  if (inV4(n, v4(198, 51, 100, 0), 24)) return "reserved"; // TEST-NET-2
  if (inV4(n, v4(203, 0, 113, 0), 24)) return "reserved"; // TEST-NET-3
  if (inV4(n, v4(198, 18, 0, 0), 15)) return "reserved"; // ベンチマーク
  if (inV4(n, v4(240, 0, 0, 0), 4)) return "reserved"; // 255.255.255.255含む
  return "public";
}

// IPv6を16バイト配列に展開。失敗時null。
export function parseIpv6(ip) {
  let s = ip.toLowerCase();
  // zone id除去
  const pct = s.indexOf("%");
  if (pct >= 0) s = s.slice(0, pct);
  // 埋め込みIPv4
  let v4tail = null;
  const lastColon = s.lastIndexOf(":");
  if (lastColon >= 0 && s.slice(lastColon + 1).includes(".")) {
    const n = parseIpv4(s.slice(lastColon + 1));
    if (n === null) return null;
    v4tail = [(n >>> 16) & 0xffff, n & 0xffff];
    s = s.slice(0, lastColon + 1) + "0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parsePart = (p) => {
    if (p === "") return [];
    const out = [];
    for (const g of p.split(":")) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  let groups;
  if (halves.length === 2) {
    const left = parsePart(halves[0]);
    const right = parsePart(halves[1]);
    if (!left || !right || left.length + right.length > 8) return null;
    groups = [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
  } else {
    groups = parsePart(s);
    if (!groups || groups.length !== 8) return null;
  }
  if (v4tail) {
    groups[6] = v4tail[0];
    groups[7] = v4tail[1];
  }
  const bytes = new Uint8Array(16);
  groups.forEach((g, i) => {
    bytes[i * 2] = g >> 8;
    bytes[i * 2 + 1] = g & 0xff;
  });
  return bytes;
}

function classifyIpv6(ip) {
  const b = parseIpv6(ip);
  if (!b) return "reserved";
  const is = (pred) => pred(b);
  if (is((x) => x.every((v, i) => v === (i === 15 ? 1 : 0)))) return "loopback"; // ::1
  if (is((x) => x.every((v) => v === 0))) return "reserved"; // ::
  // IPv4射影 ::ffff:a.b.c.d は埋め込みIPv4で分類
  if (b.slice(0, 10).every((v) => v === 0) && b[10] === 0xff && b[11] === 0xff) {
    return classifyIpv4(`${b[12]}.${b[13]}.${b[14]}.${b[15]}`);
  }
  // NAT64 64:ff9b::/96 も埋め込みIPv4で分類
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b &&
      b.slice(4, 12).every((v) => v === 0)) {
    return classifyIpv4(`${b[12]}.${b[13]}.${b[14]}.${b[15]}`);
  }
  if (b[0] === 0xfe && (b[1] & 0xc0) === 0x80) return "linklocal"; // fe80::/10
  if ((b[0] & 0xfe) === 0xfc) return "private"; // fc00::/7
  if (b[0] === 0xff) return "multicast"; // ff00::/8
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return "reserved"; // 2001:db8::/32
  if (b[0] === 0x01 && b[1] === 0x00 && b[2] === 0x00 && b[3] === 0x00) return "reserved"; // 100::/64 破棄専用
  return "public";
}

export function classifyIp(ip) {
  const fam = isIP(ip);
  if (fam === 4) return classifyIpv4(ip);
  if (fam === 6) return classifyIpv6(ip);
  return "reserved";
}

export class PolicyError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const DEFAULT_POLICY = {
  allowDirectIp: false,
  allowLocalhost: false,
  allowLan: false,
  allowHttp: false,
  allowPorts: [80, 443],
};

// URL単体の検査（解決前）: スキーム・直接IP
export function checkUrl(url, policy) {
  const scheme = url.protocol.replace(":", "");
  if (scheme === "https" || scheme === "wss") {
    // 常時可
  } else if (scheme === "http" || scheme === "ws") {
    if (!policy.allowHttp) throw new PolicyError("policy-http", `http not allowed: ${url.href}`);
  } else {
    throw new PolicyError("policy-scheme", `scheme not allowed: ${scheme}`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !policy.allowDirectIp) {
    throw new PolicyError("policy-direct-ip", `direct IP not allowed: ${host}`);
  }
}

// 解決済み全IP + ポートの検査。1つでも禁止帯域なら拒否（リバインディング対策）。
export function checkResolved(url, ips, policy) {
  if (!ips || ips.length === 0) {
    throw new PolicyError("dns-empty", `no addresses for ${url.hostname}`);
  }
  const classes = ips.map((entry) => classifyIp(entry.address ?? entry));
  for (let i = 0; i < ips.length; i++) {
    const addr = ips[i].address ?? ips[i];
    switch (classes[i]) {
      case "public":
        break;
      case "loopback":
        if (!policy.allowLocalhost)
          throw new PolicyError("policy-localhost", `localhost not allowed: ${addr}`);
        break;
      case "private":
        if (!policy.allowLan)
          throw new PolicyError("policy-lan", `private address not allowed: ${addr}`);
        break;
      default: // linklocal / multicast / reserved は常時拒否
        throw new PolicyError("policy-address", `${classes[i]} address not allowed: ${addr}`);
    }
  }
  // ポート: localhost/LAN許可範囲内なら任意ポート可、それ以外はallowPortsのみ
  const port = url.port
    ? Number(url.port)
    : url.protocol === "https:" || url.protocol === "wss:"
      ? 443
      : 80;
  const allLoopback = classes.every((c) => c === "loopback");
  const allPrivateOrLoopback = classes.every((c) => c === "private" || c === "loopback");
  const anyPort =
    (allLoopback && policy.allowLocalhost) || (allPrivateOrLoopback && policy.allowLan);
  if (!anyPort && !(policy.allowPorts ?? [80, 443]).includes(port)) {
    throw new PolicyError("policy-port", `port not allowed: ${port}`);
  }
  return { port, classes };
}
