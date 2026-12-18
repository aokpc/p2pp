# P2P Web Proxy 基盤

ブラウザ iframe 内の全 HTTP(S) 通信を、PC 上の agent 経由（WebRTC DataChannel、P2P）
または Cloudflare Worker 経由（デモ、制限付き）で中継する基盤。
設計の詳細は [DESIGN.md](DESIGN.md)。

## 構成

| 部品 | 配置 | 役割 |
|---|---|---|
| `control/` | Cloudflare Pages `p2p-proxy.pages.dev` | コントロールページ（3入力、WS/RTC 保持、iframe UI） |
| `view/` | Cloudflare Pages `p2p-proxy-view.pages.dev` | 表示オリジン（SW、ブリッジ、HTML 書き換え、注入フック） |
| `worker/` | Cloudflare Workers `p2p-proxy.<account>.workers.dev` | WS のみ（シグナリング `/connect`・`/server`、デモ `/demo`） |
| `agent-node/` | PC | Node.js agent（werift） |
| `agent-python/` | PC | Python agent（aiortc） |

コントロールと表示はオリジン分離（対象サイト JS からキー類を守るため）。
product key は公開識別子扱いで、秘密は agent secret のみ。

## デプロイ手順

1. **Worker**: `cd worker && npx wrangler deploy`。続けて
   `npx wrangler secret put PRODUCT_KEY` で product key を設定。
   `wrangler.toml` の `CONTROL_ORIGIN` がコントロールページのオリジンと一致していること。
2. **表示サイト**: Pages プロジェクト `p2p-proxy-view` を作り、`view/` をデプロイ
   （ビルドコマンドなし、出力ディレクトリ `view`）。
3. **コントロールページ**: Pages プロジェクト `p2p-proxy` を作り、`control/` をデプロイ。
   `control/config.js` の `viewOrigin` / `wsOrigin` が実 URL と一致していること。
4. **agent**: 下記参照。初回起動で設定ファイルを作成する。

プロジェクト名が取れない場合は名前を変え、`control/config.js` と
`worker/wrangler.toml`（`CONTROL_ORIGIN`）、agent の `serverUrl` を揃えること。

## agent の使い方

Node 版:

```sh
cd agent-node && npm install && node bin/agent.mjs
```

Python 版:

```sh
cd agent-python && uv sync && uv run p2p-proxy-agent
```

初回起動で対話入力により `agent.config.json`（0600）を作成する。
agent secret を空にすると自動生成して表示するので、ブラウザ側の入力に使う。
設定項目（ポリシー、DNS モード等）は各 README と DESIGN.md §9 を参照。

## ローカル QA

```sh
# 単体テスト
(cd worker && npm test)
(cd agent-node && npm test)
(cd agent-python && uv run python -m unittest discover -s tests)
node --test view/test/rewrite.test.js

# 統合QA（実ブラウザ、デモ経路）
QA_PROXY= node qa/e2e-demo.mjs
```

## 既知の制限

- TURN なし（STUN のみ）。対称 NAT / CGNAT 環境では RTC 接続できない場合がある。
- 表示オリジン単一のため、全対象サイトが localStorage 等を共有する（許容済み）。
- `location.href = "https://..."` の直接代入はフックできず、外部遷移で
  SW スコープ外に出る場合がある。
- HTML 書き換えは正規表現ベース、UTF-8 前提。
- デモ経路は https のみ、1MiB/リクエスト・256Kbps・5分切断・IP 日次上限あり。
- この VM では UDP が EPERM で遮断されており、実ブラウザ⇔agent の
  DataChannel 開通は未検証（シグナリングと認証までは確認済み）。
  実機での確認が必要。
