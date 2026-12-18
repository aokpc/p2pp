// Cookie jar: DataChannelセッション単位。Set-Cookieはブラウザへ渡さない。
import { readFileSync, writeFileSync } from "node:fs";

export class CookieJar {
  constructor({ persistFile = null } = {}) {
    this.cookies = new Map(); // key: domain|path|name
    this.persistFile = persistFile;
    if (persistFile) {
      try {
        const arr = JSON.parse(readFileSync(persistFile, "utf8"));
        for (const c of arr) this.cookies.set(key(c), c);
      } catch {
        /* 無ければ空で開始 */
      }
    }
  }

  // Set-Cookieヘッダ値（複数）を保存
  storeFromHeaders(setCookieValues, requestUrl) {
    for (const raw of setCookieValues ?? []) this.storeOne(raw, requestUrl);
    this.save();
  }

  storeOne(raw, requestUrl) {
    const parts = String(raw).split(";");
    const first = parts.shift();
    const eq = first.indexOf("=");
    if (eq < 0) return;
    const name = first.slice(0, eq).trim();
    const value = first.slice(eq + 1).trim();
    if (!name) return;
    const host = requestUrl.hostname.toLowerCase();
    const cookie = {
      name,
      value,
      domain: host,
      hostOnly: true,
      path: defaultPath(requestUrl.pathname),
      secure: false,
      expires: null,
    };
    for (const attr of parts) {
      const i = attr.indexOf("=");
      const k = (i < 0 ? attr : attr.slice(0, i)).trim().toLowerCase();
      const v = i < 0 ? "" : attr.slice(i + 1).trim();
      if (k === "domain" && v) {
        const d = v.replace(/^\./, "").toLowerCase();
        // 要求ホストがそのドメイン配下でなければ無視
        if (host === d || host.endsWith("." + d)) {
          cookie.domain = d;
          cookie.hostOnly = false;
        }
      } else if (k === "path" && v.startsWith("/")) {
        cookie.path = v;
      } else if (k === "max-age") {
        const sec = Number(v);
        if (Number.isFinite(sec)) cookie.expires = Date.now() + sec * 1000;
      } else if (k === "expires" && cookie.expires === null) {
        const t = Date.parse(v);
        if (Number.isFinite(t)) cookie.expires = t;
      } else if (k === "secure") {
        cookie.secure = true;
      }
    }
    if (cookie.expires !== null && cookie.expires <= Date.now()) {
      this.cookies.delete(key(cookie));
      return;
    }
    this.cookies.set(key(cookie), cookie);
  }

  // 対象URLへ送るCookieヘッダ値。無ければnull。
  headerFor(url) {
    const host = url.hostname.toLowerCase();
    const path = url.pathname || "/";
    const secureScheme = url.protocol === "https:" || url.protocol === "wss:";
    const now = Date.now();
    const matched = [];
    for (const [k, c] of this.cookies) {
      if (c.expires !== null && c.expires <= now) {
        this.cookies.delete(k);
        continue;
      }
      const domainOk = c.hostOnly
        ? host === c.domain
        : host === c.domain || host.endsWith("." + c.domain);
      if (!domainOk) continue;
      if (!pathMatches(path, c.path)) continue;
      if (c.secure && !secureScheme) continue;
      matched.push(c);
    }
    if (matched.length === 0) return null;
    matched.sort((a, b) => b.path.length - a.path.length);
    return matched.map((c) => `${c.name}=${c.value}`).join("; ");
  }

  save() {
    if (!this.persistFile) return;
    try {
      writeFileSync(this.persistFile, JSON.stringify([...this.cookies.values()]), {
        mode: 0o600,
      });
    } catch {
      /* 永続化失敗は致命的でない */
    }
  }
}

const key = (c) => `${c.domain}|${c.path}|${c.name}`;

function defaultPath(pathname) {
  if (!pathname || !pathname.startsWith("/")) return "/";
  const idx = pathname.lastIndexOf("/");
  return idx <= 0 ? "/" : pathname.slice(0, idx);
}

function pathMatches(path, cookiePath) {
  if (path === cookiePath) return true;
  if (path.startsWith(cookiePath)) {
    return cookiePath.endsWith("/") || path[cookiePath.length] === "/";
  }
  return false;
}
