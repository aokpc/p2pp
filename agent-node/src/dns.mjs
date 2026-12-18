// §9.3 DNS: wire format自前実装（A/AAAA/CNAME）と system/doh/dot/plain リゾルバ
import dgram from "node:dgram";
import net from "node:net";
import tls from "node:tls";
import { lookup as systemLookup } from "node:dns/promises";
import { randomInt } from "node:crypto";

export const QTYPE = { A: 1, CNAME: 5, AAAA: 28 };

export function encodeDnsQuery(name, qtype, id = randomInt(0, 65536)) {
  const labels = name.replace(/\.$/, "").split(".").filter(Boolean);
  const parts = [Buffer.alloc(12)];
  const head = parts[0];
  head.writeUInt16BE(id, 0);
  head.writeUInt16BE(0x0100, 2); // RD
  head.writeUInt16BE(1, 4); // QDCOUNT
  for (const label of labels) {
    const b = Buffer.from(label, "ascii");
    if (b.length > 63) throw new Error(`dns label too long: ${label}`);
    parts.push(Buffer.from([b.length]), b);
  }
  parts.push(Buffer.from([0]));
  const tail = Buffer.alloc(4);
  tail.writeUInt16BE(qtype, 0);
  tail.writeUInt16BE(1, 2); // IN
  parts.push(tail);
  return Buffer.concat(parts);
}

function readName(buf, offset) {
  const labels = [];
  let pos = offset;
  let jumped = false;
  let next = null;
  for (let guard = 0; guard < 64; guard++) {
    if (pos >= buf.length) throw new Error("dns name out of bounds");
    const len = buf[pos];
    if (len === 0) {
      if (!jumped) next = pos + 1;
      return { name: labels.join("."), next };
    }
    if ((len & 0xc0) === 0xc0) {
      if (pos + 1 >= buf.length) throw new Error("dns pointer truncated");
      const ptr = ((len & 0x3f) << 8) | buf[pos + 1];
      if (!jumped) next = pos + 2;
      jumped = true;
      pos = ptr;
      continue;
    }
    if (len & 0xc0) throw new Error("dns label invalid");
    labels.push(buf.subarray(pos + 1, pos + 1 + len).toString("ascii"));
    pos += 1 + len;
  }
  throw new Error("dns name loop");
}

export function formatIpv6(bytes) {
  const groups = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i] << 8) | bytes[i + 1]);
  // 最長ゼロ連続を :: に圧縮
  let bestStart = -1, bestLen = 0, curStart = -1, curLen = 0;
  groups.forEach((g, i) => {
    if (g === 0) {
      if (curStart < 0) { curStart = i; curLen = 1; } else curLen++;
      if (curLen > bestLen) { bestStart = curStart; bestLen = curLen; }
    } else { curStart = -1; curLen = 0; }
  });
  const hex = groups.map((g) => g.toString(16));
  if (bestLen >= 2) {
    const left = hex.slice(0, bestStart).join(":");
    const right = hex.slice(bestStart + bestLen).join(":");
    return `${left}::${right}`;
  }
  return hex.join(":");
}

// 戻り値: {id, rcode, truncated, ad, answers:[{name,type,ttl,address?|cname?}]}
export function parseDnsResponse(buf) {
  if (buf.length < 12) throw new Error("dns response too short");
  const id = buf.readUInt16BE(0);
  const flags = buf.readUInt16BE(2);
  const qd = buf.readUInt16BE(4);
  const an = buf.readUInt16BE(6);
  let pos = 12;
  for (let i = 0; i < qd; i++) {
    pos = readName(buf, pos).next + 4;
  }
  const answers = [];
  for (let i = 0; i < an; i++) {
    const { name, next } = readName(buf, pos);
    pos = next;
    if (pos + 10 > buf.length) throw new Error("dns answer truncated");
    const type = buf.readUInt16BE(pos);
    const ttl = buf.readUInt32BE(pos + 4);
    const rdlen = buf.readUInt16BE(pos + 8);
    const rdata = buf.subarray(pos + 10, pos + 10 + rdlen);
    pos += 10 + rdlen;
    if (type === QTYPE.A && rdlen === 4) {
      answers.push({ name, type, ttl, address: [...rdata].join("."), family: 4 });
    } else if (type === QTYPE.AAAA && rdlen === 16) {
      answers.push({ name, type, ttl, address: formatIpv6(rdata), family: 6 });
    } else if (type === QTYPE.CNAME) {
      answers.push({ name, type, ttl, cname: readName(buf, pos - rdlen).name });
    }
  }
  return {
    id,
    rcode: flags & 0x0f,
    truncated: Boolean(flags & 0x0200),
    ad: Boolean(flags & 0x0020),
    answers,
  };
}

