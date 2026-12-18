// URL / HTML / CSS 書き換えロジック（DESIGN §8）。
// Service Worker から importScripts("/rewrite.js") で読み込み、
// Node の単体テストからは require("../rewrite.js") で読み込む。
(function (global) {
  "use strict";

  // ---- base64url（UTF-8 文字列 <-> base64url、パディングなし） ----

  var B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

  function utf8Encode(str) {
    var bytes = [];
    for (var i = 0; i < str.length; i++) {
      var c = str.codePointAt(i);
      if (c > 0xffff) i++; // サロゲートペア
      if (c < 0x80) bytes.push(c);
      else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else if (c < 0x10000)
        bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      else
        bytes.push(
          0xf0 | (c >> 18),
          0x80 | ((c >> 12) & 0x3f),
          0x80 | ((c >> 6) & 0x3f),
          0x80 | (c & 0x3f)
        );
    }
    return bytes;
  }

  function utf8Decode(bytes) {
    var out = "";
    var i = 0;
    while (i < bytes.length) {
      var b = bytes[i++];
      var c;
      if (b < 0x80) c = b;
      else if ((b & 0xe0) === 0xc0) c = ((b & 0x1f) << 6) | (bytes[i++] & 0x3f);
      else if ((b & 0xf0) === 0xe0)
        c = ((b & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f);
      else
        c =
          ((b & 0x07) << 18) |
          ((bytes[i++] & 0x3f) << 12) |
          ((bytes[i++] & 0x3f) << 6) |
          (bytes[i++] & 0x3f);
      out += String.fromCodePoint(c);
    }
    return out;
  }

  function b64urlEncode(str) {
    var bytes = utf8Encode(str);
    var out = "";
    for (var i = 0; i < bytes.length; i += 3) {
      var b0 = bytes[i];
      var b1 = i + 1 < bytes.length ? bytes[i + 1] : 0;
      var b2 = i + 2 < bytes.length ? bytes[i + 2] : 0;
      out += B64[b0 >> 2];
      out += B64[((b0 & 0x03) << 4) | (b1 >> 4)];
      if (i + 1 < bytes.length) out += B64[((b1 & 0x0f) << 2) | (b2 >> 6)];
      if (i + 2 < bytes.length) out += B64[b2 & 0x3f];
    }
    return out;
  }

  function b64urlDecode(s) {
    if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("invalid base64url");
    var bytes = [];
    var buf = 0;
    var bits = 0;
    for (var i = 0; i < s.length; i++) {
      buf = (buf << 6) | B64.indexOf(s[i]);
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        bytes.push((buf >> bits) & 0xff);
      }
    }
    return utf8Decode(bytes);
  }

  // ---- /p/<base64url(origin)>/<平文パス> 形式 ----
  // 例: https://youtube.com/path/to/file?x=1
  //   -> /p/<base64url("https://youtube.com")>/path/to/file?x=1
  // パス・クエリを平文にすることで ./ ../ 等の相対解決がそのまま働く。
  // 表示オリジン直下の /script.js は SW が現在ページのホスト基準で解決する。

  function proxyPath(targetUrl) {
    var u = new URL(targetUrl);
    return "/p/" + b64urlEncode(u.origin) + u.pathname + u.search;
  }

  // pathname が /p/<base64url(origin)>/<パス> なら対象 URL（クエリ無し）を、
  // そうでなければ null。旧形式 /p/<base64url(全体URL)> も読める。
  function decodeProxyPath(pathname) {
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
      if (!path) return decoded; // 旧形式
      return null;
    } catch (e) {
      return null;
    }
  }

  var SKIP_SCHEME = /^(?:data|blob|javascript|mailto|tel|sms|about|chrome|view-source|file|ftp):/i;

  // raw を base（対象 URL）基準で解決し /p/... へ書き換える。
  // 書き換え不要・不可なら null（呼び出し側は元の値をそのまま使う）。
  function resolveAndProxy(raw, base, viewOrigin) {
    if (raw == null) return null;
    var s = String(raw).trim();
    if (!s || s[0] === "#") return null;
    if (SKIP_SCHEME.test(s)) return null;
    // パス絶対の /p/... は既にプロキシ形式とみなす（対象サイト側の同名パスとの曖昧さは許容）
    if (s.indexOf("/p/") === 0 && decodeProxyPath(s.split(/[?#]/)[0])) return s;
    var resolved;
    try {
      resolved = new URL(s, base);
    } catch (e) {
      return null;
    }
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") return null;
    // 既にプロキシ形式ならそのまま（相対 /p/... と絶対 viewOrigin/p/... の両方）
    if (viewOrigin && resolved.origin === viewOrigin && decodeProxyPath(resolved.pathname)) {
      return resolved.pathname + resolved.search + resolved.hash;
    }
    var hash = resolved.hash;
    resolved.hash = "";
    return proxyPath(resolved.href) + hash;
  }

  // srcset: "url 1x, url2 480w" 形式。data: URI 内のカンマを壊さない簡易パーサ。
  function rewriteSrcset(value, base, viewOrigin) {
    var out = [];
    var i = 0;
    var n = value.length;
    while (i < n) {
      // 区切り（空白とカンマ）を飛ばす
      while (i < n && /[\s,]/.test(value[i])) i++;
      if (i >= n) break;
      var start = i;
      while (i < n && !/\s/.test(value[i])) i++;
      var url = value.slice(start, i);
      var descriptor = "";
      if (url.endsWith(",")) {
        url = url.replace(/,+$/, "");
      } else {
        var dStart = i;
        while (i < n && value[i] !== ",") i++;
        descriptor = value.slice(dStart, i).trim();
        if (i < n) i++; // カンマ
      }
      var rewritten = resolveAndProxy(url, base, viewOrigin);
      out.push((rewritten || url) + (descriptor ? " " + descriptor : ""));
    }
    return out.join(", ");
  }

  // CSS: url(...) と @import "..." を書き換える。
  function rewriteCss(css, base, viewOrigin) {
    css = css.replace(
      /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"\s]+))\s*\)/gi,
      function (m, dq, sq, bare) {
        var raw = dq != null ? dq : sq != null ? sq : bare;
        var rewritten = resolveAndProxy(raw, base, viewOrigin);
        if (!rewritten) return m;
        return "url('" + rewritten + "')";
      }
    );
    css = css.replace(
      /(@import\s+)(?:"([^"]*)"|'([^']*)')/gi,
      function (m, pre, dq, sq) {
        var raw = dq != null ? dq : sq;
        var rewritten = resolveAndProxy(raw, base, viewOrigin);
        if (!rewritten) return m;
        return pre + '"' + rewritten + '"';
      }
    );
    return css;
  }

  var URL_ATTRS = {
    href: 1, src: 1, action: 1, poster: 1, data: 1, background: 1,
    cite: 1, formaction: 1, manifest: 1, longdesc: 1, usemap: 0,
  };

  function escapeAttr(s) {
    return s.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
  }

  // HTML 全量書き換え（DESIGN §8）。正規表現ベースで、属性値内の ">" 等には弱い。
  // opts: { targetUrl, viewOrigin, hookSource }
  function rewriteHtml(html, opts) {
    var base = opts.targetUrl;
    var viewOrigin = opts.viewOrigin || null;

    // <base> 除去（相対解決は対象 URL 基準で行うため）
    html = html.replace(/<base\b[^>]*>/gi, "");
    // CSP メタ除去
    html = html.replace(
      /<meta\b[^>]*http-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy)[^>]*>/gi,
      ""
    );
    // meta refresh の URL 書き換え
    html = html.replace(
      /(<meta\b[^>]*http-equiv\s*=\s*(?:"refresh"|'refresh'|refresh)[^>]*content\s*=\s*")([^"]*)(")/gi,
      function (m, pre, content, post) {
        var mm = content.match(/^(\s*[\d.]+\s*;\s*url\s*=\s*)(.+)$/i);
        if (!mm) return m;
        var rewritten = resolveAndProxy(mm[2].trim().replace(/^['"]|['"]$/g, ""), base, viewOrigin);
        return rewritten ? pre + mm[1] + rewritten + post : m;
      }
    );

    // <style>...</style> 内 CSS
    html = html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, function (m, open, css, close) {
      return open + rewriteCss(css, base, viewOrigin) + close;
    });

    // タグ内属性
    html = html.replace(/<([a-zA-Z][a-zA-Z0-9:-]*)((?:\s+[^\s"'<>\/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>=]+))?)*)\s*(\/?)>/g,
      function (m, tag, attrs, slash) {
        var newAttrs = attrs.replace(
          /(\s+)([^\s"'<>\/=]+)(\s*=\s*)("[^"]*"|'[^']*'|[^\s"'<>=]+)/g,
          function (am, ws, name, eq, rawVal) {
            var lname = name.toLowerCase();
            if (lname === "integrity") return "";
            var quote = rawVal[0] === '"' || rawVal[0] === "'" ? rawVal[0] : "";
            var val = quote ? rawVal.slice(1, -1) : rawVal;
            // HTML エンティティ &amp; を戻してから解決する
            var decoded = val.replace(/&amp;/g, "&");
            var rewritten = null;
            if (lname === "srcset" || lname === "imagesrcset") {
              rewritten = rewriteSrcset(decoded, base, viewOrigin);
            } else if (lname === "style") {
              rewritten = rewriteCss(decoded, base, viewOrigin);
            } else if (lname === "ping") {
              rewritten = decoded.split(/\s+/).map(function (u) {
                return resolveAndProxy(u, base, viewOrigin) || u;
              }).join(" ");
            } else if (URL_ATTRS[lname] || lname === "xlink:href") {
              rewritten = resolveAndProxy(decoded, base, viewOrigin);
            }
            if (rewritten == null || rewritten === val) return am;
            return ws + name + eq + '"' + escapeAttr(rewritten) + '"';
          }
        );
        // 属性なし integrity（値なし）はそのまま残るが実害なし
        return "<" + tag + newAttrs + (slash ? " /" : "") + ">";
      }
    );

    // hook 注入（<head> 直後、無ければ <html> 直後、無ければ先頭）
    if (opts.hookSource) {
      var targetJson = JSON.stringify({ url: base, viewOrigin: viewOrigin }).replace(/</g, "\\u003c");
      var hook =
        "<script>window.__PROXY_TARGET__=" + targetJson + ";\n" +
        opts.hookSource.replace(/<\/script/gi, "<\\/script") +
        "\n</script>";
      if (/<head\b[^>]*>/i.test(html)) {
        html = html.replace(/<head\b[^>]*>/i, function (m) { return m + hook; });
      } else if (/<html\b[^>]*>/i.test(html)) {
        html = html.replace(/<html\b[^>]*>/i, function (m) { return m + hook; });
      } else {
        html = hook + html;
      }
    }
    return html;
  }

  function rewriteLocation(location, base, viewOrigin) {
    return resolveAndProxy(location, base, viewOrigin);
  }

  var DROP_HEADERS = {
    "content-security-policy": 1,
    "content-security-policy-report-only": 1,
    "x-frame-options": 1,
    "cross-origin-opener-policy": 1,
    "cross-origin-embedder-policy": 1,
    "cross-origin-resource-policy": 1,
    "set-cookie": 1, // Cookie jar は agent 側。表示オリジンへ漏らさない
  };

  // headers: [[k, v]] -> [[k, v]]。opts: { targetUrl, viewOrigin, rewritten }
  function filterResponseHeaders(headers, opts) {
    var out = [];
    for (var i = 0; i < headers.length; i++) {
      var k = String(headers[i][0]);
      var v = String(headers[i][1]);
      var lk = k.toLowerCase();
      if (DROP_HEADERS[lk]) continue;
      if (opts.rewritten && (lk === "content-length" || lk === "content-encoding")) continue;
      if (lk === "location") {
        var rewritten = rewriteLocation(v, opts.targetUrl, opts.viewOrigin);
        if (rewritten) v = rewritten;
      }
      out.push([k, v]);
    }
    return out;
  }

  function isHtmlContentType(ct) {
    return !!ct && /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(ct);
  }
  function isCssContentType(ct) {
    return !!ct && /^\s*text\/css\b/i.test(ct);
  }

  var api = {
    b64urlEncode: b64urlEncode,
    b64urlDecode: b64urlDecode,
    proxyPath: proxyPath,
    decodeProxyPath: decodeProxyPath,
    resolveAndProxy: resolveAndProxy,
    rewriteSrcset: rewriteSrcset,
    rewriteCss: rewriteCss,
    rewriteHtml: rewriteHtml,
    rewriteLocation: rewriteLocation,
    filterResponseHeaders: filterResponseHeaders,
    isHtmlContentType: isHtmlContentType,
    isCssContentType: isCssContentType,
  };

  global.ProxyRewrite = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof self !== "undefined" ? self : globalThis);
