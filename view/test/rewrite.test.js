// node --test view/test/  （依存なし）
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const R = require("../rewrite.js");

const VIEW = "https://p2p-proxy-view.pages.dev";
const BASE = "https://example.com/dir/page.html?q=1";

test("base64url 往復（日本語・記号・長い URL）", () => {
  for (const s of [
    "https://example.com/",
    "https://example.com/パス?クエリ=値&x=1#frag",
    "https://sub.example.co.jp/a/b/c?d=e+f%20g",
    "a",
    "",
  ]) {
    assert.equal(R.b64urlDecode(R.b64urlEncode(s)), s);
  }
  assert.match(R.b64urlEncode("https://example.com/?a=b"), /^[A-Za-z0-9_-]+$/);
});

test("proxyPath / decodeProxyPath", () => {
  const p = R.proxyPath("https://example.com/x?y=1");
  // origin のみ base64url、パス・クエリは平文
  assert.equal(p, "/p/" + R.b64urlEncode("https://example.com") + "/x?y=1");
  assert.equal(R.decodeProxyPath(p.split("?")[0]), "https://example.com/x");
  assert.equal(
    R.proxyPath("https://youtube.com/path/to/file"),
    "/p/" + R.b64urlEncode("https://youtube.com") + "/path/to/file"
  );
  // 旧形式 /p/<base64url(全体URL)> も読める
  assert.equal(
    R.decodeProxyPath("/p/" + R.b64urlEncode("https://example.com/old?a=1")),
    "https://example.com/old?a=1"
  );
  assert.equal(R.decodeProxyPath("/index.html"), null);
  assert.equal(R.decodeProxyPath("/p/"), null);
  assert.equal(R.decodeProxyPath("/p/not!base64"), null);
  assert.equal(R.decodeProxyPath("/p/" + R.b64urlEncode("javascript:alert(1)")), null);
});

test("resolveAndProxy: 相対・絶対・プロトコル相対・フラグメント", () => {
  assert.equal(
    R.decodeProxyPath(R.resolveAndProxy("other.html", BASE, VIEW)),
    "https://example.com/dir/other.html"
  );
  assert.equal(
    R.decodeProxyPath(R.resolveAndProxy("/abs/path", BASE, VIEW)),
    "https://example.com/abs/path"
  );
  assert.equal(
    R.decodeProxyPath(R.resolveAndProxy("//cdn.example.net/lib.js", BASE, VIEW)),
    "https://cdn.example.net/lib.js"
  );
  assert.equal(
    R.decodeProxyPath(R.resolveAndProxy("http://insecure.example/", BASE, VIEW)),
    "http://insecure.example/"
  );
  const withHash = R.resolveAndProxy("page2.html#sec", BASE, VIEW);
  assert.ok(withHash.endsWith("#sec"));
  assert.equal(R.decodeProxyPath(withHash.split("#")[0]), "https://example.com/dir/page2.html");
});

test("resolveAndProxy: スキップ対象", () => {
  for (const s of ["", "#frag", "data:image/png;base64,AAAA", "blob:https://x/1",
    "javascript:void(0)", "mailto:a@example.com", "tel:123"]) {
    assert.equal(R.resolveAndProxy(s, BASE, VIEW), null, s);
  }
});

test("resolveAndProxy: 既にプロキシ形式はそのまま", () => {
  const p = R.proxyPath("https://example.com/a");
  assert.equal(R.resolveAndProxy(p, BASE, VIEW), p);
  assert.equal(R.resolveAndProxy(VIEW + p, BASE, VIEW), p);
});

test("rewriteSrcset", () => {
  const out = R.rewriteSrcset("small.png 480w, /large.png 1024w, https://cdn.example.net/x.png 2x", BASE, VIEW);
  const parts = out.split(", ");
  assert.equal(parts.length, 3);
  assert.equal(R.decodeProxyPath(parts[0].split(" ")[0]), "https://example.com/dir/small.png");
  assert.ok(parts[0].endsWith("480w"));
  assert.equal(R.decodeProxyPath(parts[1].split(" ")[0]), "https://example.com/large.png");
  assert.equal(R.decodeProxyPath(parts[2].split(" ")[0]), "https://cdn.example.net/x.png");
  // data: URI は壊さない
  const data = "data:image/png;base64,iVBORw0KGgo= 1x, real.png 2x";
  const out2 = R.rewriteSrcset(data, BASE, VIEW);
  assert.ok(out2.startsWith("data:image/png;base64,iVBORw0KGgo= 1x, "));
  assert.equal(R.decodeProxyPath(out2.split(", ")[1].split(" ")[0]), "https://example.com/dir/real.png");
});

test("rewriteCss: url() と @import", () => {
  const css = [
    'a{background:url(bg.png)}',
    "b{background:url('/abs.png')}",
    'c{background:url("https://cdn.example.net/x.png")}',
    "d{background:url(data:image/gif;base64,R0lGOD)}",
    "e{fill:url(#gradient)}",
    '@import "theme.css";',
    "@import url('print.css') print;",
  ].join("\n");
  const out = R.rewriteCss(css, "https://example.com/css/main.css", VIEW);
  assert.ok(out.includes("url('" + R.proxyPath("https://example.com/css/bg.png") + "')"));
  assert.ok(out.includes("url('" + R.proxyPath("https://example.com/abs.png") + "')"));
  assert.ok(out.includes("url('" + R.proxyPath("https://cdn.example.net/x.png") + "')"));
  assert.ok(out.includes("url(data:image/gif;base64,R0lGOD)"));
  assert.ok(out.includes("url(#gradient)"));
  assert.ok(out.includes('@import "' + R.proxyPath("https://example.com/css/theme.css") + '"'));
  assert.ok(out.includes("url('" + R.proxyPath("https://example.com/css/print.css") + "')"));
});

