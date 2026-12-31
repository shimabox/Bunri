# Phase 1a 手動セットアップ

この文書は、Bunri からの設置を使わずに管理者が手動で構成する場合と、破棄可能な preview を検収する場合の詳細手順です。通常の導入は [README](../README.md) を参照してください。コマンドは、特に断りがなければ `pocket/` で実行します。CI はコードを検証しますが、Cloudflare の認証情報、本番用シークレット、デプロイ権限を受け取りません。

## 1. Cloudflare と R2 を準備する

Cloudflare アカウントを作成または選択し、R2 サブスクリプションを有効にします。R2 には月ごとの無料枠がありますが、初回の有効化にはチェックアウトの完了と支払い方法の登録が必要です。Cloudflare の制限や料金は変更される可能性があるため、デプロイ前に Workers の制限、R2 の制限、料金に関する最新の公式情報を確認してください。特に、Workers Free の CPU 制限、100 MB のリクエストボディ制限、R2 の現在の無料枠を確認してください。

専用の R2 バケットを **`bunri-pocket` という名前で**作成します。これは `wrangler.jsonc` の既定値と一致させるためです。別の名前にする場合は、ローカルで `wrangler.jsonc` の `bucket_name` を書き換え、その変更は commit せず Git の管理外として扱う必要がある点に注意してください。アカウント ID、workers.dev のサブドメイン、独自ドメイン、認証情報は commit しないでください。`LOGIN_RATE_LIMITER` には、同じアカウント内の別の Worker と共有していない namespace ID を指定します。

## 2. プロジェクトを検証する

Node.js 24.20.0 をインストールし、次を実行します。mise 利用者は `pocket/` で `mise install` を実行すると、`mise.toml` の指定どおり Node.js 24.20.0 がインストールされ、以後このディレクトリでは自動的に切り替わります。ほかのバージョン管理ツールでは `.node-version` を参照してください。

```sh
npm ci
npm run typecheck
npm test
```

実 R2 binding の streaming put に長さ違反でエラー状態になった stream を渡し、失敗した書き込みが既存 object を変更せず新規 object も作らないことを開発時に再検証するには、`BUNRI_R2_STREAM_PROBE=1 npx vitest run --project worker test/worker/upload-media.spec.ts` を実行します。この opt-in テストは通常のテスト実行ではスキップされます。opt-in 実行時に miniflare が失敗した streaming write の診断を出すことは期待どおりです。

プロジェクトローカルの Wrangler CLI を認証します。

```sh
npm exec --offline -- wrangler login
```

npm scripts はバージョンを固定したローカルの Wrangler 依存関係を使用します。デプロイには、バージョンを固定していないグローバルパッケージを使用しないでください。

## 3. 認証状態を作成する

初回デプロイ前に、README の「3値の生成」にあるワンライナーで `SETUP_TOKEN_HASH`、`PASSWORD_PEPPER`、`SESSION_HMAC_KEY` と生のセットアップトークンを一式として生成します。アルゴリズムと安全上の注意は README を正本とします。生トークンはパスワードマネージャーなどへ保存し、Cloudflare には入力しないでください。

初回は Worker がまだ存在しないため、`wrangler secret put` では Secret を先に設定できません。生成した3つの Secret だけを `.env` 形式の一時ファイルへ書き、Worker と同時に投入します。ここでは `.gitignore` の `.dev.vars.*` に一致する `.dev.vars.deploy` を使います。`.dev.vars.example` は Git 管理対象なので、実値を書かないでください。

```sh
umask 077
DEPLOY_SECRETS_FILE=.dev.vars.deploy
"${EDITOR:?EDITOR を設定してください}" "$DEPLOY_SECRETS_FILE"
```

一時ファイルには次の3行だけを書き、各プレースホルダーを同じ生成回の実値へ置き換えます。生の `SETUP_TOKEN` は書きません。

```dotenv
SETUP_TOKEN_HASH=<生成した SETUP_TOKEN_HASH>
PASSWORD_PEPPER=<生成した PASSWORD_PEPPER>
SESSION_HMAC_KEY=<生成した SESSION_HMAC_KEY>
```

初回デプロイでは、固定されたプロジェクトローカルの Wrangler に一時ファイルのパスを渡します。Secret の実値はコマンドライン引数へ含まれません。

```sh
npx wrangler deploy --secrets-file "$DEPLOY_SECRETS_FILE"
```

デプロイの成否にかかわらず、コマンド終了後は一時ファイルを直ちに削除します。失敗時も調査のために残さず、必要なら安全な保管場所から作り直してください。

