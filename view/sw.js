// Service Worker（表示オリジン、scope "/"）。fetch 横取り専任（DESIGN §6.2）。
// 接続保持は親ページ（コントロールオリジン）、中継は bridge ページ経由。
importScripts("/rewrite.js");

const R = self.ProxyRewrite;
const VIEW_ORIGIN = self.location.origin;
// Safari の SW では DecompressionStream が使えない場合がある。その場合は
// 圧縮を要求せず identity で受け、旧 agent（復号なし）でも文字化けしないようにする
const ACCEPT_ENCODING =
  typeof DecompressionStream !== "undefined" ? "gzip, deflate" : "identity";
const REWRITE_LIMIT = 8 * 1024 * 1024; // 書き換え全量バッファ上限
const STATIC_PATHS = new Set([
  "/", "/index.html", "/index", "/fallback.html", "/fallback",
  "/bridge.html", "/bridge", "/bridge.js",
  "/sw.js", "/hook.js", "/rewrite.js", "/favicon.ico", "/_headers", "/_redirects",
]);

let bridgePort = null;      // bridge ページとの MessageChannel port
let controlOrigin = null;   // bridge-connect で受け取る
let clientInfo = null;      // bridge ページ（window）の UA/言語。SW 内 navigator が空の Safari 対策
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

  if (d.kind === "skip-waiting") {
    self.skipWaiting();
    return;
  }
  if (d.kind === "bridge-connect") {
    // ブリッジページからのみ受け付ける
    // Pages の clean URL で /bridge.html は /bridge に 308 されるため両方許可
    if (!sourceUrl || sourceUrl.origin !== VIEW_ORIGIN ||
        (sourceUrl.pathname !== "/bridge.html" && sourceUrl.pathname !== "/bridge")) return;
    if (!event.ports || !event.ports[0]) return;
    bridgePort = event.ports[0];
    controlOrigin = d.controlOrigin || null;
    clientInfo = d.clientInfo || null;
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

  if (url.origin === VIEW_ORIGIN && url.pathname === "/__headers_echo") {
    return new Response(JSON.stringify({
      swVersion: "headers-echo-1",
      headers: [...req.headers.entries()],
      swUserAgent: navigator.userAgent || null,
      swLanguages: navigator.languages || null,
      clientInfo,
      hasDecompressionStream: typeof DecompressionStream !== "undefined",
    }, null, 2), { headers: { "Content-Type": "application/json" } });
  }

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

// リクエスト元ページの対象オリジン（clientTargets 優先、無ければ referrer の /p/ 復号）
function pageOriginFor(event) {
  const t = (event.clientId && clientTargets.get(event.clientId)) ||
    (event.resultingClientId && clientTargets.get(event.resultingClientId)) || null;
  if (t) {
    try { return new URL(t).origin; } catch { /* fallthrough */ }
  }
  try {
    const ref = event.request && event.request.referrer;
    if (ref) {
      const ru = new URL(ref);
      const rt = R.decodeProxyPath(ru.pathname);
      if (rt) return new URL(rt).origin;
    }
  } catch { /* ignore */ }
  return null;
}

async function proxyRequest(event, targetUrl) {
  const req = event.request;
  const isDocument = req.destination === "document" || req.destination === "iframe";

  // reCAPTCHA は中継せず Google から直接読ませる。
  // 中継すると anchor iframe のオリジンが表示オリジンになり、
  // grecaptcha 本体の postMessage オリジン検証（google.com 前提）が
  // 失敗して読み込みエラーになる。co（埋め込み元オリジン）は
  // 対象サイトのオリジンに書き換え、sitekey のドメイン検証を通す。
  try {
    const tu = new URL(targetUrl);
    const isRecaptcha =
      ((tu.hostname === "www.google.com" || tu.hostname === "www.recaptcha.net" ||
        tu.hostname === "recaptcha.net") && tu.pathname.startsWith("/recaptcha/")) ||
      (tu.hostname === "www.gstatic.com" && tu.pathname.startsWith("/recaptcha/"));
    if (isRecaptcha) {
      if (tu.searchParams.has("co")) {
        const pageOrigin = pageOriginFor(event) || "https://www.google.com";
        // 本体の co 形式に合わせ、base64 のパディング = は . に置く
        const co = btoa(pageOrigin + ":443").replace(/=+$/, ".");
        if (tu.searchParams.get("co") !== co) {
          tu.searchParams.set("co", co);
          return Response.redirect(tu.toString(), 302);
        }
      }
      // 既に Google へ直接向いているリクエスト（キャッチオール経由）は素通し。
      // ここで 302 すると同一 URL へのリダイレクトを SW が再横取りして無限ループになる
      if (new URL(req.url).origin === tu.origin) return fetch(req);
      return Response.redirect(tu.toString(), 302);
    }
  } catch { /* ignore */ }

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
      headers.push([k, ACCEPT_ENCODING]);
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
    headers.push(["accept-encoding", ACCEPT_ENCODING]);
  }
  // 空値で入っている UA/言語は欠けているものとして扱う（Safari のドキュメント遷移）
  for (let i = headers.length - 1; i >= 0; i--) {
    const lk = headers[i][0].toLowerCase();
    if ((lk === "user-agent" || lk === "accept-language") && !String(headers[i][1]).trim()) {
      headers.splice(i, 1);
    }
  }
  // Safari の SW では User-Agent / Accept-Language が headers に現れないため補う。
  // SW 内 navigator も空の場合があるので bridge ページから受け取った値を優先する
  const ua = (clientInfo && clientInfo.userAgent) || navigator.userAgent;
  if (!headers.some(([k]) => k.toLowerCase() === "user-agent") && ua) {
    headers.push(["user-agent", ua]);
  }
  if (!headers.some(([k]) => k.toLowerCase() === "accept-language")) {
    const langs = (clientInfo && clientInfo.languages && clientInfo.languages.length)
      ? clientInfo.languages
      : (navigator.languages && navigator.languages.length)
        ? navigator.languages : [navigator.language].filter(Boolean);
    if (langs.length) {
      headers.push(["accept-language",
        langs.map((l, i) => i === 0 ? l : `${l};q=${Math.max(0.1, 1 - i * 0.1).toFixed(1)}`).join(",")]);
    }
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
    ((respHeaders.find(([k]) => k.toLowerCase() === "content-encoding") || [])[1] || "")
      .toLowerCase().trim();
  // 圧縮本文は SW 側でも復号する（旧 agent が圧縮のまま渡しても文字化けしない）。
  // SW が組み立てた Response はブラウザが自動復号しないため必須。
  const decompressFormat =
    (contentEncoding === "gzip" || contentEncoding === "x-gzip") ? "gzip"
    : contentEncoding === "deflate" ? "deflate" : null;
  const canDecompress = !!decompressFormat && typeof DecompressionStream !== "undefined";
  const wantRewrite = !noBody && status >= 200 && status < 300 &&
    (!contentEncoding || contentEncoding === "identity" || canDecompress) &&
    (R.isHtmlContentType(contentType) || R.isCssContentType(contentType));

  const makeHeaders = (rewritten) => {
    let hs = R.filterResponseHeaders(respHeaders,
      { targetUrl, viewOrigin: VIEW_ORIGIN, rewritten: rewritten || canDecompress });
    if (rewritten) {
      // 本文は UTF-8 で出し直すため charset を合わせる
      hs = hs.map(([k, v]) => k.toLowerCase() === "content-type"
        ? [k, v.replace(/;\s*charset=[^;]*/i, "") + "; charset=utf-8"] : [k, v]);
    }
    return hs;
  };
  const bodyStream = () => {
    const raw = streamFromPort(port, []);
    return canDecompress ? raw.pipeThrough(new DecompressionStream(decompressFormat)) : raw;
  };

  if (noBody) {
    // 残りのメッセージは読み捨てる
    port.onmessage = () => {};
    return new Response(null, { status, statusText, headers: makeHeaders(false) });
  }

  if (wantRewrite) {
    // 全量バッファ（上限超過時は素通しストリームへ切替）
    const buffered = await collectStream(bodyStream(), REWRITE_LIMIT);
    if (buffered.complete) {
      const bytes = concatChunks(buffered.chunks);
      const text = decodeText(bytes, contentType);
      let out;
      if (R.isHtmlContentType(contentType)) {
        let hookSource = "";
        try { hookSource = await loadHookSource(); } catch { /* hook 無しで続行 */ }
        out = R.rewriteHtml(text, { targetUrl, viewOrigin: VIEW_ORIGIN, hookSource });
        out = out.replace(/(<meta\b[^>]*charset\s*=\s*["']?)[^"'\s;>]+/i, "$1utf-8");
      } else {
        out = R.rewriteCss(text, targetUrl, VIEW_ORIGIN);
      }
      return new Response(out, { status, statusText, headers: makeHeaders(true) });
    }
    if (buffered.error) {
      return errorResponse(502, "中継エラー", buffered.error, isDocument);
    }
    return new Response(buffered.stream, { status, statusText, headers: makeHeaders(false) });
  }

  return new Response(bodyStream(), { status, statusText, headers: makeHeaders(false) });
}

function concatChunks(chunks) {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

// charset を判定してテキスト化（Shift_JIS 等の非 UTF-8 ページ対策）
function decodeText(bytes, contentType) {
  let label = null;
  const m = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType || "");
  if (m) label = m[1];
  if (!label) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 2048));
    const mm = /<meta\b[^>]*charset\s*=\s*["']?([^"'\s;>]+)/i.exec(head);
    if (mm) label = mm[1];
  }
  try {
    return new TextDecoder(label || "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}

// ストリームから limit まで集める。超過時は残りを含むストリームを返す。
async function collectStream(stream, limit) {
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return { complete: true, chunks };
      chunks.push(value);
      total += value.byteLength;
      if (total > limit) {
        const rest = new ReadableStream({
          start(controller) {
            for (const c of chunks) controller.enqueue(c);
          },
          async pull(controller) {
            const r = await reader.read();
            if (r.done) controller.close();
            else controller.enqueue(r.value);
          },
          cancel() { reader.cancel().catch(() => {}); },
        });
        return { complete: false, chunks, stream: rest };
      }
    }
  } catch (e) {
    return { complete: false, chunks, error: String(e && e.message || e) };
  }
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