const DEFAULT_DOH = ["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"];
const DEFAULT_PLAIN = ["1.1.1.1", "8.8.8.8"];

export class Resolver {
  constructor(config = {}, { fetchImpl = fetch } = {}) {
    this.mode = config.mode ?? "doh";
    this.endpoints = config.endpoints?.length
      ? config.endpoints
      : this.mode === "doh"
        ? DEFAULT_DOH
        : DEFAULT_PLAIN;
    this.hosts = new Map(
      Object.entries(config.hosts ?? {}).map(([k, v]) => [k.toLowerCase(), v]),
    );
    this.cacheTtlMaxSec = config.cacheTtlMaxSec ?? 300;
    this.fallback = config.fallback ?? "none";
    this.fallbackSystemForLocal = config.fallbackSystemForLocal ?? true;
    this.requireAd = config.requireAd ?? false;
    this.allowLan = config.allowLan ?? false; // .local例外の条件（policyから注入）
    this.fetchImpl = fetchImpl;
    this.cache = new Map(); // host -> {expires, result} result: [{address,family}] | Error
    this.timeoutMs = config.timeoutMs ?? 5000;
  }

  async resolve(hostname) {
    const host = hostname.toLowerCase().replace(/\.$/, "");
    // hosts上書き最優先（値がIPならそのまま、名前なら再解決）
    if (this.hosts.has(host)) {
      const v = this.hosts.get(host);
      if (net.isIP(v)) return [{ address: v, family: net.isIP(v) }];
      return this.resolve(v);
    }
    if (host === "localhost" || host.endsWith(".localhost")) {
      return [
        { address: "127.0.0.1", family: 4 },
        { address: "::1", family: 6 },
      ];
    }
    if (net.isIP(host)) return [{ address: host, family: net.isIP(host) }];

    const cached = this.cache.get(host);
    if (cached && cached.expires > Date.now()) {
      if (cached.error) throw cached.error;
      return cached.result;
    }
    try {
      const { addrs, ttl } = await this.resolveUncached(host);
      if (addrs.length === 0) {
        const err = new Error(`dns: no records for ${host}`);
        err.code = "ENODATA";
        this.cache.set(host, { expires: Date.now() + 60_000, error: err });
        throw err;
      }
      const ttlSec = Math.min(Math.max(ttl ?? 60, 5), this.cacheTtlMaxSec);
      this.cache.set(host, { expires: Date.now() + ttlSec * 1000, result: addrs });
      return addrs;
    } catch (err) {
      if (err.code === "ENOTFOUND" || err.code === "ENODATA") {
        this.cache.set(host, { expires: Date.now() + 60_000, error: err });
      }
      throw err;
    }
  }

  async resolveUncached(host) {
    if (host.endsWith(".local") && this.mode !== "system") {
      if (this.allowLan && this.fallbackSystemForLocal) return this.resolveSystem(host);
      throw Object.assign(new Error(`dns: .local not resolvable via ${this.mode}: ${host}`), {
        code: "ENOTFOUND",
      });
    }
    try {
      switch (this.mode) {
        case "system":
          return this.resolveSystem(host);
        case "doh":
        case "dot":
        case "plain":
          return this.resolveWire(host);
        default:
          throw new Error(`dns: unknown mode ${this.mode}`);
      }
    } catch (err) {
      if (this.fallback === "system" && this.mode !== "system") {
        return this.resolveSystem(host);
      }
      throw err;
    }
  }

  async resolveSystem(host) {
    const addrs = await systemLookup(host, { all: true, verbatim: true });
    return { addrs, ttl: 60 };
  }

  // A/AAAA並行 + CNAME追跡
  async resolveWire(host) {
    let current = host;
    for (let depth = 0; depth < 8; depth++) {
      const [a, aaaa] = await Promise.all([
        this.query(current, QTYPE.A),
        this.query(current, QTYPE.AAAA),
      ]);
      const addrs = [...a.answers, ...aaaa.answers].filter((r) => r.address);
      if (addrs.length > 0) {
        return {
          addrs: addrs.map(({ address, family }) => ({ address, family })),
          ttl: Math.min(...addrs.map((r) => r.ttl)),
        };
      }
      const cname = [...a.answers, ...aaaa.answers].find((r) => r.cname);
      if (!cname) return { addrs: [], ttl: 60 };
      current = cname.cname.toLowerCase();
      if (this.hosts.has(current)) {
        const v = this.hosts.get(current);
        if (net.isIP(v)) return { addrs: [{ address: v, family: net.isIP(v) }], ttl: 60 };
        current = v.toLowerCase();
      }
    }
    throw new Error(`dns: CNAME chain too deep for ${host}`);
  }