```sh
rm -- "$DEPLOY_SECRETS_FILE"
unset DEPLOY_SECRETS_FILE
```

Secret の実値をコマンドライン引数、shell history、リポジトリ、ログへ残さないでください。以後、Secret を更新または再投入するときは、値を標準入力から受け取る次のコマンド、または Cloudflare の設定画面を使います。

```sh
npx wrangler secret put SETUP_TOKEN_HASH
npx wrangler secret put PASSWORD_PEPPER
npx wrangler secret put SESSION_HMAC_KEY
```

`PASSWORD_PEPPER` と `SESSION_HMAC_KEY` は再デプロイごとに生成し直さず、同じ deployment で維持してください。

WorkerをデプロイしてURLを開くと、空のバケットでは初回セットアップ画面が表示されます。setup tokenで所有者確認を行い、12 Unicodeコードポイント以上の閲覧パスワードを設定します。PBKDF2はブラウザー内で実行され、平文パスワードはWorkerへ送信されません。最後に一度だけ表示されるアップロードトークンを安全な場所へ保存し、「保存しました。Bunri Pocket を開く」を押します。

auth作成後に完了応答だけを受け取れなかった場合、設定した閲覧パスワードで通常ログインします。その後、設定画面の「アップロードトークンを再発行」を実行すると、新しいtokenを取得して失われたtokenを無効化できます。完成済みauthの判定と通常ログインは `SETUP_TOKEN_HASH` bindingを使用しないため、アプリケーションの実行上はセットアップ完了後に削除できます。ただし `wrangler.jsonc` の `secrets.required` はデプロイ時に3つすべてを検証します。`SETUP_TOKEN_HASH` を削除すると、固定 Wrangler 4.177.0 の次回デプロイは再投入するまで失敗するため、この構成で更新を続ける間は3つとも維持してください。

高度な管理者向けには、専用のリモートバケットに対するCLIセットアップも利用できます。

```sh
npm run setup:auth -- --bucket <bucket-name>
```

ツールは入力を求める前に、完成済みまたは破損した既存の認証オブジェクトがないか確認します。12 Unicode コードポイント以上のパスワードを入力してください。16文字以上、またはより長いパスフレーズを推奨します。入力内容は表示されません。ツールは短命な remote development Worker の R2 bindingを介し、`_system/login_throttle.json` と `_system/auth.json` を必ず create-if-absentで作成します。条件が使えない場合は停止し、存在確認後の無条件PUTへ切り替えません。既存の正規 throttleは再利用します。authの条件付き作成で勝者になった場合だけ、Wrangler の標準入力経由で `PASSWORD_PEPPER` と `SESSION_HMAC_KEY` を設定します。競合に負けた処理は既存のSecretを変更せず、アップロードトークンも表示しません。シークレットをコマンドライン引数として渡したり、リポジトリ内へ書き込んだりすることはありません。

auth作成後にSecret設定が完了しなかった場合、ツールは自分が作成した `_system/auth.json` を削除して未セットアップ状態へ戻し、再実行を案内します。削除にも失敗した場合、またはauth作成後にプロセスや端末が強制終了して自動削除が行われなかった場合は、対象バケット名を再確認して次の手順で復旧します。この削除は、CLIセットアップがauth作成に成功した後で正常完了しなかったことを確認できる場合だけ実行してください。

```sh
npx wrangler r2 object delete <bucket-name>/_system/auth.json --remote
npm run setup:auth -- --bucket <bucket-name>
```

削除コマンドが失敗した場合は再実行せず、R2の状態とエラーを確認してください。削除の応答が失われた直後に無条件で再試行すると、その間に作成された別の完成済みauthを削除するおそれがあります。

アップロードトークンが表示されたら保存してください。表示は一度だけで、R2 から復元することはできません。`npx wrangler secret list` で `SETUP_TOKEN_HASH`、`PASSWORD_PEPPER`、`SESSION_HMAC_KEY` の3つの名前を、値を表示せずに確認してください。現在の Wrangler はシークレットの適用時に Worker のバージョンまたはデプロイを作成する場合があります。アプリケーションコードの本番反映は、preview 検収後に `npm run deploy` で行います。Workers Builds をつないでいる場合は、`pocket/` をルートディレクトリに指定すると、本番ブランチへの merge で反映されます。

