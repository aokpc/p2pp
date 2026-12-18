# P2P Web Proxy Agent (Node.js)

ブラウザ ⇄ WebRTC DataChannel ⇄ 本agent ⇄ 対象サイト、の中継を行うPC側agent。
設計は `../DESIGN.md`（§5 認証、§7 フレーミング、§9 agent）参照。

## 使い方

```sh
npm install
node bin/agent.mjs              # 初回は対話入力で agent.config.json を作成（0600）
node bin/agent.mjs --config /path/to/agent.config.json
```

- Node >= 20。依存は werift（WebRTC）と ws のみ。
- 初回作成時、agent secret を空入力すると32バイトbase64urlを生成して表示する。ブラウザ側の3入力（agent名・agent secret・product key）にそのまま使う。
- 起動後は `serverUrl/<roomId>` へ常駐接続し、sessionごとに PeerConnection を生成する。切断時は指数バックオフ（最大30秒）で再接続。

## 設定（agent.config.json）

キー類は平文保存（0600）。項目は DESIGN §9.1 の形式。

| 項目 | 既定 | 説明 |
|---|---|---|
| `serverUrl` | `wss://p2p-proxy.aokpcgithub.workers.dev/server` | roomIdは自動付与 |
| `agentName` / `agentSecret` / `productKey` | （必須） | roomIdと認証に使用。agent secretは回線に流れない |
| `policy.allowDirectIp` | `false` | IPリテラルURLの許可 |
| `policy.allowLocalhost` | `false` | localhost / 127.0.0.0/8 / ::1 |
| `policy.allowLan` | `false` | プライベート帯域（10/8、172.16/12、192.168/16、100.64/10、fc00::/7） |
| `policy.allowHttp` | `false` | http/wsの許可（https/wssは常時可） |
| `policy.allowPorts` | `[80, 443]` | 公開先の許可ポート。localhost/LAN許可範囲内は任意ポート可 |
| `dns.mode` | `"doh"` | `system` / `doh` / `dot` / `plain` |
| `dns.endpoints` | doh: `https://1.1.1.1/dns-query`, `https://8.8.8.8/dns-query` | dot/plainはIP（任意で `:port`） |
| `dns.hosts` | `{}` | 静的上書き（最優先） |
| `dns.cacheTtlMaxSec` | `300` | TTLキャッシュ上限 |
| `dns.fallback` | `"none"` | `"system"` で失敗時にOS DNSへフォールバック |
| `dns.fallbackSystemForLocal` | `true` | `.local` をsystemで引く例外（allowLan時のみ） |
| `dns.requireAd` | `false` | DNSSEC ADビット必須 |
| `maxConcurrentStreams` | `64` | sessionあたり同時ストリーム数 |
| `persistCookies` / `cookieFile` | `false` / `cookies.json` | Cookie jarのファイル永続化 |

## 動作要点

- 認証: シグナリングは product key のHMACチャレンジ・レスポンス（§5.2）。DataChannel開通後は agent secret 由来HMACで相互認証し（§5.3、DTLSフィンガープリント込み）、成功までHTTP/WSストリームを受け付けない。
- ポリシーはagent側で強制。解決した全IPを検査し、リンクローカル（メタデータIP含む）・マルチキャスト・予約帯域は常時拒否。検証済みIPへpinning接続し、SNI/Host/証明書検証は元ホスト名。リダイレクトは追わない。
- DNS: OS既定DNSを回避可能。DoHはRFC 8484 wire format、DoTは853/TCP、plainは53/UDP（TC時TCP）。A/AAAA並行、CNAME追跡、TTLキャッシュ、ネガティブキャッシュ。
- Cookie jarはDataChannelセッション単位。Set-Cookieは保存して次リクエストに付与し、ブラウザへは渡さない。
- フロー制御はクレジット方式（初期256KiB、WINDOW_UPDATEで補充）、チャンク64KiB以下。
- PING（0x0A）への応答は flags bit1（0x02）を立てた同typeフレーム。

## 制限・未検証

- TURNなし（STUNのみ: `stun.cloudflare.com:3478`、`stun.l.google.com:19302`）。対称NAT/CGNATでは繋がらない場合がある。
- httpsはagentがTLS終端する。agentに平文とCookieが見える。
- ブラウザ実機・実NAT越え・DoH/DoT/plainの実ネットワーク疎通は未検証（開発VMはUDPが通らないためwerift実接続も未検証）。単体テストは `npm test`（フレーミング、ポリシー、DNS wire、認証ベクタ、ローカルHTTP/WS中継）。
