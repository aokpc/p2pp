# P2P Web Proxy 基盤 設計書

作成: 2026-12-19
状態: 実装済み（デプロイ前、実機RTC未検証）

## 1. 概要

ブラウザ内の iframe で対象サイトを表示し、その全 HTTP(S) 通信を中継する基盤。
中継経路は2系統ある。

- **本番経路**: ブラウザ ⇄（WebRTC DataChannel、P2P）⇄ PC 上の agent ⇄ 対象サイト
- **デモ経路**: ブラウザ ⇄（WebSocket）⇄ Cloudflare Worker ⇄ 対象サイト（制限付き）

Cloudflare Worker（workers.dev）は WebSocket シグナリング（本番）／制限付き中継（デモ）のみを提供する。コントロールページと表示サイトは Cloudflare Pages の静的サイト。
本番経路の実データは Cloudflare を通らない。

### 決定事項（2026-12-19）

| 項目 | 決定 |
|---|---|
| ブラウザ側入力 | agent名・agent secret・product key の3入力 |
| 認証 | bcrypt 案は破棄。HMAC チャレンジ・レスポンス方式（§5） |
| raw TCP/UDP 中継 | 破棄。プロトコルに汎用 TCP/UDP ストリームは持たない |
| agent の DNS | OS 既定 DNS を回避できる設計を持つ（§9） |
| TURN | しない。STUN のみ。NAT 越え失敗はエラーとして扱う |
| storage 汚染 | 許容。表示オリジンは単一で、全対象サイトが localStorage 等を共有する |
| その他 | 修正設計（SW は横取り専任、ページが WS/RTC 保持、Durable Object でペアリング、オリジン分離）を採用 |
| ドメイン | コントロールページと表示は pages.dev（静的、別プロジェクト）、workers.dev は WS のみ担当 |
| STUN | `stun.cloudflare.com:3478` 主、`stun.l.google.com:19302` 副に固定 |
| product key | ローテーションしない。公開識別子として扱い、秘密は agent secret のみが担う。デモ制限は公開前提の強さにする |

## 2. 全体構成

```
┌─ ブラウザ ──────────────────────────────────────────────┐
│ コントロールオリジン                                      │
│  親ページ: URLバー / 戻る・進む・再読込 / 3入力欄          │
│           WSシグナリング保持 / RTCPeerConnection保持       │
│           （デモ時は /demo WS保持）                        │
│  非表示iframe: ブリッジページ（表示オリジン）              │
│ 表示オリジン                                              │
│  iframe: /p/<base64url(origin)>/<平文パス> 対象サイト表示         │
│  Service Worker: fetch横取り専任                          │
└──────────────┬──────────────────────────────────────────┘
               │ シグナリングWS（本番・接続確立後30秒で切断）
               │ デモWS（デモ・データも流れる）
        ┌──────▼───────┐         DataChannel（本番・P2P/DTLS）
        │ Cloudflare   │◄ - - - - - - - - - - - - - - - - ┐
        │ Worker + DO  │                                  │
        └──────▲───────┘                           ┌──────▼───────┐
               │ /server WS（常駐）                 │ agent (PC)   │
               └──────────────────────────────────┤ Python / Node│
                                                  └──────┬───────┘
                                                         │ HTTP(S)/WS(S)
                                                  ┌──────▼───────┐
                                                  │ 対象サイト    │
                                                  └──────────────┘
```

- Service Worker 内では `RTCPeerConnection` も `WebSocket` も使えないため、接続保持は親ページ、SW は fetch 横取り専任とする。
- 代償として、親ページ（タブ）を開いている間だけプロキシが生きる。複数タブ時はリーダー選出（Web Locks API）で接続保持タブを1つに絞る。
- コントロールオリジンと表示オリジンは分離し、コントロールページと表示はどちらも静的サイトなので **pages.dev**（Cloudflare Pages、別プロジェクトでオリジン分離）、**workers.dev の Worker は WS のみ**担当する（名前は候補で可用性はデプロイ時確認）:
  - コントロール: `p2p-proxy.pages.dev`
  - 表示: `p2p-proxy-view.pages.dev`
  - WS: `p2p-proxy.aokpcgithub.workers.dev`（`/connect`・`/server`・`/demo` のみ。ページ配信はしない）
  `/p/` で配信される対象サイトの JS は表示オリジンで動くため、親ページと同一オリジンだと入力欄・キー類に触れてしまう。
