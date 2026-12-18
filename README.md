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

## デプロイ手順（Cloudflare Web コンソール）

前提: GitHub リポジトリ `aokpc/p2pp` に push 済みであること。
デプロイは3つ（Pages 2つ + Worker 1つ）。順序は表示→コントロール→Worker。

### 1. 表示サイト（Pages）

1. Cloudflare ダッシュボード → **Workers & Pages** → **Create** → **Pages** →
   **Connect to Git**
2. GitHub を認可し、リポジトリ `aokpc/p2pp` を選択
3. 設定:
   - プロジェクト名: `p2p-proxy-view`
   - 本番ブランチ: `main`
   - フレームワーク プリセット: なし（None）
   - ビルドコマンド: 空
   - ビルド出力ディレクトリ: `view`
   - ルートディレクトリ: 空（リポジトリ直下）
4. **Save and Deploy**。完了後 `https://p2p-proxy-view.pages.dev/` が開けることを確認
   （案内ページが表示されればよい）

### 2. コントロールページ（Pages）

1. 同じ手順で Pages プロジェクトをもう1つ作成
2. 設定:
   - プロジェクト名: `p2p-proxy`
   - 本番ブランチ: `main`
   - フレームワーク プリセット: なし（None）
   - ビルドコマンド: 空
   - ビルド出力ディレクトリ: `control`
   - ルートディレクトリ: 空
3. **Save and Deploy**。`https://p2p-proxy.pages.dev/` でコントロール画面が出ることを確認

### 3. Worker（WS のみ）

1. **Workers & Pages** → **Create** → **Workers** → **Connect to Git**
   （表示されない場合は Hello World の Worker を名前 `p2p-proxy` で作成し、
   その Worker の **Settings → Builds** からリポジトリを接続する）
2. リポジトリ `aokpc/p2pp` を選択し、設定:
   - Worker 名: `p2p-proxy`
   - ルートディレクトリ: `worker`
   - ビルドコマンド: 空
   - デプロイコマンド: `npx wrangler deploy`（既定のまま）
3. デプロイを実行。Durable Objects のマイグレーションは `wrangler.toml` の
   設定で自動適用される
4. Worker `p2p-proxy` → **Settings → Domains & Routes** で
   `p2p-proxy.aokpcgithub.workers.dev` が有効になっていることを確認
   （`wrangler.toml` の `workers_dev = true` で有効化される）
5. ブラウザで `https://p2p-proxy.aokpcgithub.workers.dev/health` を開き、
   正常応答が返ることを確認

### 4. product key（Secret）設定

1. Worker `p2p-proxy` → **Settings → Variables and Secrets** → **Add**
2. 種類: **Secret**、名前: `PRODUCT_KEY`、値: product key を入力して保存・デプロイ
3. これを設定するまで認証は全て失敗する。コードや `wrangler.toml` には書かない

### 5. 動作確認

1. `https://p2p-proxy.pages.dev/` を開き、デモモードで product key を入力して接続、
   任意の https サイトが iframe 内に表示されることを確認
2. PC で agent を起動（下記）し、本番モードで agent名・agent secret・
   product key を入力して接続、閲覧できることを確認

### 名前が取れなかった場合

Pages / Worker のプロジェクト名が既に使われていて別の名前になった場合は、
以下の3箇所を実 URL に合わせて修正して push する（自動で再デプロイされる）。

- `control/config.js` の `viewOrigin` / `wsOrigin`
- `worker/wrangler.toml` の `CONTROL_ORIGIN`
- agent 設定ファイルの `serverUrl`

### よくある失敗

- **ビルド失敗**: ルートディレクトリ／出力ディレクトリの設定ミス。
  Pages は出力ディレクトリ（`view` / `control`）、Worker はルートディレクトリ
  （`worker`）を確認
- **接続が 403**: `CONTROL_ORIGIN` とコントロールページのオリジン不一致
- **認証失敗（4401）**: `PRODUCT_KEY` Secret 未設定、または入力値の不一致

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
