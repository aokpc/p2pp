// 上流接続: ポリシー検査 + 検証済みIPへのpinning接続（SNI/Host/証明書検証は元ホスト名）
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import WebSocket from "ws";
import { checkUrl, checkResolved, PolicyError } from "./policy.mjs";

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

export async function resolveTarget(url, policy, resolver) {
  checkUrl(url, policy);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const ips = net.isIP(host)
    ? [{ address: host, family: net.isIP(host) }]
    : await resolver.resolve(host);
  checkResolved(url, ips, policy);
  return ips;
}

// 検証済みIPだけを返すlookup。NodeのautoSelectFamily（Happy Eyeballs）に乗る。
export function pinnedLookup(ips) {
  return (hostname, options, callback) => {
    if (typeof options === "function") {
      callback = options;
      options = {};
    }
    if (options.all) {
      callback(null, ips.map(({ address, family }) => ({ address, family })));
    } else {
      const first = ips[0];
      callback(null, first.address, first.family);
    }
  };
}

function headersToObject(pairs, jar, url) {
  const obj = {};
  let browserCookie = null;
  for (const [k, v] of pairs ?? []) {
    const key = String(k).toLowerCase();
    if (HOP_BY_HOP.has(key) || key === "set-cookie") continue;
    if (key === "cookie") {
      browserCookie = browserCookie ? `${browserCookie}; ${v}` : String(v);
      continue;
    }
    if (obj[key] === undefined) obj[key] = v;
    else if (Array.isArray(obj[key])) obj[key].push(v);
    else obj[key] = [obj[key], v];
  }
  const jarCookie = jar?.headerFor(url);
  const cookie = [browserCookie, jarCookie].filter(Boolean).join("; ");
  if (cookie) obj.cookie = cookie;
  return obj;
}

function responseHeaderPairs(res, jar, url) {
  const pairs = [];
  const setCookies = [];
  for (let i = 0; i + 1 < res.rawHeaders.length; i += 2) {
    const k = res.rawHeaders[i];
    const v = res.rawHeaders[i + 1];
    const key = k.toLowerCase();
    if (key === "set-cookie") {
      setCookies.push(v);
      continue; // ブラウザへは渡さない
    }
    if (HOP_BY_HOP.has(key) || key === "content-length" || key === "content-encoding") continue;
    pairs.push([k, v]);
  }
  if (jar && setCookies.length) jar.storeFromHeaders(setCookies, url);
  return pairs;
}

// 戻り値: {req, response: Promise<{status,statusText,headers,res}>}
// 呼び出し側は req へボディを書き、end() する。リダイレクトは追わない。
export async function startHttpRequest({ method, url: urlStr, headers, policy, resolver, jar }) {
  const url = new URL(urlStr);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PolicyError("policy-scheme", `not http(s): ${urlStr}`);
  }
  const ips = await resolveTarget(url, policy, resolver);
  const isHttps = url.protocol === "https:";
  const lib = isHttps ? https : http;
  const agent = new lib.Agent({
    lookup: pinnedLookup(ips),
    autoSelectFamily: true,
    keepAlive: false,
  });
  const req = lib.request(url, {
    method: method || "GET",
    headers: headersToObject(headers, jar, url),
    agent,
    // SNI/証明書検証は元ホスト名（IPリテラルの場合はそのIP）
    servername: net.isIP(url.hostname.replace(/^\[|\]$/g, ""))
      ? undefined
      : url.hostname,
  });
  const response = new Promise((resolve, reject) => {
    req.once("response", (res) => {
      // 圧縮本文はここで復号する（SW が組み立てた Response はブラウザが復号しないため）
      const enc = String(res.headers["content-encoding"] || "").toLowerCase();
      let body = res;
      if (enc === "gzip" || enc === "x-gzip") body = res.pipe(zlib.createGunzip());
      else if (enc === "deflate") body = res.pipe(zlib.createInflate());
      else if (enc === "br") body = res.pipe(zlib.createBrotliDecompress());
      resolve({
        status: res.statusCode,
        statusText: res.statusMessage ?? "",
        headers: responseHeaderPairs(res, jar, url),
        res: body,
      });
    });
    req.once("error", reject);
  });
  return { req, response, url };
}

export async function connectUpstreamWs({ url: urlStr, protocols, headers, policy, resolver, jar }) {
  const url = new URL(urlStr);
  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new PolicyError("policy-scheme", `not ws(s): ${urlStr}`);
  }
  const ips = await resolveTarget(url, policy, resolver);
  const isSecure = url.protocol === "wss:";
  const lib = isSecure ? https : http;
  const agent = new lib.Agent({
    lookup: pinnedLookup(ips),
    autoSelectFamily: true,
    keepAlive: false,
  });
  const ws = new WebSocket(urlStr, protocols?.length ? protocols : undefined, {
    headers: headersToObject(headers, jar, url),
    agent,
    servername: net.isIP(url.hostname.replace(/^\[|\]$/g, ""))
      ? undefined
      : url.hostname,
    handshakeTimeout: 15000,
  });
  if (jar) {
    ws.once("upgrade", (res) => {
      const setCookies = res.headers["set-cookie"];
      if (setCookies?.length) jar.storeFromHeaders(setCookies, url);
    });
  }
  return ws;
}
