// Service Worker（表示オリジン、scope "/"）。fetch 横取り専任（DESIGN §6.2）。
// 接続保持は親ページ（コントロールオリジン）、中継は bridge ページ経由。
importScripts("/rewrite.js");

const R = self.ProxyRewrite;
const VIEW_ORIGIN = self.location.origin;
const REWRITE_LIMIT = 8 * 1024 * 1024; // 書き換え全量バッファ上限
const STATIC_PATHS = new Set([
  "/", "/index.html", "/index", "/fallback.html", "/fallback",
  "/bridge.html", "/bridge", "/bridge.js",
  "/sw.js", "/hook.js", "/rewrite.js", "/favicon.ico", "/_headers", "/_redirects",
]);

let bridgePort = null;      // bridge ページとの MessageChannel port
let controlOrigin = null;   // bridge-connect で受け取る
let reqSeq = 0;
const clientTargets = new Map(); // clientId -> 対象 URL（同一オリジン相対リクエストの解決用）

self.addEventListener("install", (event) => {
  event.waitUntil(Promise.all([self.skipWaiting(), loadHookSource().catch(() => null)]));
});
self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

// ---- hook.js 取得（キャッシュ） ----
let hookPromise = null;
function loadHookSource() {
  if (!hookPromise) {
    hookPromise = fetch("/hook.js", { cache: "no-cache" })
      .then((r) => (r.ok ? r.text() : Promise.reject(new Error("hook.js " + r.status))))
      .catch((e) => { hookPromise = null; throw e; });
  }
  return hookPromise;
}

// ---- メッセージ ----
self.addEventListener("message", (event) => {
  const d = event.data || {};
  const sourceUrl = event.source && event.source.url ? new URL(event.source.url) : null;

  if (d.kind === "bridge-connect") {
    // ブリッジページからのみ受け付ける
    // Pages の clean URL で /bridge.html は /bridge に 308 されるため両方許可
    if (!sourceUrl || sourceUrl.origin !== VIEW_ORIGIN ||
        (sourceUrl.pathname !== "/bridge.html" && sourceUrl.pathname !== "/bridge")) return;
    if (!event.ports || !event.ports[0]) return;
    bridgePort = event.ports[0];
    controlOrigin = d.controlOrigin || null;
    bridgePort.onmessage = (ev) => {
      const m = ev.data || {};
      if (m.kind === "history") forwardHistory(m.dir);
      else if (m.kind === "bridge-disconnect") { bridgePort = null; }
    };
    bridgePort.start && bridgePort.start();
    return;
  }

  if (d.kind === "ws-open") {
    const port = event.ports && event.ports[0];
    if (!port) return;
    if (!bridgePort) {
      port.postMessage({ t: "error", code: "no-bridge", message: "プロキシに接続されていません" });
      return;
    }
    bridgePort.postMessage(
      { kind: "ws-open", id: d.id, url: d.url, protocols: d.protocols || [] },
      [port]
    );
    return;
  }

  if (d.kind === "nav") {
    if (bridgePort) bridgePort.postMessage({ kind: "nav", url: d.url, title: d.title || "" });
    return;
  }
});

async function forwardHistory(dir) {
  const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: false });
  for (const c of clients) {
    const u = new URL(c.url);
    if (u.origin === VIEW_ORIGIN && u.pathname.startsWith("/p/")) {
      c.postMessage({ kind: "history", dir });
    }
  }
}

// ---- fetch 横取り ----
self.addEventListener("fetch", (event) => {
  event.respondWith(handleFetch(event));
});

async function handleFetch(event) {
  const req = event.request;
  const url = new URL(req.url);

  if (url.origin === VIEW_ORIGIN) {
    const target = R.decodeProxyPath(url.pathname);
    if (target) {
      // GET フォーム送信等で付いたクエリを対象 URL へマージする
      let t = target;
      if (url.search) {
        const tu = new URL(target);
        const merged = new URLSearchParams(tu.search);
        for (const [k, v] of new URLSearchParams(url.search)) merged.set(k, v);
        tu.search = merged.toString();
        t = tu.href;
      }
      return proxyRequest(event, t);
    }
    if (STATIC_PATHS.has(url.pathname)) return fetch(req);
    // 書き換え漏れの同一オリジン相対リクエスト: クライアントの対象オリジン基準で解決
    const clientTarget = clientTargets.get(event.clientId);
    if (clientTarget) {
      const resolved = new URL(url.pathname + url.search, clientTarget);
      return proxyRequest(event, resolved.href);
    }
    return fetch(req);
  }

  // コントロールオリジン宛ては素通し
  if (controlOrigin && url.origin === controlOrigin) return fetch(req);
  // キャッチオール: その URL 自体を中継対象にする（http/https のみ）
  if (url.protocol === "http:" || url.protocol === "https:") {
    return proxyRequest(event, req.url);
  }
  return fetch(req);
}

