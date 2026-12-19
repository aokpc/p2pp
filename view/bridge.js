// ブリッジページ（DESIGN §2）。SW と親ページ（コントロールオリジン）の間を素通し中継する。
// 秘密は置かない。?control=<コントロールオリジン> 必須で、その origin からのみ受け付ける。
(function () {
  "use strict";

  var params = new URLSearchParams(location.search);
  var controlParam = params.get("control");
  var controlOrigin = null;
  try {
    if (controlParam) controlOrigin = new URL(controlParam).origin;
  } catch (e) { /* ignore */ }
  if (!controlOrigin) {
    document.body.textContent = "control パラメータが不正です。コントロールページから開いてください。";
    return;
  }

  var swPort = null; // SW との MessageChannel port

  function postToParent(data, ports) {
    window.parent.postMessage(data, controlOrigin, ports || []);
  }

  function connectToSw(registration) {
    var active = registration.active;
    if (!active) return false;
    var channel = new MessageChannel();
    swPort = channel.port1;
    swPort.onmessage = function (ev) {
      // SW → bridge → 親（proxy-request / ws-open は port 付き、nav は port 無し）
      postToParent(ev.data, ev.ports && ev.ports.length ? Array.prototype.slice.call(ev.ports) : []);
    };
    active.postMessage(
      {
        kind: "bridge-connect",
        controlOrigin: controlOrigin,
        clientInfo: {
          userAgent: navigator.userAgent,
          languages: navigator.languages ? Array.prototype.slice.call(navigator.languages) : [],
        },
      },
      [channel.port2]
    );
    postToParent({ kind: "bridge-ready" });
    return true;
  }

  function waitActive(registration) {
    // 更新中の SW があれば有効化まで待つ。旧 SW のまま接続すると
    // 新しい URL 形式等を解釈できず fallback 表示になる。
    var worker = registration.installing || registration.waiting;
    if (!worker) {
      if (registration.active) return Promise.resolve(registration);
      return navigator.serviceWorker.ready;
    }
    return new Promise(function (resolve) {
      var done = false;
      var finish = function () { if (!done) { done = true; resolve(registration); } };
      var check = function () {
        if (worker.state === "activated" || worker.state === "redundant") finish();
      };
      worker.addEventListener("statechange", check);
      check(); // リスナー登録前に遷移していた場合の取りこぼし防止
      setTimeout(finish, 3000); // 有効化が進まない場合は旧 SW で接続する
    });
  }

  // 親 → bridge
  window.addEventListener("message", function (ev) {
    if (ev.origin !== controlOrigin) return;
    var d = ev.data || {};
    if (d.kind === "history" && swPort) {
      swPort.postMessage({ kind: "history", dir: d.dir });
    }
    if (d.kind === "sw-force-reload" && "serviceWorker" in navigator) {
      navigator.serviceWorker.getRegistration("/").then(function (reg) {
        if (!reg) return navigator.serviceWorker.ready;
        return reg.update().catch(function () { /* noop */ }).then(function () { return reg; });
      }).then(waitActive).then(function (reg) {
        if (reg && reg.waiting) reg.waiting.postMessage({ kind: "skip-waiting" });
        if (!connectToSw(reg)) {
          return navigator.serviceWorker.ready.then(connectToSw);
        }
      }).catch(function () { /* ignore */ });
    }
  });

  window.addEventListener("beforeunload", function () {
    if (swPort) {
      try { swPort.postMessage({ kind: "bridge-disconnect" }); } catch (e) { /* ignore */ }
    }
  });

  if (!("serviceWorker" in navigator)) {
    document.body.textContent = "このブラウザは Service Worker に対応していません。";
    return;
  }

  navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" })
    .then(function (registration) {
      return registration.update().catch(function () { /* noop */ })
        .then(function () { return registration; });
    })
    .then(waitActive)
    .then(function (registration) {
      if (!connectToSw(registration)) {
        return navigator.serviceWorker.ready.then(connectToSw);
      }
      // SW 更新時は再接続する
      navigator.serviceWorker.addEventListener("controllerchange", function () {
        navigator.serviceWorker.getRegistration("/").then(function (reg) {
          if (reg) connectToSw(reg);
        });
      });
    })
    .catch(function (err) {
      document.body.textContent = "Service Worker の登録に失敗しました: " + err;
    });
})();
