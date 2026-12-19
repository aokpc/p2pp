// 対象ページへ注入するフック（DESIGN §6.3）。
// SW が HTML 先頭に <script> として埋め込む。window.__PROXY_TARGET__ = {url, viewOrigin} が先に設定される。
(function () {
  "use strict";
  if (window.__PROXY_HOOK_INSTALLED__) return;
  window.__PROXY_HOOK_INSTALLED__ = true;

  var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
  function b64urlEncode(str) {
    var bytes = new TextEncoder().encode(str);
    var out = "";
    for (var i = 0; i < bytes.length; i += 3) {
      var b0 = bytes[i], b1 = bytes[i + 1] || 0, b2 = bytes[i + 2] || 0;
      out += B64[b0 >> 2] + B64[((b0 & 3) << 4) | (b1 >> 4)];
      if (i + 1 < bytes.length) out += B64[((b1 & 15) << 2) | (b2 >> 6)];
      if (i + 2 < bytes.length) out += B64[b2 & 63];
    }
    return out;
  }
  function b64urlDecode(s) {
    var bytes = [], buf = 0, bits = 0;
    for (var i = 0; i < s.length; i++) {
      buf = (buf << 6) | B64.indexOf(s[i]);
      bits += 6;
      if (bits >= 8) { bits -= 8; bytes.push((buf >> bits) & 255); }
    }
    return new TextDecoder().decode(new Uint8Array(bytes));
  }

  var target = window.__PROXY_TARGET__ || {};
  var viewOrigin = target.viewOrigin || location.origin;

  // /p/<b64url(origin)>/<平文パス> -> 対象 URL（旧形式も可）。不可なら null。
  function decodeProxyPathname(pathname) {
    if (!pathname || pathname.indexOf("/p/") !== 0) return null;
    var rest = pathname.slice(3);
    var slash = rest.indexOf("/");
    var enc = slash === -1 ? rest : rest.slice(0, slash);
    var path = slash === -1 ? "" : rest.slice(slash);
    if (!enc) return null;
    try {
      var decoded = b64urlDecode(enc);
      var u = new URL(decoded);
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      if (decoded === u.origin) return u.origin + (path || "/");
      if (!path) return decoded;
      return null;
    } catch (e) { return null; }
  }
  function targetFromLocation() {
    var t = decodeProxyPathname(location.pathname);
    return t ? t + location.search : null;
  }

  var currentTarget = target.url || targetFromLocation() || location.href;

  var SKIP = /^(?:data|blob|javascript|mailto|tel|sms|about|chrome|view-source|file):/i;

  // 任意の URL 文字列を /p/<b64url(origin)>/<平文パス> 形式（絶対 URL）へ。
  // 不要・不可なら null。
  var proxyCache = new Map(); // 絶対 URL -> プロキシ URL（YouTube 等の大量属性設定対策）
  function toProxy(raw) {
    if (raw == null) return null;
    var s = String(raw).trim();
    if (!s || s[0] === "#") return null;
    if (SKIP.test(s)) return null;
    if (s.indexOf(viewOrigin + "/p/") === 0) return s; // 既にプロキシ形式
    if (s.indexOf("/p/") === 0) return viewOrigin + s;
    var cached = proxyCache.get(s);
    if (cached !== undefined) return cached;
    var result = toProxyUncached(s);
    if (/^https?:\/\//i.test(s)) {
      if (proxyCache.size > 4000) proxyCache.clear();
      proxyCache.set(s, result);
    }
    return result;
  }
  function toProxyUncached(s) {
    var resolved;
    try { resolved = new URL(s, currentTarget); } catch (e) { return null; }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    if (resolved.origin === viewOrigin) {
      if (decodeProxyPathname(resolved.pathname)) return resolved.href; // 既にプロキシ形式
      // 表示オリジン直下（/script.js 等）は現在ページのホスト基準として扱う
      try { resolved = new URL(resolved.pathname + resolved.search, currentTarget); }
      catch (e) { return null; }
    }
    return viewOrigin + "/p/" + b64urlEncode(resolved.origin) +
      resolved.pathname + resolved.search + resolved.hash;
  }
  // 対象 URL としての解決結果（http/https のみ）。不可なら null。
  function resolveTarget(raw) {
    if (raw == null) return null;
    var s = String(raw).trim();
    if (!s || SKIP.test(s)) return null;
    try {
      if (s.indexOf("/p/") === 0) {
        var t = decodeProxyPathname(s.split(/[?#]/)[0]);
        if (!t) return null;
        var q = s.match(/\?[^#]*/);
        return t + (q ? q[0] : "");
      }
      var u = new URL(s, currentTarget);
      if (u.origin === viewOrigin) {
        var t2 = decodeProxyPathname(u.pathname);
        if (t2) return t2 + u.search;
        // 表示オリジン直下は現在ページのホスト基準
        return new URL(u.pathname + u.search, currentTarget).href;
      }
      if (u.protocol !== "http:" && u.protocol !== "https:") return null;
      return u.href;
    } catch (e) { return null; }
  }

  var lastNavKey = "";
  function notifyNav() {
    var key = currentTarget + "\n" + (document.title || "");
    if (key === lastNavKey) return;
    lastNavKey = key;
    try {
      var c = navigator.serviceWorker && navigator.serviceWorker.controller;
      if (c) c.postMessage({ kind: "nav", url: currentTarget, title: document.title || "" });
    } catch (e) { /* ignore */ }
  }

  // ---- fetch ----
  var origFetch = window.fetch;
  window.fetch = function (input, init) {
    try {
      if (typeof input === "string" || input instanceof URL) {
        var p = toProxy(String(input));
        if (p) input = p;
      } else if (input && typeof input.url === "string") {
        var p2 = toProxy(input.url);
        if (p2 && p2 !== input.url) input = new Request(p2, input);
      }
    } catch (e) { /* 元のまま */ }
    return origFetch.call(this, input, init);
  };

  // ---- XMLHttpRequest ----
  var origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url) {
    var p = toProxy(url);
    if (p) arguments[1] = p;
    return origOpen.apply(this, arguments);
  };

  // ---- sendBeacon ----
  if (navigator.sendBeacon) {
    var origBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      var p = toProxy(url);
      return origBeacon(p || url, data);
    };
  }

  // ---- WebSocket シム（SW 経由で親へ ws-open） ----
  var wsSeq = 0;
  function ProxyWebSocket(url, protocols) {
    var self = this;
    EventTarget.call(this);
    this.readyState = ProxyWebSocket.CONNECTING;
    this.bufferedAmount = 0;
    this.extensions = "";
    this.protocol = "";
    this.binaryType = "blob";
    this.url = "";
    this._handlers = {};

    var resolved;
    try {
      resolved = new URL(String(url), currentTarget.replace(/^http/, "ws"));
    } catch (e) {
      throw new SyntaxError("Invalid WebSocket URL: " + url);
    }
    if (resolved.protocol === "http:") resolved.protocol = "ws:";
    if (resolved.protocol === "https:") resolved.protocol = "wss:";
    this.url = resolved.href;
    var protoList = protocols == null ? [] : Array.isArray(protocols) ? protocols.slice() : [protocols];

    var controller = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (!controller) {
      setTimeout(function () { self._fail("no-controller", "Service Worker controller がありません"); }, 0);
      return;
    }
    var channel = new MessageChannel();
    this._port = channel.port1;
    channel.port1.onmessage = function (ev) {
      var d = ev.data || {};
      if (d.t === "ws-open-ok") {
        self.readyState = ProxyWebSocket.OPEN;
        self.protocol = d.protocol || "";
        self._dispatch(new Event("open"));
      } else if (d.t === "ws-msg") {
        var data = d.data;
        if (d.binary) {
          data = self.binaryType === "arraybuffer"
            ? data
            : new Blob([data]);
        }
        self._dispatch(new MessageEvent("message", { data: data, origin: new URL(self.url).origin }));
      } else if (d.t === "ws-close") {
        self._close(d.code || 1000, d.reason || "", true);
      } else if (d.t === "error") {
        self._fail(d.code || "ws-error", d.message || "");
      }
    };
    controller.postMessage(
      { kind: "ws-open", id: ++wsSeq, url: this.url, protocols: protoList },
      [channel.port2]
    );
  }
  ProxyWebSocket.prototype = Object.create(EventTarget.prototype);
  ProxyWebSocket.prototype.constructor = ProxyWebSocket;
  ProxyWebSocket.CONNECTING = 0;
  ProxyWebSocket.OPEN = 1;
  ProxyWebSocket.CLOSING = 2;
  ProxyWebSocket.CLOSED = 3;
  ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].forEach(function (k) {
    Object.defineProperty(ProxyWebSocket.prototype, k, { value: ProxyWebSocket[k] });
  });
  ["open", "message", "close", "error"].forEach(function (type) {
    Object.defineProperty(ProxyWebSocket.prototype, "on" + type, {
      get: function () { return this._handlers[type] || null; },
      set: function (fn) { this._handlers[type] = fn; },
    });
  });
  ProxyWebSocket.prototype._dispatch = function (ev) {
    var h = this._handlers[ev.type];
    if (h) { try { h.call(this, ev); } catch (e) { /* ignore */ } }
    this.dispatchEvent(ev);
  };
  ProxyWebSocket.prototype._close = function (code, reason, wasClean) {
    if (this.readyState === ProxyWebSocket.CLOSED) return;
    this.readyState = ProxyWebSocket.CLOSED;
    if (this._closeTimer) clearTimeout(this._closeTimer);
    this._dispatch(new CloseEvent("close", { code: code, reason: reason, wasClean: wasClean }));
  };
  ProxyWebSocket.prototype._fail = function (code, message) {
    if (this.readyState === ProxyWebSocket.CLOSED) return;
    this._dispatch(new Event("error"));
    this._close(1006, message || code || "", false);
  };
  ProxyWebSocket.prototype.send = function (data) {
    if (this.readyState === ProxyWebSocket.CONNECTING) {
      throw new DOMException("WebSocket is still in CONNECTING state.", "InvalidStateError");
    }
    if (this.readyState !== ProxyWebSocket.OPEN || !this._port) return;
    var self = this;
    if (typeof data === "string") {
      this.bufferedAmount += data.length;
      this._port.postMessage({ t: "ws-msg", binary: false, data: data });
      this.bufferedAmount -= data.length;
    } else if (data instanceof Blob) {
      this.bufferedAmount += data.size;
      data.arrayBuffer().then(function (buf) {
        if (self._port) self._port.postMessage({ t: "ws-msg", binary: true, data: buf }, [buf]);
        self.bufferedAmount -= data.size;
      });
    } else {
      var buf = ArrayBuffer.isView(data)
        ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)
        : data;
      this.bufferedAmount += buf.byteLength;
      this._port.postMessage({ t: "ws-msg", binary: true, data: buf }, [buf]);
      this.bufferedAmount -= buf.byteLength;
    }
  };
  ProxyWebSocket.prototype.close = function (code, reason) {
    if (this.readyState === ProxyWebSocket.CLOSED || this.readyState === ProxyWebSocket.CLOSING) return;
    if (this.readyState === ProxyWebSocket.CONNECTING) {
      this._close(1006, "", false);
      if (this._port) this._port.postMessage({ t: "ws-close", code: code || 1000, reason: reason || "" });
      return;
    }
    this.readyState = ProxyWebSocket.CLOSING;
    if (this._port) this._port.postMessage({ t: "ws-close", code: code || 1000, reason: reason || "" });
    var self = this;
    this._closeTimer = setTimeout(function () { self._close(code || 1000, reason || "", false); }, 3000);
  };
  window.WebSocket = ProxyWebSocket;

  // ---- EventSource 代替（fetch ストリーム、簡易） ----
  function ProxyEventSource(url, opts) {
    var self = this;
    EventTarget.call(this);
    this.readyState = ProxyEventSource.CONNECTING;
    this.url = resolveTarget(url) || String(url);
    this.withCredentials = !!(opts && opts.withCredentials);
    this._handlers = {};
    this._ctrl = new AbortController();
    var proxied = toProxy(url) || String(url);
    origFetch(proxied, {
      headers: { Accept: "text/event-stream" },
      signal: this._ctrl.signal,
      credentials: this.withCredentials ? "include" : "same-origin",
    }).then(function (res) {
      if (!res.ok || !res.body) throw new Error("EventSource HTTP " + res.status);
      self.readyState = ProxyEventSource.OPEN;
      self._dispatch(new Event("open"));
      var reader = res.body.getReader();
      var decoder = new TextDecoder();
      var buf = "";
      (function pump() {
        reader.read().then(function (r) {
          if (r.done) { self._fail(); return; }
          buf += decoder.decode(r.value, { stream: true });
          var idx;
          while ((idx = buf.search(/\r?\n\r?\n/)) !== -1) {
            var block = buf.slice(0, idx);
            buf = buf.slice(idx + buf.slice(idx).match(/^\r?\n\r?\n/)[0].length);
            self._emitBlock(block);
          }
          pump();
        }, function () { self._fail(); });
      })();
    }).catch(function () { self._fail(); });
  }
  ProxyEventSource.prototype = Object.create(EventTarget.prototype);
  ProxyEventSource.prototype.constructor = ProxyEventSource;
  ProxyEventSource.CONNECTING = 0;
  ProxyEventSource.OPEN = 1;
  ProxyEventSource.CLOSED = 2;
  ["open", "message", "error"].forEach(function (type) {
    Object.defineProperty(ProxyEventSource.prototype, "on" + type, {
      get: function () { return this._handlers[type] || null; },
      set: function (fn) { this._handlers[type] = fn; },
    });
  });
  ProxyEventSource.prototype._dispatch = function (ev) {
    var h = this._handlers[ev.type];
    if (h) { try { h.call(this, ev); } catch (e) { /* ignore */ } }
    this.dispatchEvent(ev);
  };
  ProxyEventSource.prototype._emitBlock = function (block) {
    var type = "message", dataLines = [], id = "";
    block.split(/\r?\n/).forEach(function (line) {
      if (!line || line[0] === ":") return;
      var i = line.indexOf(":");
      var field = i === -1 ? line : line.slice(0, i);
      var val = i === -1 ? "" : line.slice(i + 1).replace(/^ /, "");
      if (field === "data") dataLines.push(val);
      else if (field === "event") type = val;
      else if (field === "id") id = val;
    });
    if (!dataLines.length) return;
    this._dispatch(new MessageEvent(type, { data: dataLines.join("\n"), lastEventId: id }));
  };
  ProxyEventSource.prototype._fail = function () {
    if (this.readyState === ProxyEventSource.CLOSED) return;
    this.readyState = ProxyEventSource.CLOSED; // 自動再接続はしない（簡易実装）
    this._dispatch(new Event("error"));
  };
  ProxyEventSource.prototype.close = function () {
    this.readyState = ProxyEventSource.CLOSED;
    this._ctrl.abort();
  };
  window.EventSource = ProxyEventSource;

  // ---- Worker / SharedWorker ----
  ["Worker", "SharedWorker"].forEach(function (name) {
    var Orig = window[name];
    if (!Orig) return;
    function Wrapped(scriptURL, options) {
      var p = toProxy(scriptURL);
      return new Orig(p || scriptURL, options);
    }
    Wrapped.prototype = Orig.prototype;
    window[name] = Wrapped;
  });

  // ---- RTCPeerConnection 無効化（直接接続による IP 漏れ防止） ----
  function DisabledRTC() {
    throw new DOMException("RTCPeerConnection is disabled in this proxy.", "NotSupportedError");
  }
  window.RTCPeerConnection = DisabledRTC;
  if ("webkitRTCPeerConnection" in window) window.webkitRTCPeerConnection = DisabledRTC;

  // ---- 要素プロパティ / setAttribute の URL 書き換え ----
  function wrapUrlProperty(proto, prop) {
    if (!proto) return;
    var desc = Object.getOwnPropertyDescriptor(proto, prop);
    if (!desc || !desc.set || !desc.configurable) return;
    Object.defineProperty(proto, prop, {
      configurable: true,
      enumerable: desc.enumerable,
      get: desc.get,
      set: function (v) {
        var p = toProxy(v) || v;
        var cur = null;
        try { cur = desc.get ? desc.get.call(this) : null; } catch (e) { /* noop */ }
        if (cur === p) return;
        desc.set.call(this, p);
      },
    });
  }
  wrapUrlProperty(window.HTMLImageElement && HTMLImageElement.prototype, "src");
  wrapUrlProperty(window.HTMLScriptElement && HTMLScriptElement.prototype, "src");
  wrapUrlProperty(window.HTMLIFrameElement && HTMLIFrameElement.prototype, "src");
  wrapUrlProperty(window.HTMLSourceElement && HTMLSourceElement.prototype, "src");
  wrapUrlProperty(window.HTMLVideoElement && HTMLVideoElement.prototype, "src");
  wrapUrlProperty(window.HTMLAudioElement && HTMLAudioElement.prototype, "src");
  wrapUrlProperty(window.HTMLLinkElement && HTMLLinkElement.prototype, "href");
  wrapUrlProperty(window.HTMLAnchorElement && HTMLAnchorElement.prototype, "href");
  wrapUrlProperty(window.HTMLFormElement && HTMLFormElement.prototype, "action");
  wrapUrlProperty(window.HTMLButtonElement && HTMLButtonElement.prototype, "formAction");
  wrapUrlProperty(window.HTMLInputElement && HTMLInputElement.prototype, "formAction");

  var URL_ATTRS = { href: 1, src: 1, action: 1, poster: 1, formaction: 1, data: 1, background: 1, cite: 1 };
  function rewriteSrcset(value) {
    return String(value).split(",").map(function (part) {
      var m = part.trim().match(/^(\S+)(\s+.*)?$/);
      if (!m) return part;
      var p = toProxy(m[1]);
      return p ? p + (m[2] || "") : part;
    }).join(", ");
  }
  var origSetAttribute = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    var lname = String(name).toLowerCase();
    if (URL_ATTRS[lname]) {
      var p = toProxy(value);
      if (p) value = p;
    } else if (lname === "srcset" || lname === "imagesrcset") {
      value = rewriteSrcset(value);
    }
    // 同値設定は MutationObserver / 再読込を誘発するだけなので省略
    if (this.getAttribute && this.getAttribute(name) === String(value)) return;
    return origSetAttribute.call(this, name, value);
  };

  // ---- リンククリック / フォーム送信 ----
  document.addEventListener("click", function (ev) {
    var a = ev.target && ev.target.closest ? ev.target.closest("a[href]") : null;
    if (!a) return;
    var href = a.getAttribute("href");
    if (!href || href[0] === "#" || SKIP.test(href)) return;
    var p = toProxy(href);
    if (!p) return;
    var already = false;
    try {
      var u = new URL(p);
      already = u.origin === viewOrigin && u.pathname.indexOf("/p/") === 0 &&
        a.href === p;
    } catch (e) { /* ignore */ }
    var tgt = (a.getAttribute("target") || "").toLowerCase();
    if (already && tgt !== "_blank" && tgt !== "_top" && tgt !== "_parent") return;
    ev.preventDefault();
    location.assign(p); // _blank/_top/_parent も iframe 内遷移に変換
  }, true);

  document.addEventListener("submit", function (ev) {
    var form = ev.target;
    if (!form || form.tagName !== "FORM") return;
    // submitter の formaction / formmethod が form 側より優先される
    var submitter = ev.submitter || null;
    var fa = submitter && submitter.getAttribute
      ? submitter.getAttribute("formaction") : null;
    var action = fa || form.getAttribute("action") || currentTarget;
    var p = toProxy(action);
    if (p) form.setAttribute("action", p);
    if (fa && p) submitter.setAttribute("formaction", p);
    if (submitter && submitter.removeAttribute) {
      submitter.removeAttribute("formtarget");
    }
    form.removeAttribute("target");
    // クロスオリジン GET フォーム（検索等）はサイト側 JS が
    // location.href で絶対 URL へ飛ばすことがあり、その遷移は SW を通らない。
    // 先に横取りしてプロキシ経由の遷移に置き換える。
    try {
      var method = ((submitter && submitter.getAttribute
        ? submitter.getAttribute("formmethod") : null) ||
        form.getAttribute("method") || "get").toLowerCase();
      var actionUrl = new URL(resolveTarget(action) || action, currentTarget);
      var curOrigin = new URL(currentTarget).origin;
      if (method === "get" && p && actionUrl.origin !== curOrigin &&
          actionUrl.origin !== viewOrigin) {
        ev.preventDefault();
        ev.stopPropagation();
        var params = new URLSearchParams();
        var fd;
        try { fd = new FormData(form, submitter || undefined); }
        catch (e2) { fd = new FormData(form); }
        fd.forEach(function (v, k) {
          if (typeof v === "string") params.append(k, v);
        });
        actionUrl.search = params.toString();
        var dest = toProxy(actionUrl.href);
        if (dest) location.assign(dest);
      }
    } catch (e) { /* ignore */ }
  }, true);

  var origWindowOpen = window.open;
  window.open = function (url) {
    if (!url) return null;
    var p = toProxy(url);
    if (p) { location.assign(p); return window; }
    return origWindowOpen.apply(window, arguments);
  };

  // ---- サイト側 SW 登録の無効化 ----
  // 表示オリジンにサイトの SW が登録されるとプロキシ SW と競合し、
  // オフライン表示や通信断の原因になるため登録を拒否する
  try {
    if (navigator.serviceWorker) {
      navigator.serviceWorker.register = function () {
        return Promise.reject(new Error("service worker disabled by proxy"));
      };
      navigator.serviceWorker.getRegistration = function () {
        return Promise.resolve(undefined);
      };
      navigator.serviceWorker.getRegistrations = function () {
        return Promise.resolve([]);
      };
    }
  } catch (e) { /* ignore */ }
  try {
    Object.defineProperty(navigator, "onLine", { get: function () { return true; } });
  } catch (e) { /* ignore */ }

  // ---- history ----
  ["pushState", "replaceState"].forEach(function (name) {
    var orig = history[name];
    history[name] = function (state, title, url) {
      if (url != null) {
        var t = resolveTarget(url);
        var p = toProxy(url);
        if (t) currentTarget = t;
        if (p) {
          var r = orig.call(history, state, title, p);
          notifyNav();
          return r;
        }
      }
      return orig.apply(history, arguments);
    };
  });
  window.addEventListener("popstate", function () {
    var t = targetFromLocation();
    if (t) currentTarget = t;
    notifyNav();
  });

  // ---- SW からの history 操作 ----
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener("message", function (ev) {
      var d = ev.data || {};
      if (d.kind === "history") {
        if (d.dir < 0) history.back();
        else if (d.dir > 0) history.forward();
      }
    });
  }

  // ---- タイトル / URL 通知 ----
  function watchTitle() {
    notifyNav();
    var titleEl = document.querySelector("title");
    if (titleEl && window.MutationObserver) {
      new MutationObserver(notifyNav).observe(titleEl, { childList: true, characterData: true, subtree: true });
    }
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", watchTitle);
  } else {
    watchTitle();
  }
  window.addEventListener("load", notifyNav);
})();
