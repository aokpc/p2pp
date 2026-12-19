// 統合QA: Worker(miniflare) + control + view(SW) + デモ経路を実ブラウザで確認する。
// 実行: QA_PROXY= node qa/e2e-demo.mjs
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requireFromWorker = createRequire(root + "/worker/package.json");
const { Miniflare } = requireFromWorker("miniflare");
const { launchQaBrowser } = await import(
  process.env.HOME + "/workspace/browser-ide/scripts/qa-browser.mjs");

const PRODUCT_KEY = "test-product-key";
const results = [];
const check = (name, ok, extra = "") => {
  results.push([name, ok, extra]);
  console.log((ok ? "PASS" : "FAIL") + " " + name + (extra ? " " + extra : ""));
};

// 上流サイト
const upstream = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><title>UpstreamTop</title>
      <link rel="stylesheet" href="/style.css">
      <h1 id="h">hello-upstream</h1>
      <a id="link2" href="/page2">to page2</a>
      <div id="api">pending</div>
      <script src="/app.js"></script>`);
  } else if (u.pathname === "/style.css") {
    res.writeHead(200, { "content-type": "text/css" });
    res.end("h1{color:rgb(1,2,3)}");
  } else if (u.pathname === "/app.js") {
    res.writeHead(200, { "content-type": "text/javascript" });
    res.end(`fetch("/api").then(r=>r.text()).then(t=>{
      document.getElementById("api").textContent = "api:" + t; });`);
  } else if (u.pathname === "/api") {
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("pong");
  } else if (u.pathname === "/echo-headers") {
    res.writeHead(200, { "content-type": "application/json", "x-resp-test": "resp-ok" });
    res.end(JSON.stringify(req.headers));
  } else if (u.pathname === "/big") {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end(Buffer.alloc(900 * 1024, 0x62));
  } else if (u.pathname === "/sjis") {
    // Shift_JIS の「こんにちは」
    const body = Buffer.concat([
      Buffer.from('<meta charset="shift_jis"><h1 id="sjis">', "latin1"),
      Buffer.from([0x82,0xb1,0x82,0xf1,0x82,0xc9,0x82,0xbf,0x82,0xcd]),
      Buffer.from("</h1>", "latin1"),
    ]);
    res.writeHead(200, { "content-type": "text/html; charset=shift_jis" });
    res.end(body);
  } else if (u.pathname === "/xfo") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8",
      "x-frame-options": "DENY",
      "content-security-policy": "frame-ancestors 'none'" });
    res.end("<title>XFO</title><h1 id=\"xfo\">xfo-page</h1>");
  } else if (u.pathname === "/jsnav") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<title>JSNav</title>
      <form id="sf" action="https://search.example.invalid/search" method="get">
      <input name="q" value="test"><button type="submit" id="go">go</button></form>
      <script>document.getElementById("sf").addEventListener("submit",function(e){
        e.preventDefault();
        location.href="https://search.example.invalid/search?q=test";});</script>`);
  } else if (u.pathname === "/formaction") {
    // JS がプロパティで formAction を絶対 URL に設定するケース
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<title>FormAction</title>
      <form method="get"><input name="q" value="fa">
      <button type="submit" id="go">go</button></form>
      <script>document.getElementById("go").formAction =
        "https://search.example.invalid/fa";</script>`);
  } else if (u.pathname === "/formsubmit") {
    // innerHTML で作ったフォームを form.submit() で送るケース（submit イベント不発）
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<title>FormSubmit</title><div id="box"></div>
      <button id="go">go</button>
      <script>document.getElementById("go").addEventListener("click", function () {
        document.getElementById("box").innerHTML =
          '<form id="f" method="get" action="https://search.example.invalid/fs">' +
          '<input name="q" value="fs"></form>';
        document.getElementById("f").submit(); });</script>`);
  } else if (u.pathname === "/page2") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<title>Page2</title><h1>page2-content</h1>");
  } else { res.writeHead(404); res.end("nf"); }
});
await new Promise((r) => upstream.listen(8890, "127.0.0.1", r));

