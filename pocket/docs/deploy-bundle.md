# 設置用の一式の契約

設置用の一式は、Bunri Pocket を Git やソースのビルドなしで Cloudflare に設置・更新するための、ビルド済みのファイルのまとまりです。この文書は、一式を作る `pocket/`(Pocket 本体)と、それを使って設置・更新する `src/bunri/pocket/`(Bunri 側)との間の契約を定めます。一式の置き場所は `src/bunri/pocket/bundle/` です。

2 つの間の契約は `manifest.json`(`schema_version: 1`)だけです。使う側は、知らない `schema_version` を拒否します。

## 中身

1 つのディレクトリです。作ったときの名前は `bunri-pocket-deploy-vX.Y.Z/` です。

| パス | 内容 |
|---|---|
| `index.js` | ビルド済みの Worker 本体 |
| `public/` | PWA のファイル。Git が追跡しているものだけ |
| `wrangler.jsonc` | 設置用 config |
| `LICENSE` | Bunri Pocket のライセンス |
| `manifest.json` | バージョンと、全ファイルの SHA-256 と大きさ |

これ以外のファイル、symlink、空のディレクトリは含みません。`public/` の中でも、次のものは含みません。

- 手元の秘密の値を置くファイル: `.env`、`.dev.vars` と、`.env.local` や `.dev.vars.staging` のような変種。どの階層に有っても、見本(`.example`)でも含みません。`public/` に置いたファイルは、設置すると誰でも読めるためです。
- source map: `.map` のファイルと、ファイルの中に埋め込んだもの(`sourceMappingURL=` に `data:` の URL が続くもの)。`index.js` の末尾には source map を指すコメントが残りますが、source map 自体は入れません。
- `.wrangler` と `node_modules` のディレクトリ

## manifest.json

キーの順を固定した JSON で、改行は LF、末尾に改行が 1 つあります。作った時刻は入れないため、同じソースからはどこで作ってもバイト単位で同じ内容になります。

| 項目 | 型 | 内容 |
|---|---|---|
| `schema_version` | 数値 | `1` |
| `app.name` | 文字列 | `bunri-pocket` |
| `app.version` | 文字列 | `package.json` の `version`(`X.Y.Z`) |
| `wrangler.version` | 文字列 | 一式を作り、dry-run で確かめた wrangler のバージョン |
| `node.minimum` | 文字列 | その wrangler が求める Node.js の下限 |
| `entry` | 文字列 | `index.js` |
| `config` | 文字列 | `wrangler.jsonc` |
| `assets_dir` | 文字列 | `public` |
| `resources.worker_name` / `resources.bucket_name` | 文字列 | config の既定の名前(どちらも `bunri-pocket`) |
| `resources.bucket_binding` | 文字列 | `POCKET_BUCKET` |
| `secrets` | 文字列の配列 | `SETUP_TOKEN_HASH`、`PASSWORD_PEPPER`、`SESSION_HMAC_KEY`(名前だけ。値は含まない) |
| `bundled_packages` | 配列 | `index.js` に含まれる第三者のパッケージ(`name`・`version`・`license`)。無ければ空 |
| `files` | 配列 | `manifest.json` 以外の全ファイルの `path`(`/` 区切りの相対パス)・`sha256`(小文字 16 進)・`size`。`path` の昇順 |

どのソースから作ったかは、manifest には書きません。Bunri に入っている一式は、それを含む commit の `pocket/` から作ったものです。CI が一式を作り直し、入っている一式とバイト単位で比べることで、これを保証します(「作り方と検査」を参照)。

使う側は、設置と更新のたびに、`files` で全ファイルを照合します。

## 設置用 config

一式の `wrangler.jsonc` は、リポジトリの `wrangler.jsonc` から機械的に作ります。違いは次だけです。

- `$schema` を外す
- `main` を `index.js` にする
- `no_bundle: true`、`find_additional_modules: false`、`workers_dev: true` を足す

`preview_urls: false`、`secrets.required`、R2、assets、ratelimits は元のままです。中身は注釈のない厳密な JSON です。