function errorResponse(status, title, message, isDocument) {
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  if (isDocument) {
    return new Response(
      `<!DOCTYPE html><html lang="ja"><meta charset="utf-8"><title>${esc(title)}</title>` +
      `<body style="font-family:sans-serif;padding:2em"><h1>${esc(title)}</h1><p>${esc(message)}</p></body></html>`,
      { status, headers: { "Content-Type": "text/html; charset=utf-8" } }
    );
  }
  return new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
}

async function proxyRequest(event, targetUrl) {
  const req = event.request;
  const isDocument = req.destination === "document" || req.destination === "iframe";

  if (isDocument) {
    const cid = event.resultingClientId || event.clientId;
    if (cid) clientTargets.set(cid, targetUrl);
    if (bridgePort) bridgePort.postMessage({ kind: "nav", url: targetUrl, title: "" });
  }

  if (!bridgePort) {
    return errorResponse(503, "プロキシ未接続",
      "コントロールページから接続してください。bridge が接続されていません。", isDocument);
  }

  // ヘッダ整形:
  // - Cookie は agent jar 管理のため送らない
  // - Referer は対象 URL に復号、Origin は「ページの」オリジンに直す
  //   （対象オリジンにするとクロスオリジン fetch で誤る）
  // - Accept-Encoding は中継側で復号できる範囲に固定する（zstd 等を除く）。
  //   復号済み本文が届くため HTML/CSS 書き換えも常に可能。
  // - Sec-Fetch-Site は表示オリジン基準で計算されていて上流には誤りなので落とす
  // - hop-by-hop は中継先で再構成されるため送らない
  const pageTarget = (event.clientId && clientTargets.get(event.clientId)) ||
    (event.resultingClientId && clientTargets.get(event.resultingClientId)) || null;
  const headers = [];
  for (const [k, v] of req.headers.entries()) {
    const lk = k.toLowerCase();
    if (lk === "cookie" || lk === "sec-fetch-site" ||
        lk === "host" || lk === "connection" || lk === "keep-alive" ||
        lk === "proxy-connection" || lk === "te" || lk === "trailer" ||
        lk === "transfer-encoding" || lk === "upgrade") continue;
    if (lk === "accept-encoding") {
      headers.push([k, "gzip, deflate, br"]);
      continue;
    }
    if (lk === "referer") {
      try {
        const ru = new URL(v);
        const rt = R.decodeProxyPath(ru.pathname);
        headers.push([k, rt ? rt + ru.search : v]);
      } catch { headers.push([k, v]); }
      continue;
    }
    if (lk === "origin") {
      let pageOrigin = null;
      try { pageOrigin = pageTarget ? new URL(pageTarget).origin : null; } catch { /* noop */ }
      headers.push([k, pageOrigin || new URL(targetUrl).origin]);
      continue;
    }
    headers.push([k, v]);
  }
  if (!headers.some(([k]) => k.toLowerCase() === "accept-encoding")) {
    headers.push(["accept-encoding", "gzip, deflate, br"]);
  }
  // Referer は headers に現れないことがあるため request.referrer から補う
  if (!headers.some(([k]) => k.toLowerCase() === "referer") && req.referrer) {
    try {
      const ru = new URL(req.referrer);
      const rt = R.decodeProxyPath(ru.pathname);
      if (rt) headers.push(["referer", rt + ru.search]);
    } catch { /* noop */ }
  }

  // Origin も headers に現れないことがある。ブラウザが付ける条件
  // （POST 等 / CORS）ではページオリジンで補う
  if (!headers.some(([k]) => k.toLowerCase() === "origin") &&
      (req.mode === "cors" || !["GET", "HEAD"].includes(req.method))) {
    let pageOrigin = null;
    try { pageOrigin = pageTarget ? new URL(pageTarget).origin : null; } catch { /* noop */ }
    headers.push(["origin", pageOrigin || new URL(targetUrl).origin]);
  }

  const channel = new MessageChannel();
  const port = channel.port1;
  const id = ++reqSeq;
  bridgePort.postMessage(
    { kind: "proxy-request", id, method: req.method, url: targetUrl, headers },
    [channel.port2]
  );

  // リクエストボディをストリーム送信
  (async () => {
    try {
      if (req.method !== "GET" && req.method !== "HEAD" && req.body) {
        const reader = req.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
          port.postMessage({ t: "req-data", chunk: buf }, [buf]);
        }
      }
      port.postMessage({ t: "req-end" });
    } catch {
      try { port.postMessage({ t: "abort" }); } catch { /* ignore */ }
    }
  })();
  if (req.signal) {
    req.signal.addEventListener("abort", () => {
      try { port.postMessage({ t: "abort" }); } catch { /* ignore */ }
    });
  }

  // head 待ち
  const head = await new Promise((resolve) => {
    port.onmessage = (ev) => {
      const d = ev.data || {};
      if (d.t === "head") resolve({ ok: true, head: d });
      else if (d.t === "error") resolve({ ok: false, code: d.code, message: d.message });
      // head 前の data はプロトコル違反として無視
    };
  });
  if (!head.ok) {
    return errorResponse(502, "中継エラー",
      `${head.code || "error"}: ${head.message || ""}`, isDocument);
  }

  const status = head.head.status || 200;
  const statusText = head.head.statusText || "";
  const respHeaders = head.head.headers || [];
  const contentType = (respHeaders.find(([k]) => k.toLowerCase() === "content-type") || [])[1] || "";
  const noBody = req.method === "HEAD" || status === 204 || status === 205 || status === 304;
  const contentEncoding =
    (respHeaders.find(([k]) => k.toLowerCase() === "content-encoding") || [])[1] || "";
  // 圧縮されたまま届いた本文は UTF-8 として読めない（文字化け）ため書き換えず素通しし、
  // ブラウザに復号させる
  const wantRewrite = !noBody && status >= 200 && status < 300 &&
    (!contentEncoding || contentEncoding.toLowerCase() === "identity") &&
    (R.isHtmlContentType(contentType) || R.isCssContentType(contentType));

  const makeHeaders = (rewritten) =>
    R.filterResponseHeaders(respHeaders, { targetUrl, viewOrigin: VIEW_ORIGIN, rewritten });

  if (noBody) {
    // 残りのメッセージは読み捨てる
    port.onmessage = () => {};
    return new Response(null, { status, statusText, headers: makeHeaders(false) });
  }

  if (wantRewrite) {
    // 全量バッファ（上限超過時は素通しストリームへ切替）
    const buffered = await collectUntil(port, REWRITE_LIMIT);
    if (buffered.complete) {
      const text = new TextDecoder("utf-8").decode(concatChunks(buffered.chunks));
      let out;
      if (R.isHtmlContentType(contentType)) {
        let hookSource = "";
        try { hookSource = await loadHookSource(); } catch { /* hook 無しで続行 */ }
        out = R.rewriteHtml(text, { targetUrl, viewOrigin: VIEW_ORIGIN, hookSource });
      } else {
        out = R.rewriteCss(text, targetUrl, VIEW_ORIGIN);
      }
      return new Response(out, { status, statusText, headers: makeHeaders(true) });
    }
    if (buffered.error) {
      return errorResponse(502, "中継エラー", buffered.error, isDocument);
    }
    // 上限超過: バッファ済み分 + 続きをストリームで素通し（hook 無し）
    const stream = streamFromPort(port, buffered.chunks);
    return new Response(stream, { status, statusText, headers: makeHeaders(false) });
  }

  const stream = streamFromPort(port, []);
  return new Response(stream, { status, statusText, headers: makeHeaders(false) });
}