// 静的サーバ（control / view）
function staticServer(dir, port) {
  const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css" };
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    let p = u.pathname === "/" ? "/index.html" : u.pathname;
    if (p.startsWith("/p/")) p = "/fallback.html";
    const file = path.join(dir, p);
    if (!file.startsWith(dir) || !fs.existsSync(file)) {
      res.writeHead(404); res.end("nf"); return;
    }
    res.writeHead(200, { "content-type": types[path.extname(file)] || "text/plain",
      "cache-control": "no-cache" });
    res.end(fs.readFileSync(file));
  });
  return new Promise((r) => srv.listen(port, "127.0.0.1", () => r(srv)));
}
const controlSrv = await staticServer(root + "/control", 8789);
const viewSrv = await staticServer(root + "/view", 8788);

// Worker
const mf = new Miniflare({
  modules: true,
  scriptPath: root + "/worker/src/index.mjs",
  compatibilityDate: "2025-09-01",
  host: "127.0.0.1", port: 8787,
  durableObjects: { ROOM: "Room", DEMO_IP: "DemoIp", DEMO_GLOBAL: "DemoGlobal" },
  bindings: {
    PRODUCT_KEY,
    CONTROL_ORIGIN: "http://127.0.0.1:8789",
    ALLOW_IP_FALLBACK: "1",
    DEMO_ALLOW_HTTP: "1",
    DEMO_ALLOW_PRIVATE: "1",
    DEMO_RATE_BPS: "10485760",
  },
});
await mf.ready;

const { browser, page } = await launchQaBrowser();
page.on("console", (m) => { if (m.type() === "error") console.log("[console]", m.text()); });
page.on("pageerror", (e) => console.log("[pageerror]", e.message));

