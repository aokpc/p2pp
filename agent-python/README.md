# p2p-proxy-agent (Python)

P2P web proxy の PC 側 agent（Python / aiortc 版）。設計は `../DESIGN.md` を参照。

## 使い方

uv を使う場合:

```sh
uv sync
uv run p2p-proxy-agent            # 初回は対話入力で agent.config.json を作成
uv run p2p-proxy-agent --config /path/to/agent.config.json
```

pip を使う場合（Python 3.11 以上）:

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
PYTHONPATH=src .venv/bin/python -m p2p_proxy_agent
# Windows: .venv\Scripts\pip install -r requirements.txt の後、
#          set PYTHONPATH=src && .venv\Scripts\python -m p2p_proxy_agent
```

`requirements.txt` は `uv.lock` から `uv export --no-hashes --no-emit-project`
で生成した固定バージョン一覧。依存を更新したら再生成する。

初回起動時に agent名・agent secret（空なら 32B base64url を生成して表示）・
product key・serverUrl・policy・dns mode を対話入力し、設定ファイルを
パーミッション 0600 で保存する。キー類は平文保存になる。

ブラウザ側には agent名・agent secret・product key の3つを入力する。

## 設定項目（agent.config.json、Node 版と共通形式）

| 項目 | 既定 | 説明 |
|---|---|---|
| `serverUrl` | `wss://p2p-proxy.aokpcgithub.workers.dev/server` | roomId は自動付与 |
| `agentName` / `agentSecret` / `productKey` | — | 3入力に対応 |
| `policy.allowDirectIp` | `false` | IP リテラル URL の許可 |
| `policy.allowLocalhost` | `false` | localhost / 127.0.0.0/8 / ::1 |
| `policy.allowLan` | `false` | プライベート帯域 |
| `policy.allowHttp` | `false` | http:// / ws:// の許可 |
| `policy.allowPorts` | `[80, 443]` | 公開先の許可ポート（localhost/LAN 許可時はその範囲で任意） |
| `dns.mode` | `doh` | `system` / `doh` / `dot` / `plain` |
| `dns.endpoints` | `["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"]` | mode により URL / `host[:port]` / IP |
| `dns.hosts` | `{}` | 静的上書き（最優先） |
| `dns.cacheTtlMaxSec` | `300` | TTL キャッシュ上限 |
| `dns.fallback` | `none` | `none`（fail-closed）/ `system` |
| `dns.fallbackSystemForLocal` | `true` | `.local` を system で引く例外 |
| `dns.requireAd` | `false` | DoH/DoT/plain 応答の AD ビット必須 |
| `maxConcurrentStreams` | `64` | DataChannel あたり同時ストリーム上限 |
| `persistCookies` | `false` | Cookie jar を設定ファイル隣の `cookies.json` に永続化 |

## テスト

```sh
uv run python -m unittest discover -s tests -v
```

実ネットワーク不要（ローカル HTTP サーバへの中継テストを含む）。

## 制限

- TURN なし（STUN のみ）。対称 NAT / CGNAT では繋がらないことがある。
- https は agent が TLS 終端する。agent に平文と Cookie が見える。
- リダイレクトは追わない（ブラウザ側 SW が書き換える）。
- WS メッセージが 64KiB を超える場合は flags bit1（継続）で分割する拡張を使う。
- aiortc の ICE 候補は answer SDP に含めて送る（trickle 送信はしない）。