- SW は表示オリジンのブリッジページ（非表示 iframe）のクライアントとだけ MessageChannel を張り（クライアント URL で判定）、ブリッジが親ページと postMessage（origin 検証付き）で中継する。ブリッジには秘密を置かない。
- 表示オリジン単一のため全対象サイトが localStorage / IndexedDB を共有する（汚染は許容と決定済み）。Cookie jar は agent 側に置き、表示オリジンには秘密を保存しない。入力済みの agent名・agent secret・product key はコントロールオリジンの localStorage に保存して次回入力を省く（圭介の指示）。接続後は入力欄をクリアし、切断時に保存値から復元する。

## 3. Cloudflare Worker

### 3.1 エンドポイント

| パス | 種別 | 用途 |
|---|---|---|
| `/connect/<roomId>` | WS | ブラウザ側シグナリング |
| `/server/<roomId>` | WS | agent 側シグナリング（常駐） |
| `/demo` | WS | デモ中継（データも流れる） |

表示オリジンは Cloudflare Pages の静的サイトで、SW スクリプト、ブリッジページ、`/p/*` のフォールバック応答（SW 未登録時・直打ち時の案内、`_redirects` で案内ページへ）を配信する。

`<roomId>` は base64url（43文字、§5.1）。形式不正は 404。

### 3.2 ペアリング（Durable Object）

Worker 単体はステートレスで connect と server が同じ isolate に来る保証がないため、roomId ごとに Durable Object を1個割り当てる（`idFromName(roomId)`）。Hibernatable WebSocket API を使い、タグで role（`server` / `connect`）を区別する。

- server は room あたり1接続。同一 room への再登録は旧接続を切断して置き換える。
- connect は複数同時可。接続ごとに `sessionId` を発行し、シグナリングメッセージは sessionId 宛てにルーティングする。agent は session ごとに PeerConnection を生成する。
- connect 側 WS は、認証完了から **30秒** で Worker 側から切断する（シグナリング専用。DataChannel は継続する）。server 側 WS は常駐し、新規 session の通知を受ける。Room DO は認証済み server へ毎分 `{"type":"ping"}` を送り（pong 不要、DO alarm 駆動）、agent は2分以上 ping を受信できなければ WS を切って再接続する。
- 認証（§5.2）完了前のメッセージは破棄し、認証タイムアウト（5秒）で切断する。
- シグナリングメッセージ上限 64KiB、レート制限は IP 単位（接続試行回数）でかける。

### 3.3 シグナリングメッセージ（JSON）

```jsonc
// Worker → 接続直後
{"type":"auth-challenge","nonce":"<base64url 32B>","exp":<unix ms>}
// クライアント → Worker（最初の1通のみ）
{"type":"auth","proof":"<base64url>"}
// Worker → 認証成功
{"type":"auth-ok","sessionId":"<connect時のみ>"}
// 以降、connect ⇄ server 間を DO が中継（sessionId は DO が付与・検証）
{"type":"offer","sdp":"..."}
{"type":"answer","sdp":"..."}
{"type":"ice","candidate":{...}}        // trickle ICE
{"type":"bye"}
{"type":"error","code":"agent-offline"} // server 不在時に connect へ
```

- ブラウザが offerer、agent が answerer。DataChannel はブラウザ側で1本作成する（ordered / reliable）。
- ICE サーバーは STUN のみで、以下に固定する。TURN は使わない。対称 NAT / CGNAT 等で繋がらない場合はエラー表示し、ICE restart を1回だけ試みる。
  - `stun:stun.cloudflare.com:3478`（主）
  - `stun:stun.l.google.com:19302`（副）

## 4. デモ経路