function concatChunks(chunks) {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

// port から end まで、または limit 超過まで集める。
function collectUntil(port, limit) {
  return new Promise((resolve) => {
    const chunks = [];
    let total = 0;
    port.onmessage = (ev) => {
      const d = ev.data || {};
      if (d.t === "data") {
        const chunk = new Uint8Array(d.chunk);
        chunks.push(chunk);
        total += chunk.byteLength;
        try { port.postMessage({ t: "consumed", bytes: chunk.byteLength }); } catch { /* ignore */ }
        if (total > limit) resolve({ complete: false, chunks });
      } else if (d.t === "end") {
        resolve({ complete: true, chunks });
      } else if (d.t === "error") {
        resolve({ complete: false, chunks, error: `${d.code || "error"}: ${d.message || ""}` });
      }
    };
  });
}

// port の data/end/error を ReadableStream 化。prefix は先に流す。
function streamFromPort(port, prefix) {
  let controllerRef = null;
  const queue = prefix.slice();
  let ended = false;
  let errored = null;
  let consumedPending = 0;
  const reportConsumed = (force) => {
    if (consumedPending >= 65536 || (force && consumedPending > 0)) {
      try { port.postMessage({ t: "consumed", bytes: consumedPending }); } catch { /* ignore */ }
      consumedPending = 0;
    }
  };
  // ブラウザが pull した分だけ enqueue し、消費量を control へ返して
  // WINDOW_UPDATE の根拠にする（無制限キューイングと先行受信を防ぐ）
  const pump = () => {
    if (!controllerRef) return;
    while (queue.length && controllerRef.desiredSize > 0) {
      const chunk = queue.shift();
      controllerRef.enqueue(chunk);
      consumedPending += chunk.byteLength;
    }
    reportConsumed(false);
    if (!queue.length && errored) {
      reportConsumed(true);
      try { controllerRef.error(new Error(errored)); } catch { /* ignore */ }
    } else if (!queue.length && ended) {
      reportConsumed(true);
      try { controllerRef.close(); } catch { /* ignore */ }
    }
  };
  port.onmessage = (ev) => {
    const d = ev.data || {};
    if (d.t === "data") queue.push(new Uint8Array(d.chunk));
    else if (d.t === "end") ended = true;
    else if (d.t === "error") errored = `${d.code || "error"}: ${d.message || ""}`;
    pump();
  };
  return new ReadableStream({
    start(controller) { controllerRef = controller; },
    pull() { pump(); },
    cancel() {
      try { port.postMessage({ t: "abort" }); } catch { /* ignore */ }
    },
  }, { highWaterMark: 4 });
}