持てる項目は次に限ります。それ以外の項目(`account_id`、`route`、`routes`、`vars`、`env`、`build`、`unsafe` など)が有れば、作成も `--verify` も、wrangler を起動する前に、値を示さず項目の名前だけを示して失敗します。wrangler は dry-run でも `build.command` を実行するためです。

| 場所 | 項目 |
|---|---|
| 最上位 | `name`、`main`、`compatibility_date`、`preview_urls`、`secrets`、`r2_buckets`、`assets`、`ratelimits`、`no_bundle`、`find_additional_modules`、`workers_dev` |
| `secrets` | `required` |
| `r2_buckets` の各要素 | `binding`、`bucket_name` |
| `assets` | `directory`、`binding`、`run_worker_first` |
| `ratelimits` の各要素 | `name`、`namespace_id`、`simple`(中は `limit`、`period`) |

リポジトリの `wrangler.jsonc` に新しい項目を足すときは、コマンドの実行や一式の外のファイルの読み込みにつながらず、アカウントや環境に固有の値と秘密の値を持たないことを確かめてから、`scripts/lib/deploy-bundle.ts` の許可一覧に理由とともに足します。足すまで一式は作れません。

### 資源の名前と binding

| binding | 種類 | 既定の名前 |
|---|---|---|
| `POCKET_BUCKET` | R2 バケット | `bunri-pocket` |
| `LOGIN_RATE_LIMITER` | Rate Limit | なし |
| `ASSETS` | Assets | なし |

Worker の名前も `bunri-pocket` です。Worker と R2 バケットには同じ名前を使います。

一式そのものは書き換えません。使う側は作業用の写しを作り、写しの config のうち次の 3 つだけを書き換えます。

- `name`
- `r2_buckets[0].bucket_name`
- `workers_dev`

名前は小文字の英数字とハイフンで 3〜63 文字、先頭と末尾は英数字です。初回の設置で記録し、更新ではその記録を使います(更新のときに名前は変えられません)。

wrangler には `--config <写しの config>` と `--name <名前>` の両方を必ず渡します。`deploy` の出力の `worker_name` が渡した名前と違えば、失敗として扱います。

## 更新で保つもの

更新は、同じ名前の Worker に新しい一式を `deploy` するだけです。次のものには触れません。

- **3 つの Secret**: 初回設定が終わった後は、入れ直しません。値が変わると、ログインや閲覧パスワードが使えなくなります。
- **R2 バケットとその中身**: 曲のデータと認証設定を、作り直しも削除もしません。
- **初回設定**: `authorize` と `complete` を呼びません。`GET /api/v1/setup/status` の読み取りだけは、下の判定と、更新の後の確認に使います。
- **workers.dev の開閉**: 利用者が workers.dev を止めていれば、止めたまま更新します。開いていれば、開いたまま更新します。

画面で足した変数(`vars`)は、更新のたびに config の内容に戻ります。Bunri Pocket は変数を使いません。

### workers.dev が開いているかの判定

`deploy` の直前に 1 回、設置したときに記録した URL へ `GET /api/v1/setup/status` を送り、3 回続けて同じ判定になるまで読みます。

| 応答 | 判定 | 更新の config |
|---|---|---|
| Bunri Pocket の形の応答(200 `required`、または `error.code` を持つ JSON の 4xx) | 開いている | `workers_dev: true` |
| 404 で、本文に `error code: 1042` | 止まっている | `workers_dev: false`。`deploy` の出力の `targets` が空でも失敗としない。URL は記録した値を保つ |
| それ以外(接続できない、本文によらずすべての 5xx、形の違う応答、揃わない) | 分からない | 更新しない(推測で公開し直すことも、止めることもしない) |

- `error.code` を持つ JSON でも、5xx なら「分からない」です。
- `targets` が空でも成功とするのは、止まっている場合の更新だけです。初回の設置では、`targets` が空なら失敗です(URL が無いと先へ進めません)。
- workers.dev の状態は、Cloudflare の API では読みません(認証情報のファイルを読むことになるためです)。

## 使う命令と使わない命令

設置と更新で使う wrangler の命令は、次に限ります。