親ページが `/demo` WS を保持し、SW からのリクエストをそのまま WS フレーム（§7 と同一フレーミング）で Worker へ送る。Worker（DO）が対象へ fetch して応答を返す。

制限（サーバー側で強制）:

| 制限 | 値 | 備考 |
|---|---|---|
| 1リクエストあたり | 1MiB | 応答ボディで定義。超過分は打ち切りエラー |
| 速度 | 1Mbps（128KiB/s） | トークンバケット。32KiB チャンクを 250ms 間隔で送出 |
| WS あたり累計 | 20MiB | 到達で切断（専用 close code）。ページ再読み込み＋再接続で再有効化 |
| 接続時間 | 5分 | 認証成功から5分で切断（close code 4408）。再接続は IP 日次上限の接続回数に数える |
| 対象 | https のみ | http・プライベート IP・localhost・直接 IP は遮断 |
| IP 単位の日次上限 | 100MiB/日・接続20回/日・同時2接続 | §4.1。再読み込みではリセットされない |

- 認証は product key のみ（§5.2、role=`demo`）。デモページの入力欄は product key だけ。
- 接続時間5分上限での理論最大は 1Mbps で約37.5MiB のため、先に 20MiB/WS 上限で切断される。DO が起きたままになる時間も最大5分に抑えられる。
- 切断前に残り時間をクライアントへ通知し、親ページに表示する。切断後の再接続は自動では行わず、ページ再読み込みまたは再接続ボタンで明示的に行う。
- リダイレクトは Worker で追わず、応答として SW へ返す（§8.3）。リダイレクト先も毎回検証する。
- Range リクエストは 1MiB 制限と衝突するため、デモでは動画再生は実質不可と割り切る。

### 4.1 IP 単位の日次上限（実装仕様）

product key が公開識別子であるため、デモ経路の実質的な上限はこの IP 単位制限が担う。

| 項目 | 値 |
|---|---|
| 転送量 | 100MiB / 日 / IP（1Mbps で約13分相当） |
| 接続回数 | 20回 / 日 / IP（認証成功した接続のみ数える） |
| 同時接続 | 2接続 / IP |
| リセット | JST 00:00 |
| 超過時 | 新規接続は close code 4429、転送中は上限到達時点で切断 |

実装方式:

- 接続元 IP は Cloudflare が付与する `CF-Connecting-IP` ヘッダからのみ取る（クライアント申告の `X-Forwarded-For` 等は信用しない）。ローカル開発時のみフォールバック値を許す。
- 集計単位は IPv4 は /32、IPv6 は /64（アドレス回転による回避防止）。
- IP プレフィックスと日付（JST）から `idFromName(sha256(prefix + date))` で Durable Object を1個割り当て、その IP のデモ WS を全てその DO で終端する。単一 DO 内で直列化されるため、カウンタの競合は起きない。IP 自体は保存せず、ハッシュ化した DO 名のみで管理する。
- カウンタ（転送バイト数、接続回数）は DO storage に保持し、チャンク送出ごとに加算・上限判定する。加算対象はクライアントへ送る DATA ペイロードのバイト数。DO が再起動してもカウンタは残る。
- 日付が変われば別 DO になるためリセットは自動。旧 DO は alarm で翌日に storage を削除する。
- 同時接続数は DO 内の生存 WS 数で判定する。
- 認証失敗の試行回数制限（§3.2）も同じ DO で数える。
- アカウント全体の保護として、全 IP 合計の日次上限（目安 2GiB/日）を単一 DO で概算管理する（1MiB ごとに報告する近似カウントでよい）。到達時はデモ経路全体を停止する。

## 5. 認証

### 5.1 roomId

```
roomId = base64url( SHA-256( "p2p-web-proxy/room/v1\0" + agentName + "\0" + agentSecret ) )
```

- agent secret は回線に流れない。agent名だけ知っていても roomId は計算できない。
- ブラウザは3入力から roomId を計算して `/connect/<roomId>` へ、agent は設定ファイルから計算して `/server/<roomId>` へ接続する。

### 5.2 product key 認証（HMAC チャレンジ・レスポンス）

