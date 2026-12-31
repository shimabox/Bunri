# Bunri Pocket プロトコル v1

この文書は、プロトコルのメジャーバージョン 1 に対する正式なサーバー契約です。`schemas/` 以下の JSON Schema ファイルは、機械可読な文書契約です。JSON は BOM なしの UTF-8 とし、Unicode コードポイント順で再帰的に並べ替え、不要な空白を含めず、末尾を1つの LF とします。ただし、JavaScript の列挙規則で整数 index と見なされるプロパティーキーは、ほかの文字列キーより先に数値順で列挙されます。たとえば `10`、`2`、`a` は `2`、`10`、`a` の順になります。配列の順序は維持します。producer は library の songs を `song_id` 順、instruments を `target` 順、stems を target、backing、left、right の順に並べ替えます。

バージョン文字列は `MAJOR.MINOR` 形式です。v1 実装はすべての `1.x` minor を受け入れ、read-modify-write の間、未知のフィールドを維持します。文書のアップグレードもダウングレードも行いません。未対応の major と不正な入力は区別します。

manifest の minor の履歴は次のとおりです。Worker は検証を minor に依存させず、`1.x` のどの文書にも同じ規則を適用します。

- `1.0`: 最初のバージョン
- `1.1`: instrument の任意フィールド `pan_split` と stem role `left` / `right` を追加する（「定位分割（L のみ / R のみ）」の節を参照）。これらを書く producer は manifest の `schema_version` を `"1.1"` にする

## R2 のキー配置

```text
_system/auth.json
_system/login_throttle.json
_system/reauth_throttle.json
library.json
tracks/<song-id>/manifest.json
tracks/<song-id>/original.mp3
tracks/<song-id>/<target>.mp3
tracks/<song-id>/<target>.backing.mp3
tracks/<song-id>/<target>.left.mp3
tracks/<song-id>/<target>.right.mp3
```

`song-id` は入力音声の SHA-1 の先頭12文字を小文字の16進数で表したもので、`^[0-9a-f]{12}$` に一致します。40文字の完全な digest は `source.digest` に保存します。`source.cache_key`、`song_id`、digest の prefix は一致しなければなりません。既存の song ID に対して完全な digest が異なる場合、クライアントは処理を停止しなければなりません。

target は `^[a-z][a-z0-9_]{0,31}$` に一致します。予約済み target は次のとおりです。

- `original`