test("rewriteHtml: 属性・base・integrity・CSPメタ・hook注入", () => {
  const html = `<!DOCTYPE html><html><head>
<base href="https://other.example/">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'">
<link rel="stylesheet" href="style.css" integrity="sha384-abc">
<style>p{background:url(bg.png)}</style>
</head><body>
<a href="/next?a=1&amp;b=2">next</a>
<img src="img.png" srcset="img.png 1x, img2x.png 2x">
<form action="/submit" method="post"><input type="image" src="btn.png"></form>
<video poster="poster.jpg" src="movie.mp4"></video>
<a href="javascript:void(0)">js</a>
<a href="#local">hash</a>
<div style="background-image:url('inline.png')"></div>
</body></html>`;
  const out = R.rewriteHtml(html, { targetUrl: BASE, viewOrigin: VIEW, hookSource: "/*HOOK*/" });

  assert.ok(!out.includes("<base"));
  assert.ok(!/content-security-policy/i.test(out));
  assert.ok(!out.includes("integrity"));
  assert.ok(out.includes('href="' + R.proxyPath("https://example.com/dir/style.css") + '"'));
  assert.ok(out.includes('href="' + R.proxyPath("https://example.com/next?a=1&b=2").replace(/&/g, "&amp;") + '"'));
  assert.ok(out.includes('src="' + R.proxyPath("https://example.com/dir/img.png") + '"'));
  assert.ok(out.includes(R.proxyPath("https://example.com/dir/img2x.png") + " 2x"));
  assert.ok(out.includes('action="' + R.proxyPath("https://example.com/submit") + '"'));
  assert.ok(out.includes('poster="' + R.proxyPath("https://example.com/dir/poster.jpg") + '"'));
  assert.ok(out.includes('href="javascript:void(0)"'));
  assert.ok(out.includes('href="#local"'));
  assert.ok(out.includes("url('" + R.proxyPath("https://example.com/dir/bg.png") + "')"));
  assert.ok(out.includes("url('" + R.proxyPath("https://example.com/dir/inline.png") + "')"));
  // hook は head 直後、__PROXY_TARGET__ 付き
  const headIdx = out.indexOf("<head>");
  const hookIdx = out.indexOf("/*HOOK*/");
  assert.ok(hookIdx > headIdx);
  assert.ok(out.includes("window.__PROXY_TARGET__="));
  assert.ok(out.includes(JSON.stringify(BASE).slice(1, -1)));
});

test("rewriteHtml: head が無い場合も hook 注入", () => {
  const out = R.rewriteHtml("<p>hi</p>", { targetUrl: BASE, viewOrigin: VIEW, hookSource: "/*HOOK*/" });
  assert.ok(out.startsWith("<script>window.__PROXY_TARGET__="));
  assert.ok(out.includes("<p>hi</p>"));
});

test("rewriteLocation", () => {
  assert.equal(
    R.decodeProxyPath(R.rewriteLocation("/login?next=/", BASE, VIEW)),
    "https://example.com/login?next=/"
  );
  assert.equal(
    R.decodeProxyPath(R.rewriteLocation("https://other.example/x", BASE, VIEW)),
    "https://other.example/x"
  );
  assert.equal(R.rewriteLocation("javascript:alert(1)", BASE, VIEW), null);
});

test("filterResponseHeaders", () => {
  const headers = [
    ["Content-Type", "text/html; charset=utf-8"],
    ["Content-Security-Policy", "default-src 'self'"],
    ["X-Frame-Options", "DENY"],
    ["Cross-Origin-Opener-Policy", "same-origin"],
    ["Cross-Origin-Embedder-Policy", "require-corp"],
    ["Set-Cookie", "sid=secret; Path=/"],
    ["Location", "/moved"],
    ["Content-Length", "1234"],
    ["Content-Encoding", "gzip"],
    ["Cache-Control", "no-store"],
  ];
  const kept = R.filterResponseHeaders(headers, { targetUrl: BASE, viewOrigin: VIEW, rewritten: true });
  const names = kept.map(([k]) => k.toLowerCase());
  assert.deepEqual(names, ["content-type", "location", "cache-control"]);
  assert.equal(R.decodeProxyPath(kept[1][1]), "https://example.com/moved");

  const passthrough = R.filterResponseHeaders(headers, { targetUrl: BASE, viewOrigin: VIEW, rewritten: false });
  const names2 = passthrough.map(([k]) => k.toLowerCase());
  assert.ok(names2.includes("content-length"));
  assert.ok(names2.includes("content-encoding"));
  assert.ok(!names2.includes("set-cookie"));
});

test("content-type 判定", () => {
  assert.ok(R.isHtmlContentType("text/html; charset=utf-8"));
  assert.ok(R.isHtmlContentType("application/xhtml+xml"));
  assert.ok(!R.isHtmlContentType("application/json"));
  assert.ok(R.isCssContentType("text/css"));
  assert.ok(!R.isCssContentType(null));
});