  async query(name, qtype) {
    let lastErr;
    for (const endpoint of this.endpoints) {
      try {
        const wire = encodeDnsQuery(name, qtype);
        const respBuf =
          this.mode === "doh"
            ? await this.queryDoh(endpoint, wire)
            : this.mode === "dot"
              ? await this.queryDot(endpoint, wire)
              : await this.queryPlain(endpoint, wire);
        const resp = parseDnsResponse(respBuf);
        if (resp.rcode === 3) {
          throw Object.assign(new Error(`dns: NXDOMAIN ${name}`), { code: "ENOTFOUND" });
        }
        if (resp.rcode !== 0) throw new Error(`dns: rcode ${resp.rcode} for ${name}`);
        if (this.requireAd && !resp.ad) throw new Error(`dns: AD bit missing for ${name}`);
        return resp;
      } catch (err) {
        if (err.code === "ENOTFOUND") throw err;
        lastErr = err;
      }
    }
    throw lastErr ?? new Error("dns: all endpoints failed");
  }

  async queryDoh(endpoint, wire) {
    const res = await this.fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/dns-message",
        accept: "application/dns-message",
      },
      body: wire,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`doh: HTTP ${res.status} from ${endpoint}`);
    return Buffer.from(await res.arrayBuffer());
  }

  queryDot(endpoint, wire) {
    const { host, port } = parseEndpoint(endpoint, 853);
    return new Promise((resolve, reject) => {
      const sock = tls.connect(
        { host, port, servername: host, timeout: this.timeoutMs },
        () => {
          const len = Buffer.alloc(2);
          len.writeUInt16BE(wire.length, 0);
          sock.write(Buffer.concat([len, wire]));
        },
      );
      const chunks = [];
      sock.on("data", (c) => {
        chunks.push(c);
        const buf = Buffer.concat(chunks);
        if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
          sock.end();
          resolve(buf.subarray(2, 2 + buf.readUInt16BE(0)));
        }
      });
      sock.on("timeout", () => sock.destroy(new Error("dot: timeout")));
      sock.on("error", reject);
    });
  }

  queryPlain(endpoint, wire) {
    const { host, port } = parseEndpoint(endpoint, 53);
    const family = net.isIP(host) === 6 ? "udp6" : "udp4";
    return new Promise((resolve, reject) => {
      const sock = dgram.createSocket(family);
      const timer = setTimeout(() => {
        sock.close();
        reject(new Error("dns plain: timeout"));
      }, this.timeoutMs);
      sock.on("message", (msg) => {
        clearTimeout(timer);
        sock.close();
        // TCビットが立っていたらTCPで再試行
        if (msg.length >= 3 && msg[2] & 0x02) {
          this.queryPlainTcp(host, port, wire).then(resolve, reject);
        } else {
          resolve(msg);
        }
      });
      sock.on("error", (err) => {
        clearTimeout(timer);
        sock.close();
        reject(err);
      });
      sock.send(wire, port, host, (err) => {
        if (err) {
          clearTimeout(timer);
          sock.close();
          reject(err);
        }
      });
    });
  }

  queryPlainTcp(host, port, wire) {
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host, port, timeout: this.timeoutMs }, () => {
        const len = Buffer.alloc(2);
        len.writeUInt16BE(wire.length, 0);
        sock.write(Buffer.concat([len, wire]));
      });
      const chunks = [];
      sock.on("data", (c) => {
        chunks.push(c);
        const buf = Buffer.concat(chunks);
        if (buf.length >= 2 && buf.length >= 2 + buf.readUInt16BE(0)) {
          sock.end();
          resolve(buf.subarray(2, 2 + buf.readUInt16BE(0)));
        }
      });
      sock.on("timeout", () => sock.destroy(new Error("dns plain tcp: timeout")));
      sock.on("error", reject);
    });
  }
}

function parseEndpoint(endpoint, defaultPort) {
  const s = String(endpoint);
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(s);
  if (v6) return { host: v6[1], port: v6[2] ? Number(v6[2]) : defaultPort };
  const idx = s.lastIndexOf(":");
  if (idx > 0 && /^\d+$/.test(s.slice(idx + 1)) && s.indexOf(":") === idx) {
    return { host: s.slice(0, idx), port: Number(s.slice(idx + 1)) };
  }
  return { host: s, port: defaultPort };
}