- `login`、`logout`、`whoami`
- `r2 bucket info`、`r2 bucket create`
- `deployments list`
- `secret bulk`
- `deploy`
- `r2 object delete`(対象は `<バケット>/_system/auth.json` だけ)

`versions upload`、`delete`、`rollback`、`triggers`、`--strict` は使いません。

## Bunri が設置した場合の復旧の考え方

初回設定は終わっているのに、アップロードトークンを受け取れなかった場合の復旧です。どちらの方法でも、曲のデータは消しません。

1. **何も消さない復旧**(先に試す): 閲覧パスワードから、`GET /api/v1/auth/params` の `kdf` を使って鍵を導出し、`POST /api/v1/session` でログインして、`POST /api/v1/upload-token/rotate` で新しいアップロードトークンを受け取ります。Cloudflare へのログインは要りません。パスワードが違えば止めます。実行し直せば、もう一度入力できます。429 は `Retry-After` に従います。
2. **認証設定だけを消す復旧**: R2 の `_system/auth.json` だけを削除し、3 つの Secret の投入から初回設定をやり直します。ほかで使っているログインと接続は使えなくなります。Bunri は、次をすべて満たすときだけ、この方法で進めるかを尋ねます。
   - 1 を実際に試し、パスワード違いで通らなかった
   - 設置の進み具合の記録(`stage`)が、接続の完了を表す `connected` より前である
   - 出力先に接続設定が無く、過去に保存した印も無い(印が有れば、曲が送られている可能性がある)
   - バケットを、この設置で Bunri が作った
   - 端末で利用者と対話している

   確認の既定は「いいえ」で、`--yes` を付けても省けません。同意があれば、次の順で進めます。

   1. Cloudflare にログインする
   2. `stage` を、初回設定がまだ終わっていないことを表す `deployed` に戻す
   3. `r2 object delete <バケット>/_system/auth.json --remote` で認証設定を消す
   4. `GET /api/v1/setup/status` が `required` になるのを待ち、Secret の投入から続ける

   `stage` を先に戻すのは、消した直後に止まっても、再実行で Secret の投入から再開できるようにするためです。

## 作り方と検査

`pocket/` で実行します。

```sh
npm run bundle:deploy -- --out <ディレクトリ>            # 作業ツリーから作る
npm run bundle:deploy -- --check <一式のディレクトリ>    # 作り直して、入っている一式と比べる
npm run bundle:deploy -- --verify <一式のディレクトリ>   # 一式だけを検査する
```

ふだんは、リポジトリの根の `make pocket-bundle`(`--out` で作って `src/bunri/pocket/bundle/` に入れる)と `make pocket-bundle-check`(`--check` で比べる)を使います。

### `--out`

作業ツリーから作ります。未 commit の変更(`git diff --name-only --relative HEAD` に出るファイル)も一式に入ります。それ以外の追跡しているファイルは、中身が commit とバイト単位で同じことを確かめます。`pocket/` の外の変更は、一式に関係しません。

Git の改行の自動変換(`core.autocrlf` など)が効いた作業ツリーでは、`git status` が clean でも失敗します。`pocket/` と一式は `.gitattributes` で変換を止めています。それでも失敗するときは、変換しない設定で clone し直します。

一式を書き出す直前に、始めと同じ検査をもう一度行います。HEAD の commit か、未 commit の変更があるファイルの一覧か中身が始めと違えば、何も書き出さずに失敗します。変更が終わってから実行し直します。

作っている間にファイルを書き換えて、書き出しの前に元へ戻した場合は、この再検査では分かりません。多くは 2 回のビルドの差として見つかりますが、2 回とも同じ変更を写すと、一時的な変更が一式に入ります。そのような一式は、CI の `--check` が見つけます。

### `--check`

`--out` と同じ手順で組み立てと検査を行い、書き出す代わりに、指定した一式とファイルの集合・中身を比べます。指定した一式にも、リポジトリにも何も書きません。違えば、違うファイルのパスを示して終了コード 1 で終わります。指定した一式に空のディレクトリが有るときも、そのパスを示して同じように終わります。一式のディレクトリが無いときも失敗します。`make pocket-bundle` を実行して作り直し、commit します。

### `--verify`