asset path は basename のみです。`/`、`\`、`..` を含めることはできず、その役割に応じて `original.mp3`、`<target>.mp3`（target）、`<target>.backing.mp3`（backing）、`<target>.left.mp3`（left）、`<target>.right.mp3`（right）のいずれかと正確に一致しなければなりません。media key の許可リストは `original.mp3` と `^([a-z][a-z0-9_]{0,31})(\.(?:backing|left|right))?\.mp3$` です。target は `.` を含まないため、basename の最初の `.` で target と suffix が一意に分かれ、`left.mp3` や `left.left.mp3` は target `left` の asset として扱います。`original.left.mp3` のような予約済み target、大文字、`.MP3`、`guitar.left.backing.mp3` のような二重 suffix は拒否します。WAV、cache data、source file、upload input、player HTML は保存しません。`_system/` は予約済みで、upload route から書き込むことはできません。汎用 object PUT route はありません。

## 文書

manifest と library の形式は、`schemas/manifest-v1.schema.json` と `schemas/library-v1.schema.json` で定義します。既知の要件には次が含まれます。

- media asset は `audio/mpeg`、正の byte count、64文字の小文字 SHA-256 を使用する
- timestamp は末尾が `Z` の RFC3339 UTC 文字列とする
- manifest の instrument は `target` stem と `backing` stem を正確に1つずつ持つ。stems は2個、または `left` と `right` を1つずつ加えた4個とする
- `left` / `right` stem を持てるのは instrument の `pan_split` が `"left_right"` のときだけとする
- `pan_split` は省略可能で、存在する場合は `"left_right"` か `"single"` とする
- instrument target、manifest target、library song ID は、それぞれを含む配列内で一意とする
- library の manifest path は正確に `tracks/<song-id>/manifest.json` とする
- `original` は asset object または `null` とする
- top-level と nested の未知のフィールドを受け入れて維持する

Worker は入力を parse してバージョンを分類し、既知のフィールドとフィールド間の整合性を検証した後、安定化した JSON を保存します。manifest の upload によって library が自動更新されることはありません。クライアントは audio、manifest、library の順に upload します。read-modify-write の結果が変わらない場合、クライアントは `updated_at` を変更せず、その書き込みを省略します。

JSON Schema はフィールド単位の規則を表します。instrument の `target` と stem の `path` の対応、`source` の identity、配列内の一意性などのフィールド間の規則は Worker だけが検証します。stem role の値、stems の個数、`left` と `right` の対、role の重複禁止、`pan_split` の値、`left` / `right` と `pan_split` の関係は、JSON Schema と Worker の両方で同じ判定になります。

### 定位分割（L のみ / R のみ）

Bunri は分離した楽器 stem を定位（ステレオの左右位置）で2つに分けた「L のみ / R のみ」トラックを作ることがあります。L と R を足すと楽器 stem に戻ります。定位が2か所に分かれた曲でだけ作られ、判定結果は instrument の `pan_split` として運びます。

```json
{
  "target": "guitar",
  "label": "ギター",
  "pan_split": "left_right",
  "stems": [
    { "role": "target",  "path": "guitar.mp3",         "content_type": "audio/mpeg", "bytes": 1, "sha256": "…" },
    { "role": "backing", "path": "guitar.backing.mp3", "content_type": "audio/mpeg", "bytes": 1, "sha256": "…" },
    { "role": "left",    "path": "guitar.left.mp3",    "content_type": "audio/mpeg", "bytes": 1, "sha256": "…" },
    { "role": "right",   "path": "guitar.right.mp3",   "content_type": "audio/mpeg", "bytes": 1, "sha256": "…" }
  ]
}
```

| instrument の状態 | 意味 | PWA の表示 |
|---|---|---|
| `left` と `right` stem がある（`pan_split` は必ず `"left_right"`） | L/R を再生できる | 「L のみ」「R のみ」を選択できる |
| `pan_split: "left_right"` で `left` / `right` stem がない | 定位は分かれているが L/R が送られていない | 押せない「L のみ」「R のみ」と「L のみ / R のみは Bunri Pocket へ送られていません。Bunri で再同期すると使えます。」 |
| `pan_split: "single"`（stems は2個） | 定位が分かれていない | 押せない「L のみ」「R のみ」と「L/R に分かれていない曲です」 |
| `pan_split` なし | 判定情報がない（従来の曲） | L/R の UI を出さない |

`pan_split` が無い、または `"single"` の instrument に `left` / `right` stem があれば 422 `INVALID_DOCUMENT` です。`left` / `right` の片方だけ、role の重複、3個や5個以上の stems、`pan_split` の未知の値も 422 です。PWA も読み込んだ manifest をこれと同じ規則で確かめ、矛盾する instrument があればトラックを表示せず、不正な文書としてエラーを表示します。library の文書と曲一覧は定位分割の情報を持たず、変更しません。

L/R の media は、ほかの media と同じ `HEAD, PUT /api/v1/upload/media/:songId/:asset` で upload し、`GET, HEAD /api/v1/media/:songId/:asset` で配信し、`DELETE /api/v1/tracks/:songId` の prefix cleanup で削除します。宣言長の検証、422 で既存 object を変えない保証、ETag・Range・キャッシュの規則は同じです。

既知の限界として、再 sync で `pan_split` が `"left_right"` から `"single"` に変わった場合や、L/R を送らない再 sync で manifest から `left` / `right` stem が消えた場合も、`<target>.left.mp3` / `<target>.right.mp3` は R2 に残ります。楽器を減らした場合と同じ既存の挙動で、upload 側に個別 media の削除 route はありません。曲を `DELETE /api/v1/tracks/:songId` で削除して再 sync すれば収束します。

L/R を同期した後に Bunri Pocket を 0.2.x へ戻すと、4個の stems を持つ manifest は古い Worker の読み取り時の検証で 422 になり、PWA でその曲を開けません。復旧するには 0.3.0 以降へ再度更新するか、Bunri から曲を削除して再 sync します。

## 認証

`_system/auth.json` は KDF parameter、pepper を適用した password MAC、upload token hash、正の safe integer である session generation、`setup_complete: true` を含みます。初回 Web セットアップは session generation を 2^32 以上 2^32 + 2^48 未満の乱数から始めるため、auth を消して作り直すと、作り直す前に発行した cookie は generation 不一致で拒否されます。Worker はこれを生成も修復もしません。認証設定が存在しない、破損している、未完成、未対応、または session generation が `Number.MAX_SAFE_INTEGER` に達して更新できない場合は fail closed とします。上限到達時は値を変更せず、認証セットアップによる手動復旧が必要です。R2 access failure は不正な設定とは分けて報告します。

password derivation は、600,000 iterations、32-byte result の PBKDF2-HMAC-SHA256 です。salt は16 random byte 以上です。ブラウザは `{ "derived_key": "base64url" }` だけを送信します。保存する password verifier は、32 byte 以上の secret `PASSWORD_PEPPER` を使用した HMAC-SHA256 です。upload token は32 random byte 以上で、保存する verifier は UTF-8 token string の SHA-256 です。base64url は padding を含めず、不正な alphabet または length を拒否します。

`GET /api/v1/auth/params` は、password の導出に使う公開の parameter を返します。cookie、Origin、Bearer は評価しません。応答は 200、`Content-Type: application/json; charset=utf-8`、`Cache-Control: no-store` で、本文は次の形です。

```json
{"schema_version":1,"kdf":{"name":"PBKDF2-HMAC-SHA256","iterations":600000,"salt":"AAECAwQFBgcICQoLDA0ODw","dk_len":32}}
```

`schema_version` は数値の `1` です。`kdf` には `_system/auth.json` の `kdf` をそのまま返し、`salt` は padding なしの base64url です。password の再設定または変更が成功した後は、その要求で受け取った `salt` を返します。再設定の応答を受け取れなかった client は、この `salt` を自分が送った値と比べて、再設定が反映されたかを確かめられます。auth が存在しない、破損、未完成、未対応の場合は 503 `AUTH_UNAVAILABLE`、R2 の読み取り失敗は 503 `STORAGE_UNAVAILABLE` です。

session cookie は `bp_session=v1.<payload-base64url>.<signature-base64url>` です。payload には整数の `generation`、`issued_at`、`expires_at` を含めます。signature は `SESSION_HMAC_KEY` を使用し、ASCII の `v1.<payload-base64url>` に対して計算した HMAC-SHA256 です。session は2,592,000秒間有効です。未来に発行された、期限切れ、長すぎる、不正な形式、不正な署名、generation 不一致の cookie は拒否して消去します。Cookie 属性は `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=2592000` です。

### 初回 Web セットアップ

初回セットアップは `_system/auth.json` が完全に不在の場合だけ利用できます。完成済み auth がある場合、`GET /api/v1/setup/status`、`POST /api/v1/setup/authorize`、`POST /api/v1/setup/complete` は、setup token、Cookie、Secret を評価する前にすべて404 `NOT_FOUND` を返し、`bp_setup` Cookie を消去します。JSON の破損、未対応 schema、`setup_complete` が `true` でない auth は503 `AUTH_UNAVAILABLE`、R2 の読み取り失敗は503 `STORAGE_UNAVAILABLE` とし、未セットアップとは扱いません。`setup_complete:false` の中間状態は保存しません。

`GET /api/v1/setup/status` は auth が不在の場合だけ `{"schema_version":1,"state":"required"}` を返します。すべての応答は `Cache-Control: no-store` です。PWA はこの応答のときだけセットアップ画面を開き、404なら通常の起動フロー、503ならエラー画面へ進みます。

生の setup token は32 random bytesの padding なし base64url で、正確に43文字です。`SETUP_TOKEN_HASH` は、UTF-8 の `bunri-pocket/setup-token/v1\0` と decode 済み token bytes を連結した値の SHA-256を padding なし base64url にした verifier です。Worker は token を厳密に decode して verifier を定数時間比較します。形式不正と値不正はともに401 `INVALID_CREDENTIALS` とし、生 token はR2、ログ、URL、Cookie、レスポンスへ残しません。setup token の漏洩は初回セットアップの所有権漏洩と同義です。

`POST /api/v1/setup/authorize` は同一 origin の `Origin`、`application/json`、正の10進数 `Content-Length` を要求し、4096 byteを上限として正確に `{"setup_token":"..."}` だけを受け取ります。成功時に16 random byteの saltを生成し、固定の PBKDF2 parameter と `bp_setup=v1.<payload-base64url>.<signature-base64url>` Cookieを返します。payload は `purpose: "setup"`、整数の発行時刻と期限、saltを含み、token と verifier は含みません。署名は `SESSION_HMAC_KEY` による HMAC-SHA256、有効期間は600秒です。Cookie 属性は `HttpOnly; Secure; SameSite=Strict; Path=/api/v1/setup; Max-Age=600` とし、通常の `bp_session` と名前、purpose、有効期限を分離します。

`POST /api/v1/setup/complete` は同一 origin の `Origin`、有効な `bp_setup`、同じ bounded JSON 契約を要求し、正確に `{"derived_key":"<32-byte-base64url>"}` だけを受け取ります。Worker は独立した32-byteの `PASSWORD_PEPPER` と `SESSION_HMAC_KEY` を検証し、upload tokenを生成して、既存 auth v1 schemaどおりの完成形を `_system/auth.json` へ create-if-absent で書きます。条件付き作成が成功した場合だけ upload tokenを一度返し、通常 session Cookieを発行して setup Cookieを消去します。競合の敗者には upload tokenを返しません。無条件 PUT、既存 auth の上書き、存在確認後の無条件 PUTへのフォールバックは禁止します。

Web setup は auth 不在確認後、`_system/login_throttle.json` が不在なら正規初期値を create-if-absent で作り、作成結果にかかわらず正本を再読込してCASへ進みます。この login の状態が欠損しているときに Worker が作成できるのは setup routeだけであり、通常ログインの欠損時 fail closed は維持します。もう1つの状態 `_system/reauth_throttle.json` は setup では作らず、cookie を確かめた後の試行の予約が作ります（「ログインの流量制御」を参照）。`authorize` は login と同じ固定 logical key の `LOGIN_RATE_LIMITER` と同じ R2 CAS throttleを共有し、成功時の reset commit後にだけ setup Cookieを発行します。第三者が失敗を続ける間、正当な所有者の `authorize` も通りません。失敗が止まれば、最大60秒で元に戻ります。256-bit setup tokenを主防御とし、これを許容します。

login、logout、全端末 logout、upload token 再発行、閲覧パスワードの変更には、request URL の origin と正確に一致する `Origin` が必要です。upload method、曲削除、閲覧パスワードの再設定では CLI client のために Origin の欠落を許可しますが、指定された cross-origin value は拒否します。CORS は有効にしません。Cookie と Bearer の権限を組み合わせることはありません。Cookie は read と security operation、Bearer token は upload、曲削除、閲覧パスワードの再設定に使用します。非ブラウザクライアントには、運用時に識別できる `User-Agent` の送信を推奨しますが、これは必須要件ではありません。ブラウザ PWA は `User-Agent` を任意設定せず、ブラウザが送信する値を使用します。

0.4.0 から、upload token を持つ者は閲覧パスワードを決め直せます。これは upload token の権限の拡大です。閲覧パスワードを忘れた所有者が曲と upload token を残したまま復旧できることを優先した設計上の選択であり、upload token は閲覧パスワードと同等の秘密として扱います。upload token が漏洩した場合の対処は変わらず、PWA の設定画面から token を再発行すると、旧 token の upload、曲削除、閲覧パスワードの再設定の権限がすべて直ちに無効になります。

### 閲覧パスワードの再設定（Bunri から）

`POST /api/v1/password/reset` は、所有者の Bunri クライアントが upload token で認証し、閲覧パスワードだけを決め直す操作です。曲、library、upload token は変えず、成功するたびに発行済みの cookie をすべて無効にします。Worker は平文の password を受け取らず、公開 parameter と derived key だけを受け取ります。

要求は次のとおりです。

- `Authorization: Bearer <upload token>`。判定は upload route と同じ形式検査、SHA-256、定数時間比較です。Cookie は評価せず、応答で `Set-Cookie` も返しません。
- `Origin` は欠落を許可し、request URL の origin と一致しない値は拒否します。
- `Content-Type: application/json` と、4096 以下の正の10進数 `Content-Length`。
- 本文は次の JSON object です。top-level は `kdf` と `derived_key` の2キーだけ、`kdf` は `name`、`iterations`、`salt`、`dk_len` の4キーだけを含みます。

```json
{
  "kdf": { "name": "PBKDF2-HMAC-SHA256", "iterations": 600000, "salt": "EBESExQVFhcYGRobHB0eHw", "dk_len": 32 },
  "derived_key": "ZDdrEqwT6KETy2izxW2uK25FVChkKDdx38yVDdttiOI"
}
```

この例は `fixtures/auth-v1/vectors.json` の2件目（`ascii-password-reset-new-salt`）から組み立てた値です。`kdf.salt` はクライアントが生成した 16 byte、`derived_key` はその salt で導出した 32 byte で、どちらも padding なしの base64url です。`kdf.name`、`kdf.iterations`、`kdf.dk_len` は、クライアントが導出に使った値を Worker が固定値と照合するために送ります。

成功時は body のない 204 と `Cache-Control: no-store` を返します。1往復で完了し、チャレンジの取得はありません。

Worker は次の順に検証し、最初に該当した応答を返します。

1. POST 以外の method は 405 `METHOD_NOT_ALLOWED` と `Allow: POST`
2. `_system/auth.json` が存在しない、または破損・未完成・未対応なら 503 `AUTH_UNAVAILABLE`、R2 の読み取り失敗は 503 `STORAGE_UNAVAILABLE`。再設定は auth を作成も修復もしません
3. 一致しない `Origin` は 403 `ORIGIN_MISMATCH`
4. Bearer の欠落、形式不正、不一致は 401 `UNAUTHENTICATED`
5. `Content-Type` が正確に `application/json` でなければ 415 `UNSUPPORTED_MEDIA_TYPE`。`Content-Length` の欠落は 411 `LENGTH_REQUIRED`、不正または正でない値は 400 `BAD_REQUEST`、4096 を超える宣言は body を読まずに 413 `PAYLOAD_TOO_LARGE`。実際の body が 4096 byte を超える場合も 413、実際の長さが宣言と一致しない場合は長くても短くても 400
6. JSON として parse できない、キーに過不足がある、値の型が異なる場合は 400 `BAD_REQUEST`
7. `kdf.name`、`kdf.iterations`、`kdf.dk_len` のいずれかが固定値（`PBKDF2-HMAC-SHA256`、600000、32）と一致しなければ 422 `UNSUPPORTED_KDF`
8. `kdf.salt` が正準な base64url の 16 byte でない、または `derived_key` が正準な base64url の 32 byte でなければ 400 `BAD_REQUEST`
9. `PASSWORD_PEPPER` を 32 byte に decode できなければ 503 `AUTH_UNAVAILABLE`
10. session generation が `Number.MAX_SAFE_INTEGER` に達していれば 503 `AUTH_UNAVAILABLE`
11. CAS の再評価が上限に達した場合と R2 の書き込み失敗は 503 `STORAGE_UNAVAILABLE`

5 は初回 Web セットアップと同じ bounded JSON 契約です。login と upload token 再発行は実際の長さと宣言の一致を検査しないため、この点が異なります。422 `UNSUPPORTED_KDF` は「本文の形が不正」と「クライアントの KDF parameter が古い」を区別するための code で、クライアントは利用者へクライアント自身の更新を案内できます。

成功時に `_system/auth.json` で変わるのは次の3つだけです。

- `kdf.salt`: 要求の salt
- `password_mac.digest`: `PASSWORD_PEPPER` を鍵とし、decode 済みの derived key に対して計算した HMAC-SHA256
- `session_generation`: 現在の値 + 1

`schema_version`、`kdf.name`、`kdf.iterations`、`kdf.dk_len`、`password_mac.algorithm`、`upload_token_hash`、`setup_complete`、top-level と nested の未知 field は保持します。書き込みは取得時の raw ETag を条件とする conditional put だけで行い、競合時は最新の auth を読み直して最大8回再評価します。再評価のたびに、その auth の `upload_token_hash` に対して Bearer を判定し直すため、再設定と並行して upload token の再発行が成功した場合、失効した token による書き込みは行わず 401 を返します。`session_generation` は毎回最新の値から計算するので、並行する全端末 logout と競合しても二重には加算しません。generation 上限、pepper 不正、storage 障害、retry 上限では auth を変えずに 503 を返し、無条件 put と部分的な書き込みは行いません。

成功後は次が成り立ちます。

- 再設定前に発行したすべての cookie は、generation 不一致によりすべての endpoint で 401 になります
- 以前の password の derived key では login できず、新しい password の derived key で login できます
- `GET /api/v1/auth/params` は新しい `salt` を返します。login するクライアントは、login のたびに parameter を取得し直して導出します。以前の `salt` を保存して使い回してはいけません
- 同じ upload token で capabilities、upload、曲削除を続けられます。`library.json` と `tracks/` は変わりません

Bearer token、derived key、要求本文は、ログ、応答、R2 へ出しません。R2 に残るのは `password_mac.digest` だけです。derived key の buffer は MAC の計算後にゼロで上書きします。

この route は password を推測する経路ではないため、流量制御のどちらの枠にも参加しません。2つの状態（`_system/login_throttle.json` と `_system/reauth_throttle.json`）も、`LOGIN_RATE_LIMITER` の2つの鍵（`api-v1-session` と `api-v1-reauth`）も読まず、書き換えません。

クライアント（Bunri）は次の手順で実行します。

1. `GET /api/v1/upload/capabilities` の `features.password_reset === true` を確認します。無ければ中止し、Bunri Pocket を 0.4.0 以降へ更新するよう案内します
2. 新しいパスワードを2回入力させ、12 Unicode コードポイント以上であることをクライアントが検査します。Worker は平文を受け取らないため、長さを検査できません
3. 入力文字列を Unicode 正規化せず、そのまま UTF-8 にします。ブラウザの `TextEncoder` と同じ扱いです
4. salt として暗号学的乱数の 16 byte を生成し、padding なしの base64url にします。`GET /api/v1/auth/params` が返す現在の `salt` は使い回しません。`name`、`iterations`、`dk_len` は同じ endpoint の値と突き合わせて構いません
5. derived key を PBKDF2-HMAC-SHA256（password、salt、600000 iterations、32 byte）で導出し、padding なしの base64url にします。Worker の decode は正準形だけを受け付けるため、末尾の余り bit が 0 でない文字列は 400 になります
6. Bearer を付けて POST します。204 なら、全端末が logout されたので新しいパスワードで入り直すよう案内します
7. 401 は upload token が無効（再発行済みなど）、404 は Bunri Pocket が 0.3.x 以前、422 `UNSUPPORTED_KDF` はクライアントが古い、403 は Origin の設定不備を表します。503 は時間を置いて再試行します
8. パスワードと derived key をログへ出さず、使用後にできる限り破棄します

`fixtures/auth-v1/vectors.json` の `vectors` は、公開テスト用の password、salt、derived key、pepper、password MAC の組です。1件目は fixture の login 用、2件目は再設定用で、別の password と別の salt から導出しています。クライアントは2件目の password と salt から同じ derived key を導出できることを確かめられます。これらは公開値であり、本番では使用しません。

### 閲覧パスワードの変更（PWA から）

`POST /api/v1/password/change` は、login 中の所有者が PWA の設定画面から、今の password を確認したうえで閲覧パスワードを置き換える操作です。再設定が upload token だけで認証し、今の password を知らなくても実行できるのに対して、変更は有効な cookie に加えて今の password の証明を要求し、その証明は login とは別に、cookie を確かめた後の証明の枠で数えます（「ログインの流量制御」を参照）。曲、library、upload token は変えません。成功すると発行済みの cookie をすべて無効にし、要求した端末にだけ新しい cookie を返すので、ほかの端末だけが logout されます。Worker は平文の password を受け取らず、今の password と新しい password の derived key、公開 parameter だけを受け取ります。

要求は次のとおりです。

- 有効な `bp_session` cookie。Bearer は評価しません。
- request URL の origin と正確に一致する `Origin`。欠落も拒否します。
- `Content-Type: application/json` と、4096 以下の正の10進数 `Content-Length`。
- 本文は次の JSON object です。top-level は `current_derived_key`、`kdf`、`derived_key` の3キーだけ、`kdf` は `name`、`iterations`、`salt`、`dk_len` の4キーだけを含みます。

```json
{
  "current_derived_key": "amWJtD1HdCn6v6NI81RE6WC_ysbPDCbdF5mMBCbC-Ts",
  "kdf": { "name": "PBKDF2-HMAC-SHA256", "iterations": 600000, "salt": "EBESExQVFhcYGRobHB0eHw", "dk_len": 32 },
  "derived_key": "ZDdrEqwT6KETy2izxW2uK25FVChkKDdx38yVDdttiOI"
}
```

この例は `fixtures/auth-v1/vectors.json` の1件目を今の password、2件目を新しい password として組み立てた値です。`current_derived_key` は、`GET /api/v1/auth/params` が返す今の `salt` で今の password から導出した 32 byte です。`kdf.salt` はブラウザが生成した新しい 16 byte、`derived_key` はその salt で新しい password から導出した 32 byte です。いずれも padding なしの base64url です。`kdf` と `derived_key` の形と検証は再設定と同じです。今の password の証明と新しい値の登録は同じ要求で受け取り、証明だけを先に済ませた状態を Worker は持ちません。

成功時は body のない 204 と `Cache-Control: no-store` を返し、新しい session generation で作った `bp_session` を `Set-Cookie` で返します。Cookie 属性は login と同じ `HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=2592000` で、有効期間は発行時点から数えます。

Worker は次の順に検証し、最初に該当した応答を返します。

1. POST 以外の method は 405 `METHOD_NOT_ALLOWED` と `Allow: POST`
2. `Origin` の欠落または不一致は 403 `ORIGIN_MISMATCH`
3. `_system/auth.json` が存在しない、または破損・未完成・未対応なら 503 `AUTH_UNAVAILABLE`、R2 の読み取り失敗は 503 `STORAGE_UNAVAILABLE`。変更は auth を作成も修復もしません
4. cookie の欠落、不正、generation 不一致は 401 `UNAUTHENTICATED` と、`bp_session` を消去する `Set-Cookie`
5. `LOGIN_RATE_LIMITER` が鍵 `api-v1-reauth` を拒否すれば 429 `RATE_LIMITED` と `Retry-After: 10`。binding error は secret を含めずに記録して続行します
6. `Content-Type` が正確に `application/json` でなければ 415 `UNSUPPORTED_MEDIA_TYPE`。`Content-Length` の欠落は 411 `LENGTH_REQUIRED`、不正または正でない値は 400 `BAD_REQUEST`、4096 を超える宣言は body を読まずに 413 `PAYLOAD_TOO_LARGE`
7. `_system/reauth_throttle.json` を読みます。読み取り失敗と、破損した状態は 503 `STORAGE_UNAVAILABLE`。無ければ初期値とみなし、ここでは作りません。12 の予約の書き込みが create-if-absent で作ります。待機中なら、認証情報を比較せずに 429 `LOGIN_THROTTLED` と整数の `Retry-After`
8. 実際の body が 4096 byte を超える場合は 413 `PAYLOAD_TOO_LARGE`。実際の長さが宣言と一致しない、JSON として parse できない、キーに過不足がある、値の型が異なる場合は 400 `BAD_REQUEST`
9. `kdf.name`、`kdf.iterations`、`kdf.dk_len` のいずれかが固定値（`PBKDF2-HMAC-SHA256`、600000、32）と一致しなければ 422 `UNSUPPORTED_KDF`
10. `kdf.salt` が正準な base64url の 16 byte でない、または `derived_key` か `current_derived_key` が正準な base64url の 32 byte でなければ 400 `BAD_REQUEST`
11. `PASSWORD_PEPPER` を 32 byte に decode できなければ 503 `AUTH_UNAVAILABLE`。試行を予約する前に検査するため、設定の不備で backoff は進みません
12. `_system/reauth_throttle.json` に試行を予約します。状態が無ければ、この書き込みが作成を兼ねます。同じ ETag に対する予約競合と、同時の作成の敗者は 429 `LOGIN_THROTTLED`、R2 の失敗は 503 `STORAGE_UNAVAILABLE`
13. `current_derived_key` に pepper の HMAC-SHA256 を適用し、`password_mac.digest` と定数時間比較して、結果を一度だけ commit します。commit の競合は 503 `STORAGE_UNAVAILABLE`、不一致は 401 `INVALID_CREDENTIALS` です。この 401 は cookie を消去せず、auth を変えません
14. 新しい `derived_key` から password MAC を計算します
15. conditional put で auth を更新します。再評価のたびに cookie と今の password の MAC を確かめ直し、通らなければ書き込まずに 401 を返します。session generation が `Number.MAX_SAFE_INTEGER` に達していれば 503 `AUTH_UNAVAILABLE`、CAS の再評価が上限に達した場合と R2 の書き込み失敗は 503 `STORAGE_UNAVAILABLE`
16. 204 と新しい `bp_session`

5 から 7 と、12 から 13 は、upload token 再発行の password 証明と同じ処理で、同じ枠を使います。login は同じ手順を別の枠で行い、状態が無ければ fail closed にします。8 は再設定と同じく、実際の長さと宣言の一致まで検査します。`SESSION_HMAC_KEY` を decode できない場合は、ほかの cookie 認証の route と同じく 4 の検証が通らず 401 `UNAUTHENTICATED` になります。

成功時に `_system/auth.json` で変わるのは、再設定と同じ次の3つだけです。

- `kdf.salt`: 要求の salt
- `password_mac.digest`: `PASSWORD_PEPPER` を鍵とし、decode 済みの新しい derived key に対して計算した HMAC-SHA256
- `session_generation`: 現在の値 + 1

`schema_version`、`kdf.name`、`kdf.iterations`、`kdf.dk_len`、`password_mac.algorithm`、`upload_token_hash`、`setup_complete`、top-level と nested の未知 field は保持します。書き込みは取得時の raw ETag を条件とする conditional put だけで行い、競合時は最新の auth を読み直して最大8回再評価します。再評価のたびに、その auth に対して次の2つを確かめ直します。

1. 要求の cookie が、その auth の `session_generation` で有効であること。無効なら書き込まず、401 `UNAUTHENTICATED` と cookie の消去を返します
2. 13 で計算した今の password の MAC が、その auth の `password_mac.digest` と一致すること。一致しなければ書き込まず、401 `INVALID_CREDENTIALS` を返します

2 は、すでに通った同じ derived key の比較であり、新しい推測ではないため、throttle には書き込みません。この確かめ直しにより、競合時は次のようになります。

- 並行する upload token 再発行: 読み直した auth の `upload_token_hash` を保持して書き込み、204 を返します
- 並行する全端末 logout: generation が進んで cookie が無効になるため 401 を返し、auth を変えません。`session_generation` は毎回最新の値から計算するので二重には加算しません
- 並行する再設定: generation が進むため 401 を返します。generation が同じでも password MAC が変わっていれば 401 を返します。以前の password の証明で、新しい password を上書きすることはありません
- 別の端末からの並行する変更: 先に書き込めた要求が generation を進め、後の要求は 401 になります
- auth の書き込み後に新しい cookie を作れなかった場合: 書き込みは済んでいるため 204 を返し、`Set-Cookie` は cookie の消去にします。クライアントは 204 を成功として扱います。次の認証 API が 401 になり、新しい password で login し直せます

generation 上限、pepper 不正、storage 障害、retry 上限では auth を変えずに 503 を返し、無条件 put と部分的な書き込みは行いません。

成功後は次が成り立ちます。

- 変更前に発行したすべての cookie（要求に使った cookie を含む）は、generation 不一致により、cookie 認証を要する endpoint（library、manifest、media の読み取り、version、logout、全端末 logout、upload token 再発行、閲覧パスワードの変更）で 401 になります。要求した端末は、応答で受け取った新しい cookie で login を保ちます
- cookie を評価しない endpoint（`GET /api/v1/auth/params`、login、初回 Web セットアップ、Bearer 認証の upload、曲削除、再設定）の契約は変わりません
- 以前の password の derived key では login できず、新しい password の derived key で login できます
- `GET /api/v1/auth/params` は新しい `salt` を返します
- 同じ upload token で capabilities、upload、曲削除、再設定を続けられます。`library.json` と `tracks/` は変わりません

応答が失われた場合、以前の cookie は無効になっているので、次の認証 API が 401 になります。クライアントは、通信の失敗や 503 のあとで認証 API が 401 を返したら、変更が完了している可能性があるものとして、新しい password での login を案内できます。

derived key、要求本文は、ログ、応答、R2 へ出しません。応答には salt と password MAC も含めません。R2 に残るのは `kdf.salt` と `password_mac.digest` だけです。2つの derived key の buffer は MAC の計算後に、今の password の MAC は書き込みの終了後に、ゼロで上書きします。ブラウザは平文の password と derived key を storage へ保存しません。12 Unicode コードポイント以上という長さの検査は、平文を持つブラウザだけが行います。

## ログインの流量制御

password 証明と setup token の試行は、2つの枠に分けて数えます。cookie を持たない者の失敗が、login 済みの所有者の操作を止めないようにするためです。

| 枠 | 対象の route | R2 の状態 | `LOGIN_RATE_LIMITER` の鍵 | 状態が無いとき |
|---|---|---|---|---|
| login | `POST /api/v1/session`、`POST /api/v1/setup/authorize` | `_system/login_throttle.json` | `api-v1-session` | 503 `STORAGE_UNAVAILABLE`。作れるのは setup だけ |
| 再認証 | `POST /api/v1/upload-token/rotate`、`POST /api/v1/password/change` | `_system/reauth_throttle.json` | `api-v1-reauth` | 初期値とみなし、試行の予約が create-if-absent で作る |

再認証の枠の状態と鍵に触れるのは、`Origin` の検査と cookie の検証を通った要求だけです。通らない要求は、状態を読まず、書かず、作らず、`api-v1-reauth` の鍵で binding を呼びません。

どちらの状態も `version`、`failures`、`not_before`、`updated_at` を含みます。login の状態は setup が事前に作成します。再認証の状態は setup も利用者も作らず、最初の upload token 再発行か閲覧パスワードの変更のときに、Worker が作ります。0.7.2 以前から使っている設置にはこの object が無く、それが正常です。待機の判定では読むだけで、比較の前の予約が作成を兼ねるため、本文の形が不正な要求が状態を作ることはありません。同時の作成に負けた要求は、予約競合の敗者と同じに扱います。どちらの枠でも、状態が破損している、またはアクセス不能な場合は 503 `STORAGE_UNAVAILABLE` の fail closed とし、上書きも修復もしません。

2つの枠は同じ規則で数えます。失敗した試行には、1、2、4、8、16、32、60秒の backoff を使用し、上限を60秒とします。15分間操作がない場合、履歴をリセットします。待機中は認証情報を比較しません。待機判定を通過した要求は、認証情報を比較する前に、取得した raw ETag を正確な CAS condition として `not_before` を次の backoff まで進めて試行を予約します。同じ ETag に対する予約競合の敗者は認証情報を比較せず、429 `LOGIN_THROTTLED` を返します。予約後に評価した失敗または成功は、予約で得た新しい raw ETag を条件として一度だけ commit し、競合時は再試行せず 503 `STORAGE_UNAVAILABLE` として fail closed にします。予約と commit の各書き込みでは、`updated_at` を現在時刻と直前状態の `updated_at` + 1ミリ秒の大きい方にして、状態遷移ごとに厳密に増加させます。成功時は reset の commit 後にだけ、cookie の発行、token の再発行、password の変更へ進みます。

1つの枠で認証情報を比較できる回数は、失敗だけが続く場合、最初の31秒に6回、その後は60秒に1回で、1日に最大1,445回です。15分のリセットを使っても、これより増えません。この回数は、結果が返る試行の上限です。予約した後の commit の書き込みに失敗した試行は、失敗数には加わりませんが、認証情報が正しくても誤っていても同じ 503 `STORAGE_UNAVAILABLE` になり、比較の結果を返しません。cookie を持たない者が使えるのは login の枠だけです。有効な cookie を持つ者は2つの枠を使えるため、1日に最大2,890回になります。upload token 再発行と閲覧パスワードの変更は同じ枠を共有するので、この2つの間で route を替えても試行は増えません。所有者の認証が成功すると、その枠の失敗数は0に戻ります。

どちらの枠も、送信元ごとではなく全体で1つの状態を持ちます。比較の回数を全体で縛ることを優先した結果として、次の制約が残ります。

- URL を知る第三者が失敗を続ける間、cookie を持たない端末からは login できません。新しい端末、cookie の期限が切れた端末、全端末 logout・閲覧パスワードの変更・再設定の後に login し直す端末が当たります
- その間も、login 済みの端末での閲覧、その端末からの upload token 再発行・閲覧パスワードの変更・全端末 logout、Bearer 認証の upload・曲削除・再設定は使えます。ただし、全端末 logout か再設定をすると、所有者の端末も login し直せなくなります
- 有効な cookie を持つ者が失敗を続けると、再認証の枠も待機になります。全端末 logout か再設定でその cookie を無効にできますが、所有者の端末も login し直す必要があります
- 失敗が止まれば、最大60秒で元に戻ります

`LOGIN_RATE_LIMITER` binding は、鍵ごとに10秒あたり20 request という外側の緩い防御を提供します。これは security state ではありません。binding error は secret を含めずに記録し、R2 CAS の処理を続行します。

閲覧パスワードの再設定は password 証明を行わないため、どちらの枠の状態にも binding にも参加しません。待機中でも再設定は成功し、2つの状態は変わりません。そのため、再設定の直前に login が失敗していた場合、login の枠の backoff（最大60秒）は再設定後も残り、待機が明けるまで新しい password での login も 429 `LOGIN_THROTTLED` になります。

## API

静的ファイル（PWA の画面）の応答には `Strict-Transport-Security: max-age=31536000` を付けます。`includeSubDomains` と `preload` は付けません。API の応答には付けず、Worker は要求の scheme を検査しません。

prefix は `/api/v1/` です。未知の route は 404 を返します。既知の route に対する未対応 method は 405 と `Allow` を返します。JSON response は、private read response を除き、`Content-Type: application/json; charset=utf-8` と `Cache-Control: no-store` を使用します。error は次の形式です。

```json
{
  "error": {
    "code": "STABLE_MACHINE_CODE",
    "message": "安全で短い説明",
    "supported_schema_major": 1
  }
}
```

`supported_schema_major` は compatibility response と capabilities にだけ含めます。416 response には body も envelope もありません。

| ステータス | コード | 条件 |
|---:|---|---|
| 400 | `BAD_REQUEST` | JSON parse error、不正な Content-Length、相互排他的な header など、header または body が不正 |
| 400 | `INVALID_OBJECT_PATH` | song ID、asset、target、予約済み target、予約領域、または非正規 basename が不正 |
| 401 | `UNAUTHENTICATED` | route credential の欠落または不正、session の期限切れ、generation の不一致 |
| 401 | `INVALID_CREDENTIALS` | login または再認証の derived key の不一致 |
| 403 | `ORIGIN_MISMATCH` | 必須 Origin の欠落または origin の不一致 |
| 404 | `NOT_FOUND` | 未知の route または object の欠落 |
| 405 | `METHOD_NOT_ALLOWED` | 既知の route に対する未対応 method |
| 409 | `UNSUPPORTED_SCHEMA_MAJOR` | 文書の major が未対応。`supported_schema_major: 1` を含む |
| 411 | `LENGTH_REQUIRED` | login、token 再発行、閲覧パスワードの再設定、閲覧パスワードの変更、または upload の Content-Length が欠落 |
| 412 | `PRECONDITION_FAILED` | conditional update の競合、condition 同士の競合、または存在状態と condition の矛盾 |
| 413 | `PAYLOAD_TOO_LARGE` | login、token 再発行、閲覧パスワードの再設定、閲覧パスワードの変更、JSON、または media body が上限を超過 |
| 415 | `UNSUPPORTED_MEDIA_TYPE` | Content-Type が endpoint で正確に受け入れる media type と不一致 |
| 416 | `RANGE_NOT_SATISFIABLE` | 不正、複数、未知の unit、または充足不能な Range。body は空で `Content-Range: bytes */<total>` |
| 422 | `INVALID_DOCUMENT` | schema、フィールド間、version format、または route/document identity の検証失敗 |
| 422 | `CONTENT_MISMATCH` | media の SHA-256 または size が不一致 |
| 422 | `UNSUPPORTED_KDF` | 閲覧パスワードの再設定または変更で、要求の `kdf.name`、`kdf.iterations`、`kdf.dk_len` が固定値と不一致 |
| 428 | `PRECONDITION_REQUIRED` | JSON PUT に `If-Match` または `If-None-Match: *` がない |
| 429 | `LOGIN_THROTTLED` | R2 throttle の待機。整数の `Retry-After` |
| 429 | `RATE_LIMITED` | 外側の binding による拒否。`Retry-After: 10` |
| 503 | `AUTH_UNAVAILABLE` | auth object が存在しない、破損、未完成、または未対応 |
| 503 | `STORAGE_UNAVAILABLE` | R2 failure、throttle の不正、CAS retry の上限到達、または削除後処理を完了・確認できない |

429 の2つの code は、login の枠と再認証の枠のどちらでも同じです。

| メソッドとパス | 認証情報 | 成功時 |
|---|---|---:|
| `GET /api/v1/auth/params` | なし | 200 |
| `GET /api/v1/setup/status` | なし | 200（未セットアップ時のみ） |
| `POST /api/v1/setup/authorize` | setup token + Origin | 200（未セットアップ時のみ） |
| `POST /api/v1/setup/complete` | setup Cookie + derived key + Origin | 200（未セットアップ時のみ） |
| `POST /api/v1/session` | derived key + Origin | 204 |
| `DELETE /api/v1/session` | Cookie + Origin | 204 |
| `DELETE /api/v1/sessions` | Cookie + Origin | 204 |
| `POST /api/v1/upload-token/rotate` | Cookie + derived key + Origin | 200 |
| `POST /api/v1/password/reset` | Bearer | 204 |
| `POST /api/v1/password/change` | Cookie + derived key（今と新） + Origin | 204 |
| `GET /api/v1/version` | Cookie | 200 |
| `GET /api/v1/library` | Cookie | 200 |
| `DELETE /api/v1/tracks/:songId` | Bearer | 204 |
| `GET /api/v1/tracks/:songId/manifest` | Cookie | 200 |
| `GET, HEAD /api/v1/media/:songId/:asset` | Cookie | 200, 206, 304 |
| `GET /api/v1/upload/capabilities` | Bearer | 200 |
| `HEAD, PUT /api/v1/upload/media/:songId/:asset` | Bearer | 200, 201 |
| `GET, HEAD, PUT /api/v1/upload/manifest/:songId` | Bearer | 200, 201 |
| `GET, HEAD, PUT /api/v1/upload/library` | Bearer | 200, 201 |

`GET /api/v1/version` は有効な session Cookie を要求し、`package.json` を正本とする稼働中のバージョンを `{"schema_version":1,"version":"X.Y.Z"}` の JSON object で返します。成功応答は `Content-Type: application/json; charset=utf-8` と `Cache-Control: no-store` を持ちます。Cookie の欠落または不正は401 `UNAUTHENTICATED`、auth 設定の不在または不正は503 `AUTH_UNAVAILABLE` です。GET 以外は405 `METHOD_NOT_ALLOWED` と `Allow: GET` を返します。

login と upload token 再発行の JSON には `Content-Type: application/json`、same-origin の `Origin`、4096 byte 以下の正の10進数 `Content-Length` が必要で、正確に `derived_key` だけを含みます。ブラウザは平文 password を送らず、公開 KDF parameter から導出した derived key のみを送信します。error には 400、401、403、411、413、415、429、503 が含まれます。length の欠落は 411、不正または正でない値は 400、4096 を超える値は body を読まずに 413 を返します。body reader は最大4097 byte を読み取り、宣言した length より実際の body が大きい場合も 413 を返します。JSON upload は最大1,048,576 byte です。media upload は最大94,371,840 byte で、正確な `audio/mpeg`、正の10進数 Content-Length、小文字16進数の `X-Bunri-Content-SHA256` が必要です。body は expected R2 checksum とともに storage へ直接 stream します。新規 media は 201、置換は 200 を返します。どちらの PUT 成功応答も body は空で、`Content-Length: 0`、`ETag`、`X-Bunri-Content-SHA256` を返します。保存内容の digest 検証には `Content-Length` ではなく `X-Bunri-Content-SHA256` を使用します。422 `CONTENT_MISMATCH` を返した media PUT は既存 object の内容・メタデータを変えず、新規 object を作りません。保存後の整合性異常（503）はこの保証の対象外です。media HEAD の `Content-Length` は従来どおり保存メディアの byte 数を表します。

閲覧パスワードの変更の JSON は同じ header の契約に従いますが、`current_derived_key`、`kdf`、`derived_key` の3キーを含み、再設定と同じく実際の body の長さが宣言した length と一致することまで検査します。

`DELETE /api/v1/session` は、要求元の `bp_session` を消去する `Set-Cookie` を返すだけで、R2 は書き換えません。同じ値の Cookie は、期限が切れるか `session_generation` が更新されるまで有効です。

`DELETE /api/v1/sessions` は有効な Cookie と same-origin の `Origin` を要求し、password 再入力は要求しません。成功時は `_system/auth.json` の `session_generation` を1増やし、空 body の204と要求元の `bp_session` を消去する `Set-Cookie` を返します。更新は取得時の raw ETag を用いた conditional put とし、未知 field と upload token verifier を保持します。競合時は最新設定を読み直して最大8回再評価します。別の全端末 logout が先行して要求元 Cookie がすでに無効なら、目的達成済みとして generation を二重加算せず204を返します。応答が失われても、次の認証 API が401なら操作は完了済みとして扱えます。generation 上限、storage 障害、retry 上限は既存の503 error envelope で fail closed にします。

`POST /api/v1/upload-token/rotate` は有効な Cookie、same-origin の `Origin`、正しい password 証明をすべて要求します。成功時は `{"schema_version":1,"upload_token":"<unpadded-base64url>"}` を返します。token は `crypto.getRandomValues()` の32 byteから生成し、UTF-8 token string の SHA-256だけを `upload_token_hash` に保存します。書き込みは取得時の raw ETag を条件とする conditional put だけで行い、競合時は最新の auth を読み直して最大8回再評価します。再評価のたびに、要求の cookie がその auth の `session_generation` で有効であることと、証明済みの password の MAC がその auth の `password_mac.digest` と一致することを確かめ直します。cookie が無効なら 401 `UNAUTHENTICATED` と cookie の消去を、MAC が一致しなければ cookie を消さずに 401 `INVALID_CREDENTIALS` を返し、どちらも auth を変えません。この確かめ直しは新しい推測ではないため、throttle には書き込みません。通れば `upload_token_hash` だけを置き換え、generation と未知 field を保持します。生 token は CAS 成功応答に一度だけ現れ、保存しません。書き込めなかった要求の token は捨てます。成功後は旧 token による新規 upload を拒否し、新 token だけを受け入れます。応答喪失時は再度 rotate します。

ほかの操作と競合したときは、先に conditional put が成功した操作が勝ちます。全端末 logout、閲覧パスワードの変更、再設定が先なら、再発行は上の 401 になります。再発行が先なら、全端末 logout と変更は新しい `upload_token_hash` を保持して続き、再設定は古い Bearer が通らず 401 になります。同時 rotate はそれぞれ競合を再試行できますが、最後に CAS 成功した token だけが有効です。

`DELETE /api/v1/tracks/:songId` は、所有者の Bunri クライアントが行うコンテンツ管理操作です。upload route と同じ有効な Bearer upload token と Origin 規則を使用し、Origin の欠落は許可しますが cross-origin の値は拒否します。Cookie、password 証明、request body は要求しません。曲や library の存在確認より前に Bearer 認証を完了します。成功応答は body のない204と `Cache-Control: no-store` です。upload token が漏洩した場合は token を再発行すると、旧 token の upload 権限、削除権限、閲覧パスワードの再設定権限がすべて直ちに無効になります。

削除は、まず `library.json` の本文と raw ETag を同時に読みます。存在する library は parse と validation を通し、対象曲だけを `songs` から除外して top-level の `updated_at` を現在の RFC3339 UTC に更新します。schema version、残る曲とその順序、nested object、未知 field を維持し、安定化 JSON を raw ETag の conditional put で保存します。CAS 競合時は最新 library を読み直して最大8回再評価します。CAS が確定するまで track object は削除しません。存在する library が破損していれば422、未対応 major なら409とし、library の変更も prefix cleanup も行いません。

`library.json` 自体が存在しない場合は空 library とみなし、書き込みなしで cleanup へ進みます。正常な library に対象曲がすでになければ書き換えずに cleanup へ進みます。どちらも、有効な Bearer 認証の後に prefix cleanup と空確認が成功すれば204となり、prefix も空の場合を含め404にはしません。

cleanup は `tracks/<song-id>/` の先頭ページを delimiter なし・cursor なしで列挙し、ページ内の media とその他の非 manifest object を許容 batch 数に分けて削除してから、再び先頭ページを列挙します。小さいページが manifest だけで埋まり後続ページがある場合は、その後続ページを1ページだけ処理して先頭から再開します。この有界メモリの反復で非 manifest object をすべて削除した後、`tracks/<song-id>/manifest.json` を最後に削除します。manifest の削除後は cursor なしで prefix を再度列挙し、空であることを確認してから204を返します。反復は1000回を上限とし、並行 upload の継続などにより超過した場合や、削除・確認を完了できない場合は503 `STORAGE_UNAVAILABLE` です。途中の503後も同じ DELETE を再実行でき、library をロールバックせず残りの cleanup が冪等に収束します。manifest だけ、media だけ、library にない曲の残骸も同じ手順で削除します。新しい error code は追加しません。

tombstone、削除履歴、upload 側の削除済み検査は持ちません。並行 sync では最後に成功した library CAS が可視性を決めます。sync の library CAS が先なら delete が最新 library を再読込して対象曲を除外し、delete が先なら古い ETag による sync の library PUT は412になります。正式な復元としての再 sync は DELETE の204応答を確認してから開始します。DELETE の実行と並行して sync が走った場合の結果は未定義であり、sync が最新 library を取得して曲を再追加した後に cleanup が実体を削除すると、library に曲が載ったまま media と manifest が存在しない状態になり得ます。この状態は、再度 DELETE して library から曲を除外し prefix を空にするか、再 sync して実体を再 upload することで収束します。削除した曲を Bunri から再 sync して Bunri Pocket へ戻すことを正式な復元手段とします。prefix の最終空確認後に並行 upload が到着する競合窓は残るため、線形化された永久削除は保証しません。並行処理の停止後に DELETE を再実行すれば cleanup は収束します。

capabilities は API と schema の major 1、最新の document version（manifest は 1.1、library は 1.0）、両方の limit、`audio/mpeg`、SHA-256、conditional JSON update、追加機能、稼働中のバージョンを通知します。

```json
{
  "api": { "major": 1 },
  "schemas": { "manifest": { "major": 1, "latest": "1.1" }, "library": { "major": 1, "latest": "1.0" } },
  "limits": { "media_bytes": 94371840, "json_bytes": 1048576 },
  "media": { "content_types": ["audio/mpeg"], "hash": "SHA-256", "conditional_json_put": true },
  "features": { "pan_split": true, "password_reset": true },
  "app": { "version": "0.7.0" }
}
```

`features.pan_split === true` は、`pan_split` と `left` / `right` stem の manifest、`<target>.left.mp3` / `<target>.right.mp3` の media を受け付けることを表します。クライアントはこの値が `true` のときだけ L/R を送ります。`features` が無い 0.2.x の Bunri Pocket は未対応として扱い、従来の3ファイルだけを送ります。古い Worker は `<target>.left.mp3` の PUT を 400、4個の stems を持つ manifest を 422 にするため、判定を誤っても既存データは壊れません。

`features.password_reset === true` は、`POST /api/v1/password/reset` による閲覧パスワードの再設定を受け付けることを表します。値は真偽値で、KDF の固定値は含みません。クライアントはこの値が `true` のときだけ再設定を送ります。このキーが無い 0.3.x 以前の Bunri Pocket は未対応として扱い、利用者へ Bunri Pocket の更新を案内します。判定を誤って送っても、古い Worker は未知の route として 404 `NOT_FOUND` を返し、何も変わりません。`features` へのキーの追加は接続判定に使う `api.major`、`schemas`、`limits` を変えないため、このキーを読まないクライアントは従来どおり接続できます。

`app.version` は、稼働中の Bunri Pocket のバージョンです。`package.json` の `version` と同じ `X.Y.Z` の文字列で、Cookie で読む `GET /api/v1/version` の `version` と同じ値です。upload token を持つクライアントが、Cookie なしで稼働中のバージョンを知るために使います。このキーが無い 0.6.x 以前の Bunri Pocket は、バージョンを通知しません。クライアントは `app.version` を接続判定に使わず、機能の有無は `features` で判定します。`app` の追加は `api.major`、`schemas`、`limits`、`media`、`features` を変えないため、このキーを読まないクライアントは従来どおり接続できます。

JSON PUT では、作成時に `If-None-Match: *`、置換時に現在の strong `If-Match` ETag が必要です。condition の欠落は 428、古いまたは矛盾した condition は 412、不正または weak な ETag は 400 を返します。conditional creation は R2 の non-existence condition を使用します。対象の R2 実装がこれを提供できない場合、新規 manifest/library の作成に限って、単一 writer の `head` 後に unconditional put を行う fallback を使用できます。これには小さな競合期間があります。既存の update と throttle CAS では fallback を使用しません。

## 非公開メディアのレスポンス

media response は `audio/mpeg`、`Accept-Ranges: bytes`、R2 の strong HTTP ETag、`Cache-Control: private, max-age=0, must-revalidate` を使用します。共有 edge cache には配置しません。full body と range body は stream のままです。

`If-None-Match` は Range より先に weak comparison で評価し、`*` または list を扱います。一致した場合は 304 を返します。`If-Range` は現在の strong ETag と正確に一致する場合にだけ Range を有効にします。weak tag、date、不正な値、不一致では full response の 200 を返します。

byte range は1つだけ受け入れます。closed range の終端は object の終端に収め、open-ended range は終端まで続きます。正の suffix が object size 以上の場合は object 全体を 206 として選択します。不正な構文、空白、複数 range、未知の unit、0 の suffix、逆転した境界、object 外の開始位置に対しては、`Content-Range: bytes */<total>` と空の body を持つ 416 を返します。206 response は正確な `Content-Range` と `Content-Length` を持ちます。

HEAD は GET と同じ status と header の計算を行いますが、object body を fetch も read もしません。media GET は、HEAD で観測した raw ETag を条件として storage にアクセスします。HEAD と GET の間に置換が発生した場合、最大3回まで評価をやり直すため、header と body が異なる version を示すことはありません。