bcrypt 案は破棄した。理由: ソルト付きハッシュを送る方式はその値自体が再送可能なベアラートークンになり、平文送信＋Worker 側 compare は CPU 制限下で重い。

```
productKeyHash = SHA-256( "p2p-web-proxy/product/v1\0" + productKey )
proof = base64url( HMAC-SHA256(
    key = productKeyHash,
    msg = "auth/v1\0" + role + "\0" + roomId + "\0" + nonce ) )
    // role: "connect" | "server" | "demo"（demo 時 roomId は "-"）
```

- Worker は環境変数（Secret）`PRODUCT_KEY` から同じ計算をして定数時間比較する。product key 自体は回線に流れない。
- nonce は単回使用、5秒で失効。認証失敗は close code 4401、IP 単位で試行回数制限。
- **注意**: product key は公開識別子として扱い、ローテーションしないと決定済み（2026-12-19）。秘密として機能するのは agent secret のみ。したがってデモ経路は「誰でも使える制限付き公開プロキシ」として設計し、制限・IP 日次上限（§4.1）は公開前提の強さにする。値自体は設計書・コードに書かず、Worker Secret と agent 設定ファイルにのみ置く。

### 5.3 DataChannel 上の相互認証

product key は Cloudflare の門番にすぎない。roomId と product key を知る第三者が agent に接続する／偽 agent がブラウザに接続する事態に備え、DataChannel 開通直後に agent secret 由来鍵で相互認証する。

```
dcKey = SHA-256( "p2p-web-proxy/dc/v1\0" + agentSecret )
proof = HMAC-SHA256( dcKey,
    "hello/v1\0" + role + "\0" + nonce相手 + "\0" + localFingerprint + "\0" + remoteFingerprint )
```

- 両者が nonce を交換し、相手の proof を検証してから HTTP ストリームを受け付ける。
- DTLS フィンガープリント（SDP の `a=fingerprint`）を proof に含めることで、シグナリング経路での SDP 差し替え（中間者）を検出できる。
- 検証失敗時は DataChannel を即切断する。

## 6. ブラウザ側

### 6.1 親ページ（コントロールオリジン）

- UI: URLバー、戻る／進む／再読込、接続状態表示、iframe（表示オリジン）。
- 本番モード入力: agent名・agent secret・product key。デモモード入力: product key のみ。
- 接続処理: roomId 計算 → `/connect/<roomId>` WS → 認証 → offer 作成・ICE 交換 → DataChannel 開通 → 相互認証（§5.3）→ シグナリング WS は30秒で切断される（DataChannel は継続）。
- SW からのリクエストを受け、DataChannel（デモ時は `/demo` WS）へ流し、応答をストリームで SW へ返す。
- URLバー・タイトル・favicon は SW と注入フックからの遷移イベント（postMessage）で追随する。再読込は iframe src の再設定、戻る／進むは iframe history 操作＋表示 URL 同期。

### 6.2 Service Worker（表示オリジン）

- iframe 発の全リクエストを横取りする。主経路は `/p/<base64url(origin)>/<平文パス>` 形式。
- 書き換え漏れ対策としてキャッチオールを持つ: SW 配下クライアント発で、表示オリジン・コントロールオリジン以外へのリクエストは、その URL 自体を中継対象として扱う（絶対 URL の fetch・サブリソースも拾える）。
- 横取りしたリクエスト（method / URL / headers / body ストリーム）をブリッジページ経由で親ページへ渡し、応答（status / headers / body ストリーム）から合成レスポンスを返す。
- HTML レスポンスは §8 の書き換えを通してから返す。CSP・X-Frame-Options 等のヘッダは除去する。
- 制御メッセージはブリッジページのクライアント（URL 判定）からのみ受け付ける。対象サイトの JS が SW へ直接送るメッセージは無視する。

### 6.3 注入フック（対象ページ先頭に注入）

