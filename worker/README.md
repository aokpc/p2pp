# p2p-proxy Worker（コントロール側 WS）

P2P Web Proxy 基盤（設計書: `../DESIGN.md`）の Cloudflare Worker。
**WS のみ**を担当する。静的配信はしない。

| パス | 用途 |
|---|---|
| `/connect/<roomId>` | ブラウザ側シグナリング WS |
| `/server/<roomId>` | agent 側シグナリング WS（常駐） |
| `/demo` | デモ中継 WS（制限付き） |
| `/health` | 最小の死活応答 |
| それ以外 | 404 |

コントロールページは pages.dev の静的サイト（`control/`、別担当）、表示オリジンも pages.dev。
ブラウザからの connect/demo WS は `CONTROL_ORIGIN`（既定 `https://p2p-proxy.pages.dev`）と
Origin が一致する場合のみ許可する。Origin ヘッダが無い接続（agent の server 等）は許可。

## 構成

- `src/index.mjs` — ルーティング、Origin チェック、IP 取得
- `src/room.mjs` — Room DO（roomId ごとのペアリング、Hibernatable WS）
- `src/demo.mjs` — DemoIp DO（IP+JST日付ごとのデモ終端・全制限）、DemoGlobal DO（全体日次上限）
- `src/auth.mjs` — product key の HMAC チャレンジ・レスポンス認証（DESIGN §5.2）
- `src/frame.mjs` — DESIGN §7 フレーミング
- `src/util.mjs` — base64url / HMAC / IP プレフィックス / JST 日付

## デプロイ

```sh
cd worker
npm install
npx wrangler secret put PRODUCT_KEY   # product key を Secret として設定（コードに書かない）
npx wrangler deploy                    # p2p-proxy.<account>.workers.dev
```

- Durable Objects（Room / DemoIp / DemoGlobal）は `wrangler.toml` の migrations で
  SQLite バックエンドとして作成される。初回デプロイで自動適用。
- コントロールページ（pages.dev）側は、この Worker の `wss://p2p-proxy.<account>.workers.dev`
  へ接続するよう設定する。コントロールページのオリジンが変わる場合は
  `wrangler.toml` の `CONTROL_ORIGIN` を合わせて再デプロイする。
- 表示オリジン（pages.dev）とは直接通信しない。SW→ブリッジ→親ページ経由で
  この Worker の WS に流れる。

## ローカル開発・テスト

```sh
cp .dev.vars.example .dev.vars   # PRODUCT_KEY を入れる
npx wrangler dev
npm test                          # miniflare + node --test
```

テスト専用 env（**本番では設定しない**）:

| env | 効果 |
|---|---|
| `ALLOW_IP_FALLBACK=1` | `CF-Connecting-IP` が無い接続を 127.0.0.1 扱い |
| `DEMO_ALLOW_HTTP=1` | デモで http:// を許可（既定 https のみ） |
| `DEMO_ALLOW_PRIVATE=1` | デモで localhost/直接IP を許可（ローカル上流テスト用） |
| `DEMO_MAX_MS` 等 | 各制限値の上書き（既定は設計値。`src/demo.mjs` の `limits()` 参照） |
| `CONNECT_MAX_MS` / `AUTH_TIMEOUT_MS` | シグナリング切断・認証タイムアウトの上書き |

## 制限値（既定、DESIGN §4/§4.1）

デモ: 応答 1MiB/リクエスト、256Kbps、20MiB/WS、接続5分で切断（4408、残り時間通知あり）、
IP 日次 100MiB・接続20回・同時2（4429）、全体 2GiB/日、https のみ・直接IP/localhost 遮断、
Cookie 不使用、WS_OPEN 拒否。
シグナリング: 認証5秒タイムアウト（4401）、connect は認証後30秒で切断（4430）、
メッセージ 64KiB 上限、IP 単位の接続試行レート制限（room 内集計 60回/分）。