指定した一式だけを検査します。ソースとは比べません。`wrangler.version` と `node.minimum` が導入済みの wrangler と一致することも確かめます。

### 共通の動き

Git の操作は、スクリプトを置いたリポジトリだけを対象にします。Git の対象や読み方を変える環境変数(`GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE`、`GIT_CONFIG_COUNT` など、`git rev-parse --local-env-vars` が示すもの)は、設定されていても引き継ぎません。

一式は、OS の一時ディレクトリに置いた作業ツリーの写しで作ります。wrangler は config のあるディレクトリに `.wrangler/` を作るため、`pocket/` では起動しません。Git の index も更新しません。作業用の一時ディレクトリは、終わるときに消します。

同じ名前の一式が既にあれば、上書きせずに失敗します。

一式は、出力先の中の一時名のディレクトリ(`.bunri-pocket-deploy-vX.Y.Z.tmp-…`)に書き切ってから、最終名へ移します。書き出しの途中で失敗しても中断されても、最終名に書きかけのものは現れないため、そのまま実行し直せます。失敗したときは、一時名のディレクトリを消します。中断されたときは一時名のディレクトリが残ることがあり、消してかまいません。

作った一式は、次をすべて満たすことを確かめてから書き出します(`--check` では比べます)。`--verify` は、最後の作り直しを除いて同じ検査を行います。

- 中身、`manifest.json`、設置用 config がこの文書のとおりである
- どのファイルにも、ビルドした場所やホームのパス、`.dev.vars`、`.wrangler/`、`node_modules/`、埋め込みの source map が含まれない。埋め込みの source map は、`sourceMappingURL=` の後に、空白などの英数字以外の文字だけを挟んで `data:` が続くものを指し、大文字と小文字は区別しない
- `index.js` に、許可リストに無い第三者のパッケージが含まれない
- 一式の写しで、Cloudflare にログインしていない `wrangler deploy --dry-run` が警告なしで成功し、binding が上の 3 つだけである
- 別の場所で作り直しても、全部のファイルがバイト単位で一致する

1 回目のビルドと別の場所での作り直しには、それぞれ新しく作った作業ツリーの写し(追跡しているファイルと、無視していない未追跡のファイル)を使います。手元の秘密の値を置くファイルは読まず、写しません。代わりに、1 回目と 2 回目で違う仮の値を書いた `.dev.vars` を置くため、場所や `.dev.vars` の値が一式に混ざれば差が出ます。`node_modules` は導入済みのものを使います。

含められないファイルと設置用 config の項目は、wrangler を起動する前に確かめます。作成では、`public/` で追跡しているファイルの名前を、Worker 本体をビルドする前に確かめます。

wrangler の出力は、設定の値を含むことがあるため、成功しても失敗しても表示しません。同じ理由で、wrangler にログのファイルも書かせません(`WRANGLER_WRITE_LOGS=false`)。dry-run が通らなかったときに表示するのは、どの段階か(Worker 本体のビルド、または一式の写しでの dry-run)、終了コード、満たさなかった検査項目だけです。原因を調べるときは、`npx wrangler deploy --dry-run` を手で実行して出力を確かめます。一式を調べるときは、一式に `.wrangler/` が書かれないよう、写しを作ってその中で実行します。

`index.js` に第三者のパッケージを含める変更では、ライセンスを確かめたうえで、`scripts/lib/deploy-bundle.ts` の `ALLOWED_BUNDLED_PACKAGES` に名前・バージョン・ライセンスを足します。足すまで一式は作れません。

### CI での確認

CI は、`pocket/` などが変わったときに、clean な checkout から一式を作り、上の検査をすべて行います。`manifest.json` の SHA-256 を実行結果の Summary に出すため、別の環境で作った一式と同じかを確かめられます。

一式が Bunri に入った後は、`--check` で、入っている一式が今のソースから作ったものと同じことを確かめます。`src/bunri/pocket/bundle/` に一式はまだ入っていないため、今は作成と検査だけを行います。

一式のファイルが変わったときにバージョンも上がっていることは、`scripts/check_pocket_bundle_version.py` で確かめます([Pocket のバージョンの上げ方](releasing.md))。