- `fetch` / `XMLHttpRequest`: URL を `/p/...` へ書き換え（動的生成 URL 対策。SW キャッチオールと二重に受ける）。
- `WebSocket`: コンストラクタを差し替え、§7 の WS ストリームで中継するシムに置換（SW では横取り不可のため）。
- `EventSource`: fetch ストリーム化して中継。
- `Worker`: スクリプト URL を `/p/...` へ書き換え。Worker 内 fetch は SW を通る。
- `RTCPeerConnection`: 無効化（直接接続による IP 漏れ防止）。
- リンククリック・`window.open`・フォーム送信・`target=_blank/_top`: iframe 内遷移または親 UI の新規タブ（プロキシ画面）に変換。iframe には `sandbox` で top-navigation を禁止する。
- 遷移・タイトル変更を親ページへ通知する。

## 7. DataChannel / デモ WS 共通プロトコル

単一チャネルにフレーム多重化する。raw TCP/UDP ストリームは持たない（破棄済み）。

### 7.1 フレーム形式（バイナリ）

```
streamId : u32be   （0 は制御ストリーム）
type     : u8
flags    : u8      （bit0 = FIN）
length   : u32be
payload  : length バイト
```

| type | 名称 | payload |
|---|---|---|
| 0x01 | HELLO | JSON（nonce、localFp、remoteFp、version） |
| 0x0B | HELLO_PROOF | JSON（proof） |
| 0x02 | HTTP_HEAD | JSON（method、url、headers[]）。応答側は status、headers[] |
| 0x03 | DATA | ボディ／WS メッセージのチャンク |
| 0x04 | EOF | 空（送信終了） |
| 0x05 | RST | JSON（エラーコード、メッセージ） |
| 0x06 | WINDOW_UPDATE | u32be（追加クレジット） |
| 0x07 | WS_OPEN | JSON（url、protocols[]、headers[]） |
| 0x08 | WS_MSG | 先頭1バイトが種別（text/binary）、以降が本体 |
| 0x09 | WS_CLOSE | JSON（code、reason） |
| 0x0A | PING / PONG | 空 |

- チャンクは 64KiB 以下（SCTP メッセージ上限とブラウザ実装差への安全マージン）。
- フロー制御はクレジット方式（初期ウィンドウ 256KiB、消費に応じて WINDOW_UPDATE）。大きな応答でバッファが膨れるのを防ぐ。
- HTTP リクエスト／レスポンスは streamId ごとに HTTP_HEAD → DATA* → EOF。エラーは RST。
- WS ストリームは WS_OPEN →（応答 HTTP_HEAD 相当の成否）→ WS_MSG* → WS_CLOSE。
- デモ WS でも同一フレーミングを使い、HELLO の相互認証は省略（product key 認証済み）。

### 7.2 HTTP セマンティクス

- https は agent が TLS 終端し、平文を DataChannel（DTLS 暗号化）で返す。agent に平文と Cookie が見えるのはこの方式の本質。
- リダイレクトは agent で追わず応答として返す。Location は SW が `/p/...` へ書き換える（相対 URL 解決のため）。
- Cookie jar は agent 側、DataChannel セッション単位。既定では永続化しない（設定でファイル永続化可）。Set-Cookie は複数ヘッダとして保持し、SW へは渡さない（表示オリジンに漏らさない）。
- hop-by-hop ヘッダ（Connection、Transfer-Encoding 等）は両端で除去・再構成する。Range はそのまま渡し 206 を返す。
- リクエストボディはストリーミング（フォーム POST、multipart、fetch body）。

## 8. HTML 書き換え

SW が HTML レスポンスに対して行う。

- URL 属性（href / src / srcset / action / poster / data 等）を対象 URL 基準で解決し `/p/<base64url(origin)>/<平文パス>` へ書き換え。
- `<base>` の除去または書き換え。CSS 内 `url()`・`@import` の書き換え（外部 CSS ファイルも対象）。
- 先頭に注入フック（§6.3）の `<script>` を挿入。
- CSP メタタグ・ヘッダ、X-Frame-Options、COOP/COEP の除去。integrity 属性は書き換えで壊れるため除去。
- JS 文字列内の URL は書き換えられない。注入フックと SW キャッチオールで受ける。

## 9. agent