認証済み PWA の設定画面から、この端末だけのログアウト、`session_generation` を更新する全端末ログアウト、今の password の確認を伴う閲覧パスワードの変更、password 再入力を伴う upload token 再発行を実行できます。generation が safe integer の上限に達した場合は API が fail closed するため、認証セットアップを安全にやり直して手動復旧してください。

## 4. ローカル fixture 環境

`.dev.vars.example` は、変数名と形式を示す commit 済みテンプレートです。`.dev.vars` はローカル専用で、Git の管理対象外です。リポジトリの根で `make pocket-dev` を実行すると、`.dev.vars` が無い初回だけ公開テスト用 fixture の投入と `.dev.vars` の作成を行い、ローカル Worker を起動します。手で行う場合は、次のように、決定的な公開テスト用認証情報と初期 throttle オブジェクトを、ローカルの Wrangler R2 状態へ投入します。

```sh
npm run seed:fixture
```

表示された公開 fixture 値 `PASSWORD_PEPPER` と `SESSION_HMAC_KEY` を `.dev.vars` にコピーし、ローカル Worker を起動します。

```sh
npm run dev
```

表示される値とアップロードトークンは公開テスト用 fixture であり、本番では決して使用しないでください。seed コマンドは `.dev.vars` を作成も上書きもしません。`--local --write-dev-vars` を付けたときだけ、`.dev.vars` が無ければ作ります。このときは、ローカルの認証か試行制限の状態が fixture と違えば、何も書かずに止まります。

fixture をリモートへ投入できるのは、破棄可能な環境だけです。次の3つのリモート用ガードはすべて必須です。

```sh
npm run seed:fixture -- --remote --bucket <disposable-bucket> --i-understand-this-overwrites-auth
```

確認フラグが指定されていても、リモートの認証オブジェクトが完成済みまたは破損している場合、seed ツールは上書きを拒否します。

曲一覧や曲名検索を複数の曲で確認するときは、複数曲の `library.json` を一時ファイルに作り、ローカルの R2 状態へ置きます。先に第5節のスモークテストを実行して、fixture 曲（song ID `0123456789ab`）の manifest と音源が入った状態にしておきます。`songs` の先頭に fixture 曲を残すと、その曲は開いて戻る確認に使えます。ほかの曲は曲名の確認だけに使うなら manifest を置かなくてもかまいません。

```json
{
  "schema_version": "1.0",
  "updated_at": "2026-10-12T00:00:00.000Z",
  "songs": [
    { "song_id": "0123456789ab", "title": "Test Song", "manifest": "tracks/0123456789ab/manifest.json", "has_original": true, "instruments": [{ "target": "guitar", "label": "Guitar" }], "updated_at": "2026-10-12T00:00:00.000Z" },
    { "song_id": "0123456789ac", "title": "ＳＵＭＭＥＲ ＤＡＹＳ", "manifest": "tracks/0123456789ac/manifest.json", "has_original": false, "instruments": [{ "target": "bass", "label": "ベース" }], "updated_at": "2026-10-12T00:00:00.000Z" },
    { "song_id": "0123456789ad", "title": "Summer Rain (Live)", "manifest": "tracks/0123456789ad/manifest.json", "has_original": false, "instruments": [], "updated_at": "2026-10-12T00:00:00.000Z" },
    { "song_id": "0123456789ae", "title": "カフェテラスの午後", "manifest": "tracks/0123456789ae/manifest.json", "has_original": false, "instruments": [], "updated_at": "2026-10-12T00:00:00.000Z" },
    { "song_id": "0123456789af", "title": "Blue Moon Shuffle", "manifest": "tracks/0123456789af/manifest.json", "has_original": false, "instruments": [], "updated_at": "2026-10-12T00:00:00.000Z" }
  ]
}
```

```sh
npx wrangler r2 object put bunri-pocket/library.json --file <一時ファイル> --local --content-type application/json
```

`--local` を付けると、`npm run seed:fixture` が認証情報を置くのと同じローカルの保存先へ書き込みます。Worker は `library.json` を読むたびに検証するため、置く文書は次を満たす必要があります。満たさない文書を置くと、曲一覧の読み込みが 422 のエラー画面になります。

- `schema_version` は `"1.0"`、`updated_at` と各曲の `updated_at` は UTC の日時。
- `song_id` は12桁の小文字16進数で重複しない。`manifest` は `tracks/<song_id>/manifest.json`。
- `title` は空でない。`has_original` は真偽値。`instruments` は配列（空でもよい）で、`target` は英小文字で始まる識別子、`label` は空でない。

## 5. スモークテストとストレージの確認

