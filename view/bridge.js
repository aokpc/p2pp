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
      { kind: "bridge-connect", controlOrigin: controlOrigin },
      [channel.port2]
    );
    postToParent({ kind: "bridge-ready" });
    return true;
  }

  function waitActive(registration) {
    if (registration.active) return Promise.resolve(registration);
    var worker = registration.installing || registration.waiting;
    if (!worker) return navigator.serviceWorker.ready;
    return new Promise(function (resolve) {
      worker.addEventListener("statechange", function () {
        if (worker.state === "activated" || registration.active) resolve(registration);
      });
    });
  }

  // 親 → bridge
  window.addEventListener("message", function (ev) {
    if (ev.origin !== controlOrigin) return;
    var d = ev.data || {};
    if (d.kind === "history" && swPort) {
      swPort.postMessage({ kind: "history", dir: d.dir });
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

  navigator.serviceWorker.register("/sw.js", { scope: "/" })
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