Python 版と Node.js 版の2実装。プロトコル（§7）と設定ファイル形式は共通とし、共通テストベクタで互換を担保する。

- Node: werift（純 TypeScript、ネイティブ依存なし）を第一候補。node-datachannel（prebuilt バイナリ）は代替。
- Python: aiortc。依存が重い（av、cryptography 等）点は許容し、uv + venv 前提。

### 9.1 設定ファイル

初回起動時に対話入力で作成する（`agent.config.json`、パーミッション 0600）。キー類は平文保存になる旨を明記する。

```jsonc
{
  "serverUrl": "wss://<control-worker>/server",  // roomId は自動付与
  "agentName": "<ユーザー入力>",
  "agentSecret": "<ユーザー入力。空なら32B生成して表示>",
  "productKey": "<ユーザー入力>",
  "policy": {
    "allowDirectIp": false,     // IP リテラル URL の許可
    "allowLocalhost": false,    // localhost / 127.0.0.0/8 / ::1
    "allowLan": false,          // 192.168.0.0/16 ほかプライベート帯域
    "allowHttp": false,         // http:// の許可（https は常時可）
    "allowPorts": [80, 443]     // 公開先の許可ポート。localhost/LAN 許可時はその範囲で任意ポート可
  },
  "dns": { "...": "§9.3" },
  "maxConcurrentStreams": 64,
  "persistCookies": false
}
```

- 起動後は `/server/<roomId>` へ常駐接続し、指数バックオフで再接続する。同一 room への再登録で旧接続は Worker 側で蹴られる。
- session 通知を受けたら PeerConnection を生成し、answer・ICE 交換、DataChannel 開通、相互認証（§5.3）の順で処理する。

### 9.2 ポリシー判定（agent 側で強制）

ブラウザ側の申告は信用せず、agent が全リクエストを検査する。

- スキーム: https 常時可。http は `allowHttp` 時のみ。ws/wss も同様（ws は allowHttp 連動）。
- 直接 IP（URL ホストが IP リテラル）: `allowDirectIp` 時のみ。
- 名前解決結果の全 IP を検査し、1つでも禁止帯域に含まれれば拒否する:
  - localhost 帯域（127.0.0.0/8、::1）: `allowLocalhost` 時のみ
  - プライベート帯域（10.0.0.0/8、172.16.0.0/12、192.168.0.0/16、fc00::/7）: `allowLan` 時のみ
  - リンクローカル（169.254.0.0/16、fe80::/10）、マルチキャスト、予約帯域、クラウドメタデータ（169.254.169.254）: 常時拒否
- 検証済み IP へ接続を固定（pinning）し、SNI と Host は元のホスト名を使う。DNS リバインディング対策として、解決と接続の間で IP を差し替えられないようにする。
- リダイレクトは agent で追わないため、遷移先は新規リクエストとして再検査される。

### 9.3 DNS（OS 既定 DNS の回避）

目的: agent の上流接続で、OS の既定リゾルバ（ISP・ルーター・学校/職場のフィルタ付き DNS 等）を使わない選択肢を持つ。

```jsonc
"dns": {
  "mode": "doh",              // "system" | "doh" | "dot" | "plain"
  "endpoints": ["https://1.1.1.1/dns-query", "https://8.8.8.8/dns-query"],
  "hosts": { "example.local": "192.168.1.10" },  // 静的上書き（最優先）
  "cacheTtlMaxSec": 300,
  "fallback": "none",         // "none"（失敗時エラー）| "system"
  "fallbackSystemForLocal": true  // .local / localhost を system で引く例外
}
```

| mode | 方式 | 備考 |
|---|---|---|
| `system` | OS 既定リゾルバ | 従来動作 |
| `doh` | DNS over HTTPS（RFC 8484、wire format POST） | 既定候補。エンドポイントは IP リテラル URL を使い、DoH 自体の名前解決で OS DNS に戻らないようにする（証明書の IP SAN で検証） |
| `dot` | DNS over TLS（853/TCP、長さプレフィックス付き wire format） | Python ssl / Node tls で実装可能 |
| `plain` | 指定リゾルバ IP へ 53/UDP・TCP | 平文。53 番ポート遮断・横取り環境では使えない |

