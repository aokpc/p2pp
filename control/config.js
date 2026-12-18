// コントロールページ設定（静的）。デプロイ先に合わせて書き換える。
// ローカルQA時は ?ws=ws://127.0.0.1:8787&view=http://127.0.0.1:8788 のように上書き可能。
window.__PROXY_CONFIG = {
  viewOrigin: "https://p2p-proxy-view.pages.dev",
  wsOrigin: "wss://p2p-proxy.aokpcgithub.workers.dev",
};