ローカルへの seed と `.dev.vars` の内容が一致したら Worker を起動し、別のターミナルで fixture スモークテストを実行します。ループバックには `http` URL を使用できますが、それ以外の対象には `https` が必要です。

```sh
npm run smoke -- --base-url http://127.0.0.1:8787 --upload-token-stdin
```

スモークテストはログインし、capabilities を確認し、fixture のメディア、manifest、library をこの順番でアップロードします。その後、セッションを使用してそれらを読み取り、バイト範囲をリクエストします。続けて upload token の Bearer 認証で fixture 曲を削除して Bunri Pocket が空になったことを確認し、同じ DELETE の再実行が成功すること、fixture の再 upload で曲が Bunri Pocket へ戻ることを確認してからログアウトします。fixture の song ID に対する破壊的な操作なので、ローカル状態または破棄可能なデプロイだけで使用してください。

最後に、upload token の Bearer 認証で閲覧パスワードの再設定を確認します。`fixtures/auth-v1/vectors.json` の2件目の salt と derived key へ再設定し、その derived key でログインできること、1件目の derived key が 401 `INVALID_CREDENTIALS` で拒否されることを確認してから、1件目の salt と derived key へ再設定し直してログインします。再設定は login の試行制限に触れないため、拒否されたログインの直後のログインは 429 になることがあります。スモークテストは `Retry-After` の秒数（上限60秒）を待って最大3回まで再試行するので、この節で数秒待つことがあります。

正常に完了すると、salt と password MAC は fixture の値へ戻ります。`session_generation` は再設定のたびに1増えるため、seed 直後の値からは2進んだままになり、スモークテストより前に発行した Cookie は使えなくなります。再設定の確認が途中で失敗した場合、ローカルでは `npm run seed:fixture` を再実行すると auth と throttle が fixture の値へ戻ります。破棄可能なリモートデプロイでは、seed が完成済みの auth を上書きしないため、対象バケットの `_system/auth.json` を削除してから seed し直します。

破棄可能なリモートデプロイでは、新しい manifest または library を `If-None-Match: *` 付きで作成したときに一度だけ成功し、同じ条件での再試行が拒否されることを確認してください。自動化された Workers R2 テストでは、この動作をローカルで検証します。実際のリモート R2 API が非存在条件を反映しない場合は、その動作を記録し、新規 manifest/library 作成に限って、文書化された単一 writer のフォールバックを使用してください。無条件 PUT の直前に HEAD で非存在を確認します。このフォールバックには小さな競合期間があります。既存オブジェクトの ETag 更新や、試行制限の状態の作成と CAS には決して適用しないでください。

生成されたキーを確認します。

```text
_system/auth.json
_system/login_throttle.json
_system/reauth_throttle.json
library.json
tracks/<song-id>/manifest.json
tracks/<song-id>/<asset>.mp3
```

`_system/reauth_throttle.json` は、upload token の再発行か閲覧パスワードの変更を1回行った後に有ります。スモークテストはどちらも行わないため、直後に無くても正常です。

メディアの custom metadata に小文字の SHA-256 と10進数のサイズが含まれること、JSON の ETag が置換時に変わること、クライアントの順序がメディア、manifest、library であること、メディアの GET/HEAD Range ヘッダがプロトコルと一致することを確認してください。

## 6. HTTPS preview と実機でセキュリティ操作を検収する

本番 Worker、本番 R2 バケット、本番データ、本番 Secrets は検収に使いません。検収専用 Worker と破棄可能な R2 バケットを作り、専用 config を `wrangler versions upload` へ明示して、本番の `wrangler.jsonc` を参照させないようにします。最初に名前を決め、バケットと config を作成します。

```sh
export PREVIEW_WORKER="bunri-pocket-security-acceptance-$(date +%Y%m%d%H%M%S)"
export PREVIEW_BUCKET="${PREVIEW_WORKER}-r2"
export PREVIEW_CONFIG="wrangler.acceptance.jsonc"
npx wrangler r2 bucket create "$PREVIEW_BUCKET"
cp wrangler.jsonc "$PREVIEW_CONFIG"
node --input-type=module -e 'import fs from "node:fs"; const p=process.env.PREVIEW_CONFIG; const c=JSON.parse(fs.readFileSync(p,"utf8")); c.name=process.env.PREVIEW_WORKER; c.r2_buckets[0].bucket_name=process.env.PREVIEW_BUCKET; c.ratelimits[0].namespace_id="9001"; c.preview_urls=true; delete c.secrets; fs.writeFileSync(p,JSON.stringify(c,null,2)+"\n");'
rg -n '"name"|"bucket_name"|"namespace_id"' "$PREVIEW_CONFIG"
```