try {
  await page.goto("http://127.0.0.1:8789/?ws=ws://127.0.0.1:8787&view=http://127.0.0.1:8788");
  await page.click("#mode-demo");
  await page.fill("#product-key", PRODUCT_KEY);
  await page.click("#connect-btn");
  await page.waitForFunction(
    () => document.getElementById("status").textContent.includes("接続"),
    null, { timeout: 10000 }).catch(() => {});
  const status = await page.textContent("#status");
  check("demo connect", /接続中|接続済/.test(status), status);

  await page.fill("#url-bar", "http://127.0.0.1:8890/");
  await page.press("#url-bar", "Enter");

  const frame = page.frameLocator("#view");
  await frame.locator("#h").waitFor({ timeout: 15000 });
  check("iframe html relayed", (await frame.locator("#h").textContent()) === "hello-upstream");

  await page.waitForFunction(() => {
    const f = document.getElementById("view");
    return f.contentDocument && f.contentDocument.getElementById("api") &&
      f.contentDocument.getElementById("api").textContent === "api:pong";
  }, null, { timeout: 15000 }).catch(() => {});
  const apiText = await frame.locator("#api").textContent().catch(() => "");
  check("fetch via proxy", apiText === "api:pong", apiText);

  const color = await frame.locator("#h").evaluate(
    (el) => getComputedStyle(el).color).catch(() => "");
  check("css subresource relayed", color === "rgb(1, 2, 3)", color);

  const urlBar = await page.inputValue("#url-bar");
  check("url bar follows", urlBar.includes("8890"), urlBar);

  const hdr = await frame.locator("body").evaluate(async () => {
    const r = await fetch("/echo-headers", { method: "POST", headers: { "x-req-test": "req-ok" } });
    return { resp: r.headers.get("x-resp-test"), req: await r.json() };
  }).catch((e) => ({ error: String(e) }));
  check("request header relayed", hdr.req && hdr.req["x-req-test"] === "req-ok",
    JSON.stringify(hdr.req && hdr.req["x-req-test"]));
  check("response header relayed", hdr.resp === "resp-ok", String(hdr.resp));
  check("accept-encoding normalized", hdr.req && hdr.req["accept-encoding"] === "gzip, deflate", String(hdr.req && hdr.req["accept-encoding"]));
  check("sec-fetch-site dropped", hdr.req && !("sec-fetch-site" in hdr.req));
  check("user-agent present", !!(hdr.req["user-agent"] || "").length, hdr.req["user-agent"]);
  check("accept-language present", !!(hdr.req["accept-language"] || "").length, hdr.req["accept-language"]);
  check("origin is page origin", hdr.req && hdr.req.origin === "http://127.0.0.1:8890",
    String(hdr.req && hdr.req.origin));
  check("referer decoded", hdr.req && String(hdr.req.referer || "").startsWith("http://127.0.0.1:8890"),
    String(hdr.req && hdr.req.referer));

  const bigLen = await frame.locator("body").evaluate(async () => {
    const r = await fetch("/big");
    const buf = await r.arrayBuffer();
    return buf.byteLength;
  }).catch(() => -1);
  check("large body credit flow", bigLen === 900 * 1024, String(bigLen));

  const sjis = await frame.locator("body").evaluate(async () => {
    const r = await fetch("/sjis");
    return await r.text();
  }).catch(() => "");
  check("shift_jis decoded", sjis.includes("こんにちは"), sjis.slice(0, 60));

  // reCAPTCHA anchor（co付き）は中継せず Google 直読みへ 302 される
  const rcType = await frame.locator("body").evaluate(async () => {
    const b64 = (s) => btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const url = "/p/" + b64("https://www.google.com") +
      "/recaptcha/api2/anchor?co=" + encodeURIComponent(btoa("https://example.invalid:443"));
    const r = await fetch(url, { redirect: "manual" });
    return r.type;
  }).catch((e) => "ERR " + e.message);
  check("recaptcha anchor redirects direct", rcType === "opaqueredirect", rcType);


  // X-Frame-Options: DENY / CSP frame-ancestors 付きページも iframe 表示できる
  await page.fill("#url-bar", "http://127.0.0.1:8890/xfo");
  await page.press("#url-bar", "Enter");
  await frame.locator("#xfo").waitFor({ timeout: 15000 }).catch(() => {});
  const xfoText = await frame.locator("#xfo").textContent().catch(() => "");
  check("x-frame-options stripped", xfoText === "xfo-page", xfoText);
  await page.fill("#url-bar", "http://127.0.0.1:8890/");
  await page.press("#url-bar", "Enter");
  await frame.locator("#link2").waitFor({ timeout: 15000 }).catch(() => {});

  // location.href による絶対URL遷移も SW キャッチオールで中継されるか
  await page.fill("#url-bar", "http://127.0.0.1:8890/jsnav");
  await page.press("#url-bar", "Enter");
  await frame.locator("#go").waitFor({ timeout: 15000 }).catch(() => {});
  await frame.locator("#go").click().catch(() => {});
  await page.waitForTimeout(4000);
  const jsnavHook = (await page.inputValue("#url-bar")).includes("search.example.invalid");
  check("cross-origin GET form relayed", jsnavHook, String(jsnavHook));

  // formAction プロパティで設定された絶対 URL も SW を通るか
  await page.fill("#url-bar", "http://127.0.0.1:8890/formaction");
  await page.press("#url-bar", "Enter");
  await frame.locator("#go").waitFor({ timeout: 15000 }).catch(() => {});
  await frame.locator("#go").click().catch(() => {});
  await page.waitForTimeout(4000);
  const faHook = (await page.inputValue("#url-bar")).includes("search.example.invalid/fa");
  check("formAction property relayed", faHook, await page.inputValue("#url-bar"));

  // innerHTML フォームの form.submit() も SW を通るか
  await page.fill("#url-bar", "http://127.0.0.1:8890/formsubmit");
  await page.press("#url-bar", "Enter");
  await frame.locator("#go").waitFor({ timeout: 15000 }).catch(() => {});
  await frame.locator("#go").click().catch(() => {});
  await page.waitForTimeout(4000);
  const fsHook = (await page.inputValue("#url-bar")).includes("search.example.invalid/fs");
  check("form.submit() relayed", fsHook, await page.inputValue("#url-bar"));

  await page.fill("#url-bar", "http://127.0.0.1:8890/");
  await page.press("#url-bar", "Enter");
  await frame.locator("#link2").waitFor({ timeout: 15000 }).catch(() => {});

  await frame.locator("#link2").click();
  await frame.locator("h1").filter({ hasText: "page2-content" })
    .waitFor({ timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(3000);
  console.log("iframe src:", await page.getAttribute("#view", "src"));
  console.log("frames:", page.frames().map((f) => f.url()));
  const bodyText = await frame.locator("body").textContent().catch((e) => "ERR " + e.message);
  console.log("iframe body:", bodyText);
  const h1 = await frame.locator("h1").textContent().catch(() => "");
  check("link navigation relayed", h1 === "page2-content", h1);
} finally {
  await browser.close().catch(() => {});
  await mf.dispose().catch(() => {});
  upstream.close(); controlSrv.close(); viewSrv.close();
}
const failed = results.filter((r) => !r[1]).length;
console.log(failed === 0 ? "ALL PASS" : failed + " FAILED");
process.exit(failed === 0 ? 0 : 1);