解決フロー（全モード共通）:

1. `hosts` 上書きを最優先で適用。
2. `localhost` / `*.localhost`: DNS を引かず 127.0.0.1 / ::1（ポリシー判定は §9.2 通り）。
3. A と AAAA を並行問い合わせ、CNAME を追跡。TTL キャッシュ（上限 `cacheTtlMaxSec` でクランプ、ネガティブキャッシュあり）。
4. 全 IP をポリシー検査（§9.2）し、検証済み IP へ pinning 接続。TLS の SNI・証明書検証は元ホスト名で行う。
5. 複数 IP は Happy Eyeballs 的に接続を競わせる。
6. DoH の AD ビット（DNSSEC 検証済み）を任意で要求できる設定を持つ。

制約・例外:

- `.local`（mDNS）は DoH/DoT では引けない。`allowLan` かつ `fallbackSystemForLocal` 時のみ system リゾルバへフォールバックする。
- 回避できるのは agent の上流 fetch の DNS のみ。ブラウザ側（Cloudflare ドメイン、STUN サーバーの名前解決）と agent のシグナリング WS 接続先の解決は各ランタイム任せで、ここでは制御しない。シグナリング先だけは Node/Python のカスタム lookup で同じリゾルバを通すことも可能（任意）。
- `fallback: "none"` が既定。回避が目的の設定で、黙って OS DNS に戻るのは事故になるため。

実装メモ:

- Node: `https.request` の Agent にカスタム `lookup`／`createConnection` を渡し、DoH クライアントの解決結果（検証済み IP）で接続する。
- Python: aiohttp のカスタム Resolver（`AbstractResolver`）で検証済み IP を返し、SNI・証明書検証は元ホスト名で行う。
- DNS wire format の生成・解析は両実装とも自前で小さく書く（A/AAAA/CNAME のみ）。

## 10. 実装順

1. Worker + DO（シグナリング、HMAC 認証、デモ中継＋制限）
2. ブラウザ側（親ページ、SW、ブリッジ、HTML 書き換え、注入フック）。デモ経路で先に成立させる
3. Node agent（werift）+ RTC 経路、http/https 中継、DNS（doh から）
4. Python agent（aiortc）、共通テストベクタ
5. WS 中継シム、Cookie jar 永続化、DNS dot/plain、硬化（レート制限、ログ）

## 11. 受け入れ条件

- 認証: 正しい3入力で接続成立。product key 誤り・nonce リプレイ・認証タイムアウトで遮断。agent secret 誤りでは roomId が一致せず `agent-offline`。
- 相互認証: DataChannel 上の proof 不一致で即切断。SDP フィンガープリント差し替えを検出。
- connect WS が30秒で切断された後も DataChannel 経由の閲覧が継続する。
- iframe 内の遷移・サブリソース・fetch・フォーム POST・WS が全て中継される。対象ページから直接外部へ出る通信がない（RTC 無効化含む）。
- ポリシー: 設定に応じた直接 IP / localhost / LAN / http の遮断。リダイレクト経由・DNS リバインディング（公開名がプライベート IP を返す）でも遮断。
- DNS: `mode: "doh"` で OS 既定 DNS へクエリが出ないこと（パケットキャプチャまたは遮断環境で確認）。`hosts` 上書き、`.local` 例外、DoH 障害時の fail-closed。
- デモ制限: 1MiB 打ち切り、1Mbps 実測、5分切断、再読み込みでの再有効化、IP 日次上限（再読み込みでリセットされないこと、IPv6 /64 集計、JST 00:00 リセット）。
- 大きな応答のストリーミングと背圧（クレジット制御）でメモリが膨れない。複数タブでリーダー以外が接続を奪わない。
- Node / Python 両 agent で同一テストベクタが通る。

## 12. 未決事項

- Safari での SW + MessageChannel ストリーミング可否（実機確認が必要）。
- werift で問題が出た場合の node-datachannel への切替判断。