最後の表示が、検収専用 Worker 名、`$PREVIEW_BUCKET`、本番と異なる rate-limit namespace の3点を指すことを確認します。本番の `wrangler.jsonc` はプレビュー URL を無効にしているため、検収専用の config でだけ `preview_urls` を有効にしています。`bucket_name` が `bunri-pocket` のままなら以降を実行しません。次に fixture を検収用バケットだけへ投入します。

```sh
npm run seed:fixture -- --remote --bucket "$PREVIEW_BUCKET" --i-understand-this-overwrites-auth
```

seed が表示した公開 fixture の `PASSWORD_PEPPER` と `SESSION_HMAC_KEY` を、権限を所有者だけに限定した一時ファイルへ入力します。値をコマンドライン引数や shell history に書かないでください。

```sh
umask 077
export PREVIEW_SECRETS="$(mktemp -t bunri-pocket-preview-secrets)"
"${EDITOR:?EDITOR を設定してください}" "$PREVIEW_SECRETS"
```

一時ファイルは次の2行だけの `.env` 形式にします。`<seed が表示した値>` は実値へ置き換えます。

```dotenv
PASSWORD_PEPPER=<seed が表示した値>
SESSION_HMAC_KEY=<seed が表示した値>
```

専用 config と一時 Secrets を明示して version を upload します。コマンドが返す検収専用 workers.dev HTTPS preview URL だけを実機で開きます。

```sh
npx wrangler versions upload --config "$PREVIEW_CONFIG" --secrets-file "$PREVIEW_SECRETS" --preview-alias security-acceptance
```

upload token、password、derived key、Cookie、Secret の値は検収記録へ残しません。

次の順に検収します。

1. 2台の端末または独立したブラウザープロファイルで login し、設定画面へ移動して曲一覧へ戻れることを確認する。
2. 「この端末からログアウト」を実行し、もう一方の端末の session は継続することを確認する。
3. 再度2台で login し、「全端末からログアウト」の確認 dialog がこの端末を含む全 Cookie の無効化を説明していることを確認して実行する。両端末の次の API request が401になり、新規 login だけが成功することを確認する。
4. upload token 再発行を開始し、password 誤りから再入力へ戻れること、PBKDF2 中と request 中に cancel、再発行、logout を二重実行できないことを確認する。
5. 正しい password で再発行し、新 token が一度だけ表示されること、コピーボタンと手動選択が使えること、設定画面を離れるかリロードすると表示が消えて再表示できないことを確認する。
6. 旧 token の実 upload request が401になり、新 token では同じ upload が成功することを確認する。
7. throttle の待機表示が `Retry-After` に従い、待機後に再試行できることを確認する。
8. 再発行後の upload token を Bearer 認証に使用し、body なしの `DELETE /api/v1/tracks/0123456789ab` を curl などの API client から送信して204になることを確認する。`Origin` は省略できるが、指定する場合は preview URL と同一 origin にする。
9. PWA を再読込して Bunri Pocket が空になったことを確認する。同じ Bearer token で同じ DELETE を再実行し、冪等に204になることも確認する。
10. fixture を再 upload または Bunri から再 sync し、同じ曲が Bunri Pocket へ戻って再生できることを確認する。削除と復元の検収には、この破棄可能な preview と専用 R2 だけを使用する。曲削除は PWA ではなく、所有者の Bunri クライアントまたは同等の API client から行う。
11. 2台で login した状態で、一方の設定画面から「パスワードを変更」を開く。今の password が空、新しい password が12文字未満、確認の不一致、今と同じ password の各入力で、request を送らずに文言が表示されることを確認する。今の password の誤りから再入力へ戻れること、PBKDF2 中と request 中に cancel と二重送信ができないことを確認する。正しい今の password で変更すると、設定画面に残って完了の文言が表示され、操作した端末は曲一覧を読めること、もう一方の端末の次の API request が401になり、以前の password では login できず新しい password で login できることを確認する。スマートフォン幅で dialog が画面に収まり、入力欄と error の文言が見えることも確認する。
12. 曲名検索を確認する。第4節の例と同じ複数曲の `library.json` を検収用バケットへ置く（第4節のコマンドの `--local` を `--remote` に、バケット名を `$PREVIEW_BUCKET` に替える）。曲一覧の見出しの下に入力欄と曲数（「5 曲」）が表示されることを確認する。「summer」「ＳＵＭＭＥＲ」「SUMMER」のどれでも「ＳＵＭＭＥＲ ＤＡＹＳ」と「Summer Rain (Live)」だけになり曲数が「5 曲中 2 曲」になること、「かふぇ」「カフェ」「ｶﾌｪ」のどれでも「カフェテラスの午後」が表示されること、決定キーを押さなくても打つたびに絞り込まれることを確認する。「blue moon」「moon blue」と全角の空白で区切った「blue　moon」で「Blue Moon Shuffle」が表示され、「blue sun」では表示されないことを確認する。「zzz」で「「zzz」に合う曲はありません。」と「絞り込みを解く」が表示されて曲数が「5 曲中 0 曲」になり、「絞り込みを解く」と入力欄の × のどちらでも全曲に戻ることを確認する。「test」で絞り込んで「Test Song」を開き、「曲一覧へ戻る」で入力と絞り込みが残ること、絞り込んだまま「再読み込み」を押しても、設定画面へ行って戻っても残ることを確認する。「この端末からログアウト」のあと login し直すと入力が空で全曲が表示されること、ページの読み直しでも入力が消えることを確認する。スマートフォン幅で入力欄、×、曲数が崩れず、入力欄へフォーカスしても画面が拡大されないことも確認する。

検収後は、専用 Worker を削除して preview version と一時 Secrets をまとめて破棄し、検収用バケットとローカルの一時ファイルも削除します。削除対象が上で作成した検収専用名であり、本番名 `bunri-pocket` ではないことを確認してから実行します。`_system/reauth_throttle.json` は、upload token の再発行か閲覧パスワードの変更を1回行った後に有ります。

```sh
npx wrangler delete "$PREVIEW_WORKER" --force
npx wrangler r2 object delete "$PREVIEW_BUCKET/_system/auth.json" --remote
npx wrangler r2 object delete "$PREVIEW_BUCKET/_system/login_throttle.json" --remote
npx wrangler r2 object delete "$PREVIEW_BUCKET/_system/reauth_throttle.json" --remote
npx wrangler r2 object delete "$PREVIEW_BUCKET/library.json" --remote
npx wrangler r2 object delete "$PREVIEW_BUCKET/tracks/0123456789ab/manifest.json" --remote
npx wrangler r2 object delete "$PREVIEW_BUCKET/tracks/0123456789ab/guitar.mp3" --remote
npx wrangler r2 bucket delete "$PREVIEW_BUCKET"
rm "$PREVIEW_SECRETS" "$PREVIEW_CONFIG"
unset PREVIEW_WORKER PREVIEW_BUCKET PREVIEW_CONFIG PREVIEW_SECRETS
```

本番への反映は、この検収がすべて合格した後に所有者が判断します。Workers Builds をつないでいる場合は、本番ブランチへの merge が本番の自動 deploy を開始します。

## 独自ドメインを使う場合（任意）

前提条件と現行の設定方法は [Cloudflare Workers の Custom Domains 公式手順](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)を確認してください。Dashboard の画面名や遷移、DNS / TLS の処理はここでは固定しません。Wrangler から設定する場合は、ローカルの `wrangler.jsonc` に次の `routes` を追加して `npm run deploy` を実行します。

```json
"routes": [{ "pattern": "pocket.example.com", "custom_domain": true }]
```

実際のドメイン名はアカウント固有の値なので commit しないでください。プレースホルダのまま管理し、ローカル設定で実際の名前に置き換えます。

公開 URL の選択肢や Custom Domain の挙動は、設定時点の公式手順で確認してください。アプリケーションは `Secure; SameSite=Strict` Cookie と同一 origin の検証を使用します。アップロードクライアントには、設定済みの独自ドメインの `https` URL を渡します。

## セキュリティに関する注意

PBKDF2 は Worker ではなくセットアップツールとクライアントで実行するため、ログイン時に制約の厳しい Worker の CPU 時間を使ってパスワードを導出することはありません。Worker は導出済みキーだけを受け取り、pepper を適用した MAC と比較します。R2 に保存するグローバル throttle が正式な状態であり、Rate Limiting binding は外側の burst 防御にすぎません。ログインの失敗は全体で数えるため、第三者が失敗を続ける間は、所有者も新しくログインできません。失敗が止まれば、最大60秒で元に戻ります。これは、比較の回数を全体で縛ることを優先したトレードオフです。ログイン済みの端末からの upload token の再発行と閲覧パスワードの変更は、ログインとは別に数えるため、その間も使えます。
