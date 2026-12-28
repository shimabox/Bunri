# Bunri Pocket を Bunri のリポジトリにまとめる 実装計画

- 日付: 2026-12-28
- リポジトリ: github.com/shimabox/Bunri
- ベースブランチ: main
- ベース SHA: 83ace4c3213e1d5ac26f2506b7ef77f0c4768b8b
- 作業ブランチ: `plan/2026-12-28-merge-pocket`
- 起案担当: 予定: claude-fable-5-2 / high。確認済み: claude-fable-5-2(確認源: 実行環境の表示)、effort は未確認
- 計画レビュー担当: 予定: gpt-6.3-astra / high。確認済み: 未実行
- 編成の例外理由: なし
- 実装担当: claude-opus-5-6 / high(通常段。TypeScript と Python の両方で、検査を落とさずに仕組みを削る変更を含むため。下位モデルに分ける作業は予定しない)
- 実装レビュー担当: 予定: gpt-6.2-sol / high
- 計画書の扱い: レビュー・privacy 検査後に、実装と同じブランチで `docs/plans/2026-12-28-merge-pocket/` に commit
- 公開範囲: 承認済みは、作業ブランチでの実装、privacy 検査の後の push、PR1 の作成まで。push は、これまで非公開だった Pocket のソースの公開にあたり、取り消せない。次は 1 つずつ別に承認を得る: PR1 のマージ、本番の Workers Builds のつなぎ替え、実 Cloudflare での確認、一式を main に入れる PR2、Bunri のリリース、元リポジトリへの案内の追記と archive

## 背景・目的

Bunri(Python、public)と Bunri Pocket(TypeScript、private の別リポジトリ)は、一式の受け渡し・契約 fixture の写し・wrangler の版合わせを 2 つのリポジトリの間で手作業で行っている。Pocket のソースを Bunri の `pocket/` に入れ、1 回の clone、1 つの Pull Request、1 つのリリースで済むようにする。

リポジトリをまたぐ受け渡しのための仕組み(タグの検査、`source.commit` / `source.tag`、`bundle-source.json`、`--manifest-sha256`、`.tar.gz`、スナップショットの同期)は役目を終える。それらが守っていたものは、「CI が今のソースから作り直した一式が、入っている一式とバイト単位で同じ」ことで守る。

前の計画(設置・更新)の「元のリポジトリを公開してから一式を入れる」という順序は、この計画で置き換える。元のリポジトリは公開しない。

## スコープ

- 対象(PR1。一式は入れない):
  - `pocket/` への取り込み(bunri-pocket の commit `5b7602eeab45eef715abe0dc593ed6c86b1a90f8` のファイル。履歴なし)
  - 一式を作るスクリプトと Bunri 側の照合を、同じリポジトリ用に直す
  - 契約 fixture の二重の写しの解消
  - CI(Python と Pocket のジョブ分け、変更の判定)
  - `make pocket-dev` などの入口
  - README・docs・`.gitignore`・`.dockerignore` などの整理
- 対象(PR2。実 Cloudflare での確認に合格した後):
  - 一式を `src/bunri/pocket/bundle/` に入れる
  - CI を「作るだけ」から「入っている一式と比べる」に切り替える
- 対象外:
  - 稼働中の Pocket の API・保存形式・動作の変更(`pocket/src/`、`pocket/public/`、`pocket/wrangler.jsonc`、`pocket/schemas/`、`pocket/fixtures/protocol-v1/`、`pocket/package-lock.json` は取り込みのまま変えない)
  - 「音源ポケット」の表記の統一、Web 画面の連携ボタン、手で設置した人の切り替え機能、実 Worker に当てる CI の結合テスト
  - 実 Cloudflare での確認そのもの、本番の Workers Builds のつなぎ替え(手順だけ書く)、元リポジトリの後始末、Bunri のリリース

## 方針

### 1. 配置

- Pocket のソースは `pocket/`(TypeScript)。Python のクライアントは今までどおり `src/bunri/pocket/`。名前が似ているので、文書では「`pocket/`(Pocket 本体)」と「`src/bunri/pocket/`(Bunri 側)」と書き分ける。
- 一式は今までどおり `src/bunri/pocket/bundle/`(wheel と Docker の cpu イメージに入る場所)。
- リポジトリの根に wrangler の設定ファイルを置かない。`check_parent_configs` が出力先の親の設定ファイルで止まるため、根に置くと既定の出力先 `out/` で設置できなくなる。
- Node.js が要るのは `pocket/` で作業する人と設置する人だけ。`make setup` / `make web` / `make test` は Node.js を使わない。

### 2. 取り込みと commit の分け方

1. **commit 1(移すだけ)**: `5b7602eeab45eef715abe0dc593ed6c86b1a90f8` を `git archive` で `pocket/` に展開する。入れないのは `docs/plans/`(39 ファイル)と `.github/`(1 ファイル)だけで、ほかは 1 バイトも変えない。期待するファイル数は 174 − 39 − 1 = 134。commit メッセージに、元の commit(40 桁)と入れなかったパスを書く。
   - bunri-pocket を Bunri の clone の remote に足さない。fetch もしない(同じ名前のタグの衝突と、非公開の履歴が push に混ざることを防ぐ)。別の場所の checkout から `git archive` で読むだけにする。
   - 一致は、blob の ID とモードの一覧の比較で確かめる(受け入れ基準 A-1)。
2. **commit 2 以降(変更)**: 次の単位で分ける。順は依存に従う。
   - 一式を作るスクリプト(方針 4)
   - Bunri 側の照合と取り込み(方針 5)
   - 版の検査(方針 6)
   - fixture の写しの解消(方針 7)
   - 手元の入口(方針 11)
   - CI(方針 8)
   - 文書と設定ファイル(方針 9、10)
   - 計画書
3. PR1 は squash せずにマージすることを勧める(移すだけの commit を main の履歴に残す)。

### 3. 出どころの記録: 不要になるものと残すもの

| 守っているもの | これまで | これから |
|---|---|---|
| commit と違う内容(未 commit の変更)から作った一式が配られる | タグの検査、clean の検査、commit の blob からの作り直し | CI が clean な checkout から作り直し、入っている一式とバイト単位で比べる(`--check`) |
| 作っている間の一時的な書き換えの混入 | commit の blob からの作り直し | 同上。手元では、書き出し前の再検査を残す |
| Git の改行変換 | `assertCommittedBytes` | 残す。`.gitattributes` で `pocket/` と一式を `-text` にする |
| 秘密・手元のパスの混入 | `bundleProblems`、別の場所での作り直し(違う `.dev.vars`) | 残す。CI の作り直しでも同じ検査が走る。手元のパスが混ざった一式は CI の作り直しと一致しない |
| 第三者パッケージ、設置用 config の項目 | 許可リスト(TypeScript と Python の両方) | 残す |
| ログインなしの dry-run、binding の検査 | 作成時と `--verify` | 残す |
| 受け渡し中の差し替え | Release notes の SHA-256 と `--manifest-sha256`、`bundle-source.json` | 受け渡しが無くなる。commit に入っている一式がそのまま配布物で、CI の比較が正しさを保証する |
| 設置のたびの一式の照合、wrangler と Node の版の一致 | `verify_bundle` | 残す |
| どのソースから作ったか | `source.commit` / `source.tag` | 「一式を含む commit の `pocket/`」。CI が保証する |

削るもの:
- manifest の `source`
- タグの検査と `--no-tag-check`(Bunri のタグ `vX.Y.Z` は Bunri の版を指すので、残すと別物に一致しうる)
- commit の blob からの作り直し
- `.tar.gz`(作成と取り込みの両方)
- `bundle-source.json`
- `--manifest-sha256`
- タグの CI の成果物

manifest は `schema_version: 1` のまま `source` を外す。旧形の一式は一度も配布していない。Bunri 側は項目の集合を厳密に比べるので、旧形は「項目が違う」で拒否される。

### 4. 一式を作るスクリプト(`pocket/scripts/build-deploy-bundle.ts`、`scripts/lib/deploy-bundle.ts`)

使い方は 3 つにする。

```
npm run bundle:deploy -- --out <ディレクトリ>    # 作業ツリーから作る
npm run bundle:deploy -- --check <一式>          # 作り直して、入っている一式と比べる。何も書かない
npm run bundle:deploy -- --verify <一式>         # 一式だけを検査する(今のまま)
```

- `--out`: 今の `--no-tag-check` の動きを唯一の動きにする(未 commit の変更を含めて作る。それ以外の追跡ファイルは commit とバイト照合。書き出し前に再検査。別の場所で作業ツリーの写しから作り直して比較)。出力は `<ディレクトリ>/bunri-pocket-deploy-vX.Y.Z/` だけ。一時名に書き切ってから移す動きと、上書きしない動きは残す。
- `--check`: `--out` と同じ手順で組み立てと全検査を行い、書き出す代わりに、指定された一式とファイルの集合・中身を比べる。違えば、違うパスを示して終了コード 1(「`make pocket-bundle` を実行して commit します」と添える)。一式のディレクトリが無ければ失敗。
- manifest から `source` を外す。HEAD と未 commit の変更の控えは、作っている間の変化の検出にだけ使い続ける。
- **`pocket/` がリポジトリの根でなくなることへの対応**: `git diff --name-only … HEAD` は、根からのパスで、リポジトリ全体の変更を返す。`--relative` を足し、`pocket/` の中の変更だけを `pocket/` からのパスで得る。`git hash-object --stdin-paths` は、パスを cwd ではなくリポジトリの根から解釈するので、`join(root, path)` の絶対パスを渡す(計画時に、サブディレクトリで相対パスが終了コード 128 で失敗し、絶対パスなら通ることを確認済み)。`git ls-files` は cwd からの相対で動くので、そのままでよい。根の判定(スクリプトの 1 つ上)も変えない。
- 削る関数: `readSource` の公開、`committedEntries`、`writeCommittedFiles`、`readBlob`、`createTarGz`、`tarHeader` と、それらのテスト。
- テスト(`test/node/deploy-bundle.spec.ts`):
  - タグと `.tar.gz` に関するものを削る。
  - 「`pocket/` がリポジトリのサブディレクトリで、`pocket/` の外と中に未 commit の変更がある」場合を足す(外の変更は無関係、中の変更は一式に入る)。
  - `--check` の場合を足す(一致、中身違い、余分なファイル、足りないファイル、ディレクトリ無し、どの場合も何も書かない)。
  - `source` が無い manifest の形を固定する。
- `pocket/LICENSE` は残し、一式に入れる LICENSE は今までどおり `pocket/LICENSE` を読む(根の LICENSE と重複するが、一式の作成が `pocket/` の中で閉じる)。

**OS の違い**: 一式の中身は、追跡ファイルのバイト列、同じ版の esbuild の出力、キー順を固定した JSON だけで、時刻・所有者・モードを持たない。`.tar.gz` を削るので gzip の差も無くなる。macOS と Linux で同じになる見込みだが、PR1 の CI で実際に確かめる(受け入れ基準 A-12)。

### 5. Bunri 側(`src/bunri/pocket/deploy/bundle.py`、`scripts/import_pocket_bundle.py`)

- `_parse_manifest`: 期待する項目から `source` を外す。`Bundle` から `tag` と `commit` を外す。
- `BUNDLE_SOURCE`、`SOURCE_SCHEMA_VERSION`、`source_record` を削る。`load_bundled` は、`BUNDLE_DIR` に対する `verify_bundle(…, manifest_sha256=None)` にする(引数 `source` を外す)。
- `verify_bundle` の `manifest_sha256` 引数は残す(取り込みで、写した先が確かめた元と同じことを確かめるのに使う)。
- `scripts/import_pocket_bundle.py`: 引数は「一式のディレクトリ」か `--check` のどちらか。`--manifest-sha256` と `.tar.gz` の展開(`_extract`)を削る。`_install` は、記録ファイル無しで「前の一式を退避 → 新しい一式を置く → 失敗したら戻す」を保つ。
- `flow.py` と `messages.py` は、`load_bundled` の引数の変更と、`tag` / `commit` を表示している箇所があればその削除だけ。状態ファイルの形は変えない。
- テスト: `tests/pocket_deploy_fakes.py` の `make_bundle` から `source` を外す。`tests/test_pocket_bundle_import.py` と `tests/test_pocket_deploy_cli.py` の `bundle-source.json`、`--manifest-sha256`、アーカイブの場合を直す。`tests/test_pocket_deploy_package.py` は、削る `BUNDLE_SOURCE` を import しているので、それも外す。
- 一式が入った状態でもテストが成り立つようにする: `tests/test_pocket_deploy_process.py` の「一式が入っていません」を確かめるテストは、今は同梱の一式が無いことに頼っている。`bundle=False` のときに、子プロセスの `BUNDLE_DIR` を存在しない一時パスに差し替える(`tests/pocket_deploy_launcher.py`)。残ったログインの片付けの検査はそのまま残す。ほかにも同じ頼り方をしているテストが有れば、同じように直す。
- 足すテスト(Node 不要、JSON を読むだけ): `pocket/package.json` の wrangler の版が、`src/bunri/pocket/deploy/npm/package-lock.json` の版と同じ。

### 6. 作り直し忘れと、版の上げ忘れ

- **作り直し忘れ**: PR2 以降、CI の Pocket ジョブが `--check` で止める。手元では `make pocket-bundle`(作って取り込む)と `make pocket-bundle-check`。Git のフックは足さない。
- **版の上げ忘れ**: `scripts/check_pocket_bundle_version.py --base <rev>`(標準ライブラリだけ)を足し、CI の Pocket ジョブで動かす。
  - 比べる相手は、Pull Request ではマージ先の先頭、main への push では push の前の commit。Bunri は clone した main をそのまま使う人がいるので、main に載った一式はすべて利用者に届きうる。リリースのタグとではなく、直前の main と比べる。
  - 規則: base と今の manifest の `files` が違えば、`app.version` が base より大きいこと。`files` が同じなら何も求めない(wrangler の版だけの変化では上げない)。
  - base に一式が無ければ合格(最初の一式)。base に有って今は無ければ失敗。base も今も無ければ合格(PR1 の間)。
- **最初の一式の版**: 0.7.1 のまま。Pocket の中身は v0.7.1 から変わらない。
- Pocket 用のタグは作らない。Pocket の版は `pocket/package.json` と manifest にあり、Bunri の Release notes に書く。

### 7. 契約 fixture の二重の写しの解消

- **写しを削る**: `tests/fixtures/bunri_pocket_protocol_v1/` の `schemas/`、`valid/`、`invalid/`、`media/`、`UPSTREAM.md` と、`scripts/sync_pocket_protocol_snapshot.py` を削る。Python のテストは `pocket/schemas/` と `pocket/fixtures/protocol-v1/` を直接読む。
- **stable の golden**: `stable/` の中身(`*.input.json` と `*.stable.json`)を `pocket/fixtures/stable-json-v1/` に `git mv` で移し、短い README(各 golden の入力の説明。今の UPSTREAM.md の該当部分)を置く。golden は 1 か所だけにして、両方の言語から確かめる。
  - TypeScript: `pocket/test/node/stable-json-golden.spec.ts` を足し、`stableJson(入力)` が golden とバイト単位で同じことを確かめる(`manifest-v1` と `library-v1` の入力は `fixtures/protocol-v1/valid/`、`non-finite` は JavaScript の値)。
  - Python: `tests/test_pocket_protocol.py` が同じファイルを読む。Node は使わない。
  - golden を足す・作り直すための小さな書き出し(`npm run golden:stable-json`。spec と同じ入力の列挙を使う)を 1 つ置く。`pocket/package.json` の変更は、この `scripts` の 1 行だけ。
- **Bunri のもの**: `generated/`(Bunri の生成器の golden)は今の場所に残す。
- 移す前に、今の写し(記録は別の commit)と `pocket/` の fixture を `diff -r` で比べる。差があり、Python のテストが `pocket/` の fixture で落ちるなら、契約のずれなので止まって報告する。
- `git grep -n bunri_pocket_protocol_v1` で参照をすべて洗い、直す。
- Docker の dev イメージは `src` と `tests` しか写していない。dev ステージに `pocket/fixtures`、`pocket/schemas`、`pocket/package.json` の COPY を足す(Python のテストが読む分だけ)。

### 8. CI(`.github/workflows/ci.yml` の 1 ファイル)

- ジョブは 3 つ。workflow の `paths:` は使わない(動かなかった必須チェックが保留のままになるため)。
  - `changes`: 変更の判定だけ。第三者の action は使わず `git diff` で決める。
  - `test`: 今の Python のジョブ。中身は変えず、常に動かす(`pocket/` の fixture を読むので、Pocket の変更でも動く)。
  - `pocket`: `needs: changes`、`if: needs.changes.outputs.pocket == 'true'`。
- 足す action は GitHub 公式の `actions/setup-node` だけ(元の CI と同じ版。`node-version-file: pocket/.node-version`、`cache-dependency-path: pocket/package-lock.json`)。workflow に `permissions: contents: read` を付ける。CI は Cloudflare の認証情報を受け取らない。
- `changes` の判定:
  - base は、Pull Request では `HEAD^1`(checkout されるマージ commit の第 1 親)、push では push の前の commit。base が取れないときは `pocket=true`(安全側)。
  - 対象のパス: `pocket/`、`src/bunri/pocket/bundle/`、`src/bunri/pocket/deploy/npm/`、`.github/workflows/`、`scripts/check_pocket_bundle_version.py`、`.gitattributes`。契約を共有する fixture は `pocket/fixtures/` にあるので `pocket/` に含まれる。
  - イベントの値は `env:` で渡し、`run:` に直接埋め込まない。
  - `actions/checkout` は既定で最新の 1 commit しか取らないので、`changes` と `pocket` は `fetch-depth: 0` にする(`test` は変えない)。
  - `changes` は `pocket` に加えて `base` も出力する。base が取れなかったときの `base` は `HEAD^1`(それも無ければ空)にする。`pocket` ジョブは、それを手順 5 の `$BASE` に使い、計算し直さない。

  ```sh
  if [ "$EVENT_NAME" = pull_request ]; then base=$(git rev-parse HEAD^1); else base=$BEFORE; fi
  git cat-file -e "${base}^{commit}" 2>/dev/null || base=""
  if [ -z "$base" ] || ! git diff --quiet "$base" HEAD -- $POCKET_PATHS; then pocket=true; else pocket=false; fi
  [ -n "$base" ] || base=$(git rev-parse --verify --quiet HEAD^1) || base=""
  ```
- `pocket` の手順(作業ディレクトリは `pocket/`):
  1. `npm ci`
  2. `npm run typecheck`
  3. `npm test`
  4. 一式の検査
     - PR1: `npm run bundle:deploy -- --out "$RUNNER_TEMP/deploy-bundle"` を実行し、manifest の SHA-256 を Summary に出す。
     - PR2 で切り替え: `npm run bundle:deploy -- --check ../src/bunri/pocket/bundle`
  5. `python3 ../scripts/check_pocket_bundle_version.py --base "$BASE"`
- 一式がまだ無い間は、4 が「作って検査するだけ」になる。「一式が無ければ飛ばす」という条件分岐は置かない(入った後に消えても気づけなくなるため)。切り替えは PR2 の workflow の 1 行で、レビューで見える。
- **後で必須チェックにする場合**: ジョブの `if` で skip されたジョブは成功として扱われるので、`changes`・`test`・`pocket` の 3 つを必須にすればよい(`changes` が落ちたときに `pocket` が skip で通るのを、`changes` 自身の失敗で止める)。まとめ役のジョブは今は足さない。

### 9. ファイルの扱い

| 対象 | 扱い |
|---|---|
| `docs/plans/`(39) | 入れない。元のリポジトリに記録として残る |
| `.github/workflows/ci.yml` | 入れない。内容は Bunri の ci.yml の `pocket` ジョブに移す(タグの成果物は削る) |
| `pocket/.gitignore` | そのまま残す |
| 根の `.gitignore` | `.env`、`.env.*`、`.dev.vars`、`.dev.vars.*`、`!.dev.vars.example`、`node_modules/`、`.wrangler/` を足す。PR1 の間だけ `/src/bunri/pocket/bundle/` も足す(確認に合格する前に一式を誤って commit しないため。PR2 で外す) |
| `.gitattributes`(新規) | `/pocket/** -text` と `/src/bunri/pocket/bundle/** -text` |
| `pocket/LICENSE` | 残す(一式に入れる) |
| `pocket/mise.toml`、`pocket/.node-version`、`pocket/.dev.vars.example` | 残す。根には置かない |
| `pocket/package.json` の `cloudflare.bindings` | 残す(動作に関係しない。消すのは範囲外) |
| `.dockerignore` | `pocket/node_modules/`、`pocket/.wrangler/`、`**/.dev.vars`、`**/.dev.vars.*`、`**/.env`、`**/.env.*` を足す |
| `Dockerfile` | dev ステージに方針 7 の COPY を足すだけ。cpu / cuda は変えない |
| `pyproject.toml` | `[tool.pytest.ini_options]` に `testpaths = ["tests"]` を足す(`pocket/` を収集の対象にしない)。wheel の設定は変えない(`pocket/` は wheel に入らない) |
| `tests/test_pocket_deploy_package.py` | wheel の中身が `bunri/` と dist-info だけであることを足す |
| `THIRD_PARTY_NOTICES.md` | PR1: `pocket/` の開発用の依存は `pocket/package-lock.json` に記録し、Bunri に同梱しない旨を 1 段落。PR2: 一式に第三者のパッケージが無い(`bundled_packages` が空)旨 |

### 10. 文書

- `pocket/README.md`:
  - 削る: 「Deploy to Cloudflare」の節とボタン、「更新の受け取り方」(upstream からの取り込み)、複製リポジトリを前提にした記述(必要なものの GitHub アカウント、トラブルシューティングの該当行、「プレビュー URL」の複製の段落)、「実環境検証待ち」のうちボタンと複製に関するもの。
  - 書く: 設置と更新は Bunri から行うこと。PR1 の時点では「設置用の一式がまだ入っていないため、Bunri からの設置はまだ使えない」と正直に書き、PR2 で直す。
  - 残す: 製品の使い方(費用、3 値の生成、初回ウィザード、パスワード、PWA、曲名検索、L/R、復旧手順、Custom Domain、使用量アラート)。表記は変えない(範囲外)。
  - 開発者向けの節は `make pocket-dev` / `make pocket-test` に合わせる。Bunri へのリンクは相対パスにする。
- `pocket/docs/deploy-bundle.md`: manifest の表から `source` を外す。「Release notes の値と照合」を「CI の作り直しとの比較」に書き換える。「作り方と検査」を方針 4 の 3 つの使い方に合わせる。`--out` では一時的な変更が入りうることと、それを CI の `--check` が見つけることを書く。
- `pocket/docs/releasing.md`: 「Pocket の版の上げ方」に書き直す。内容は次の 4 点。
  - `pocket/` で `npm version X.Y.Z --no-git-tag-version` → `make pocket-bundle` → 同じ Pull Request で commit する。
  - タグと Release は Bunri に一本化する。Pocket のタグは作らない。
  - Bunri の Release notes に、入っている Pocket の版と利用者に必要な操作を書く。
  - wrangler の版は、`pocket/package.json` と Bunri 側の lockfile を同じ Pull Request で上げる。
- `pocket/docs/phase1a-manual-setup.md`: 冒頭の「Deploy to Cloudflare を使わずに」と、Workers Builds に触れる文を今の構成に合わせる。コマンドは `pocket/` で実行する前提を冒頭に書く。
- `pocket/docs/protocol-v1.md`: 非公開のリポジトリを指すリンクがあれば直すだけ。
- 根の `README.md`: 「Bunri Pocket へ同期する」に、Pocket 本体が `pocket/` にあることと `pocket/README.md` へのリンクを 1〜2 文。開発者向けに `make pocket-dev` / `make pocket-test` と Node.js 24.20.0 が要ること、Bunri だけを使うなら Node.js は要らないことを書く。設置コマンドの利用者向けの案内は足さない。
- 文書の文言を固定している Pocket のテストがあれば、削った節に関する部分だけを新しい文言に合わせる。

### 11. 手元で動かす入口(根の `Makefile`)

| ターゲット | すること |
|---|---|
| `pocket/node_modules/.package-lock.json`(ファイルの規則) | `pocket/package-lock.json` より古いときだけ `cd pocket && npm ci` |
| `pocket-dev` | 初回だけ fixture を投入して `.dev.vars` を作り、`npm run dev`(wrangler dev)を起動する |
| `pocket-test` | `cd pocket && npm run typecheck && npm test` |
| `pocket-bundle` | 一時ディレクトリに `--out` で作り、`uv run python scripts/import_pocket_bundle.py <一式>` で `src/bunri/pocket/bundle/` に入れ、一時ディレクトリを消す |
| `pocket-bundle-check` | `cd pocket && npm run bundle:deploy -- --check ../src/bunri/pocket/bundle` |

`pocket-dev` の動き:

- `pocket/.dev.vars` が有れば(symlink でも)、何も投入せず、何も書かずに起動だけする。
- 無ければ、`npm run seed:fixture -- --local --write-dev-vars` を実行してから起動する。
- `seed-fixture-auth.ts` に `--write-dev-vars` を足す。
  - `--local` のときだけ受け付け、`--remote` との併用は拒否する。
  - 投入の前に、ローカルの `_system/auth.json` と `_system/login_throttle.json` の両方を読む。どちらかに fixture と違う内容が有れば、どちらにも何も書かずに止まり、消してよければ `cd pocket && npm run seed:fixture` を実行するか `.wrangler/` を消すよう案内する(`.dev.vars` が無いだけで、手元の認証と試行制限の状態を上書きしないため。初回設定の途中では、`auth.json` が無く `login_throttle.json` だけが有る)。それぞれが、無い、または fixture と同じなら続ける。読み取れたかどうかが分からない失敗でも止まる。
  - ローカルの R2 への投入が両方成功した後に、公開 fixture の値で `pocket/.dev.vars` を `wx`(既に有れば失敗)で作る。投入が失敗したら作らない(次の実行でやり直せる)。
  - フラグ無しの動き(`.dev.vars` を作らない。ローカルの認証の状態は確かめずに投入する)は変えない。テストを足す(違う `auth.json` が有れば何も書かない、`auth.json` が無く違う `login_throttle.json` が有れば何も書かない、どちらも同じか無ければ続ける、片方の投入に失敗した後の再実行で完了する、を含む)。
- 本番の資源に触れない: 投入は `--local` 固定、起動は `wrangler dev` の既定(ローカル)で、`--remote` を渡さない。Cloudflare へのログインは要らない。
- `.dev.vars` を残したままローカルの状態(`pocket/.wrangler/`)を消した場合は、`cd pocket && npm run seed:fixture` を手で実行する(README に 1 文)。

### 12. Pull Request の分け方と、一式を入れる時点

- **PR1**: 取り込みと、方針 2〜11 のすべて。一式は入れない。マージしても、利用者の動きも本番も変わらない(一式が無いので設置は「一式が入っていません」のまま)。
- **実 Cloudflare での確認**(別に承認): PR1 のマージ後、`cd pocket && npm run bundle:deploy -- --out <dir>` で作った一式を `--bundle DIR` に渡し、検証用の別名で行う。更新の確認に使う版違いの一式は、使い捨ての作業ツリーで版だけを上げて(commit せずに)作れる。
- **PR2**(確認に合格した後): `make pocket-bundle` の結果を commit する。あわせて次を行う。
  - 根の `.gitignore` の一時的な 1 行を外す。
  - CI を `--check` に切り替える。
  - pytest に「一式が入っていて `load_bundled` に通り、版が `pocket/package.json` と同じ」を足す(条件つきにしない)。`tests/test_pocket_deploy_package.py` の「有れば」も無条件にする。
  - `THIRD_PARTY_NOTICES.md` と `pocket/README.md` の状態の記述を直す。

### 13. 本番の Workers Builds のつなぎ替え(利用者が Cloudflare の画面で行う。実装には含めない)

- **つなぎ替えるまで**: 本番は、bunri-pocket の main から最後に deploy された版(v0.7.1)のまま動く。Bunri の main へのマージでは本番は変わらない。bunri-pocket の main に push すると今までどおり本番が deploy されるので、つなぎ替えまで bunri-pocket の main には何も入れない。
- **前提の確認**: 元のリポジトリで、main と取り込む commit の間に `src/`・`public/`・`wrangler.jsonc`・`package-lock.json` の差が無いこと(計画時に確認済み。つなぎ替え後の最初の deploy が、今と同じ Worker になる)。
- **手順**:
  1. Cloudflare の GitHub 連携に、Bunri のリポジトリへのアクセスを許可する。
  2. Worker のビルドの設定で、今の接続を切断する(切断しても Worker は動き続ける。自動の deploy が止まるだけ)。
  3. Bunri のリポジトリを選ぶ。
     - 本番ブランチ: `main`
     - Root directory: `pocket`
     - ビルド: `npm ci && npm run typecheck && npm test`
     - deploy: `npx wrangler deploy`
     - Build watch paths: `pocket/` の下だけを含める
     - 本番以外のブランチのビルド: 無効(public のリポジトリなので必ず)
  4. Worker の名前が `pocket/wrangler.jsonc` の `name`(`bunri-pocket`)と同じことを確かめる。
  5. 次に `pocket/` を変える push(または画面からの手動のビルド)で、ビルドと deploy が成功することを確かめる。PWA の設定画面の版、3 つの Secret の名前、曲が残っていることも確かめる。
- **戻し方**: deploy した版に問題があれば、Cloudflare の画面で前の版に戻す。接続を戻すなら、切断して bunri-pocket を選び直す(Root directory は空)。このため、つなぎ替えを確かめ終えるまで、元のリポジトリは archive しない。
- **つなぎ替えた後**: Bunri の main に `pocket/` の変更をマージすると本番に deploy される(今までの bunri-pocket の main と同じ意味になる)。

## タスク分解

| # | タスク | 依存 |
|---|---|---|
| 1 | `5b7602eeab45eef715abe0dc593ed6c86b1a90f8` のファイル数(174、うち docs/plans 39)を確かめる。`pocket/` に展開し、`docs/plans/` と `.github/` を除いて、無変更で commit する(方針 2)。一致を確かめる | - |
| 2 | 一式を作るスクリプト: `source`・タグ・blob からの作り直し・`.tar.gz` を削る。`git diff` に `--relative`。`--check` を足す。spec を直す(方針 4) | 1 |
| 3 | Bunri 側: manifest の形、`bundle-source.json` と `--manifest-sha256` と展開の削除、`_install` の簡略化、関連テスト、wrangler の版の一致のテスト(方針 5) | 1 |
| 4 | `scripts/check_pocket_bundle_version.py` と `tests/test_pocket_bundle_version.py`(方針 6) | - |
| 5 | fixture: 写しと `pocket/` の差の確認、golden の移動、golden の spec と書き出し、Python のテストの参照先の変更、写し・同期スクリプト・UPSTREAM.md の削除、Dockerfile の dev ステージ(方針 7) | 1 |
| 6 | `seed-fixture-auth.ts` の `--write-dev-vars` とテスト。`Makefile` の 4 ターゲットと `npm ci` の規則(方針 11) | 1、2、3 |
| 7 | CI: `changes` と `pocket` を足す。`test` は変えない(方針 8) | 2、4 |
| 8 | `.gitignore`、`.gitattributes`、`.dockerignore`、`pyproject.toml`、wheel のテスト、`THIRD_PARTY_NOTICES.md`(方針 9) | 1 |
| 9 | 文書: `pocket/README.md`、`pocket/docs/` の 4 つ、根の `README.md`(方針 10) | 2、3、6 |
| 10 | 受け入れ基準 A の確認。差分の privacy 検査。計画書の commit。push と PR1 の作成は実装担当ではなく、検収の後に依頼した側が行う。A-12 の Linux 側と A-13 の CI の成功は、push の後に依頼した側が確かめる | 2〜9 |
| 11 | (PR2。実 Cloudflare での確認に合格し、承認を得た後)`make pocket-bundle` の結果の commit、`.gitignore` の 1 行の削除、CI の `--check` への切り替え、無条件のテスト、文書の状態の更新 | PR1 のマージ、確認の合格 |

## 完了条件・受け入れ基準

### PR1

- [ ] **A-1 取り込みの一致**: 次の `diff` が空で、行数が 134。`$POCKET_SRC` は元の checkout、`$SRC` は 40 桁、`$IMPORT` は移すだけの commit、`$TAB` はタブ 1 文字。
  ```sh
  diff <(git -C "$POCKET_SRC" ls-tree -r "$SRC" | grep -v -e "${TAB}docs/plans/" -e "${TAB}\.github/") \
       <(git ls-tree -r "$IMPORT:pocket")
  ```
- [ ] **A-2 動作に関わるファイルを変えていない**: 次が空。`pocket/package.json` の差分は `scripts` の 1 行だけで、`version` は `0.7.1`。
  ```sh
  git diff "$IMPORT" HEAD -- pocket/src pocket/public pocket/wrangler.jsonc pocket/schemas pocket/fixtures/protocol-v1 pocket/fixtures/auth-v1 pocket/package-lock.json
  ```
- [ ] **A-3**: `git remote -v` に bunri-pocket が無い。`git tag -l` が作業の前後で同じ。
- [ ] **A-4**: `cd pocket && npm ci && npm run typecheck && npm test` が成功する(golden の spec と、サブディレクトリの場合のテストを含む)。
- [ ] **A-5**: clean な作業ツリーで `npm run bundle:deploy -- --out "$tmp"` が成功する。`$tmp` に有るのは `bunri-pocket-deploy-v0.7.1/` だけ(`.tar.gz` 無し)。その `manifest.json` に `source` が無く、`bundled_packages` が `[]`。
- [ ] **A-6**: `npm run bundle:deploy -- --check "$tmp/bunri-pocket-deploy-v0.7.1"` が成功する。一式の写しの `public/index.html` を 1 バイト変えたものに対しては、そのパスを示して終了コード 1 になり、どこにも書き込まない。
- [ ] **A-7**: リポジトリの根のファイル(`README.md` など)に未 commit の変更がある状態でも、A-5 と同じ manifest の SHA-256 になる。
- [ ] **A-8 Python 側が TypeScript の一式を受け付ける**: 次が版(`0.7.1`)を出力する。
  ```sh
  uv run python -c "import sys, pathlib; from bunri.pocket.deploy.bundle import verify_bundle; from bunri.pocket.deploy.tools import locked_wrangler_version as w, locked_node_minimum as n; print(verify_bundle(pathlib.Path(sys.argv[1]), wrangler_version=w(), node_minimum=n(), manifest_sha256=None).app_version)" "$tmp/bunri-pocket-deploy-v0.7.1"
  ```
- [ ] **A-9**: `uv run pytest -q -n auto` が成功する。`node` と `npm` を必ず失敗する偽物に差し替えた PATH でも、次が成功する。
  ```sh
  uv run pytest -q tests/test_pocket_protocol.py tests/test_pocket_bundle_import.py tests/test_pocket_bundle_version.py
  ```
  手元の準備は `uv sync --frozen --extra web`(CI の `test` と同じ)。さらに、`make pocket-bundle` で一式を置いた状態でも `uv run pytest -q -n auto` が成功する(確かめた後、置いた `src/bunri/pocket/bundle/` を消す。無視の設定に入っているので、作業ツリーは clean のまま)。
- [ ] **A-10 削ったものが残っていない**: 次が 0 件(計画書を除く)。
  ```sh
  git grep -n -e bundle-source -e manifest-sha256 -e no-tag-check -e sync_pocket_protocol_snapshot -- . ':!docs/plans'
  ```
  あわせて、`git ls-files tests/fixtures/bunri_pocket_protocol_v1` が `generated/` の 2 ファイルだけ。
- [ ] **A-11 一式を入れていない**: `git ls-files src/bunri/pocket/bundle | wc -l` が 0。根に `wrangler.jsonc` / `wrangler.json` / `wrangler.toml` が無い。
- [ ] **A-12 OS の違い**: PR1 の CI(Linux)の Summary に出た manifest の SHA-256 が、作業ブランチの最終の commit を macOS で `--out` した一式の値と同じ。CI は Pull Request のマージ commit を checkout するので、比べる前に、両方の commit の `git rev-parse <commit>:pocket` が同じことを確かめる。違えば止まって報告する。
- [ ] **A-13 CI**: PR1 で `changes`・`test`・`pocket` が成功する。判定を手元で確かめる。根の `README.md` だけを変えた commit では次が終了コード 0(= `pocket=false`)、`pocket/` のファイルを変えた commit では 1。
  ```sh
  git diff --quiet HEAD~1 HEAD -- <方針 8 のパス>
  ```
- [ ] **A-14 版の検査**(`tests/test_pocket_bundle_version.py`):
  - base に一式なし、今は有る → 0
  - base にも今も一式なし(PR1 の状態) → 0
  - `files` が同じ → 0
  - `files` が違い版が同じ → 1
  - `files` が違い版が上がった → 0
  - `files` が違い版が下がった → 1
  - base に有って今は無い → 1
- [ ] **A-15 `make pocket-dev`**:
  - (a) `pocket/.dev.vars` が無く、wrangler にログインしていない状態で実行すると、`.dev.vars` ができて loopback で起動する。別の端末で `cd pocket && npm run smoke -- --base-url http://127.0.0.1:8787 --upload-token-stdin`(fixture のトークン)が成功する。
  - (b) もう一度実行しても `npm ci` と投入は走らず、`.dev.vars` の SHA-256 が変わらない。
  - (c) 自分で書いた `.dev.vars` が有る状態で実行しても、そのファイルは 1 バイトも変わらない。
  - (d) fixture と違う `auth.json` か `login_throttle.json` の一方でもローカルの R2 に有り、`.dev.vars` が無い状態で実行すると、起動せずに失敗し、`auth.json` も `login_throttle.json` も変わらず、`.dev.vars` もできない。
- [ ] **A-16 無視の設定**: 次がすべて成功する。
  ```sh
  git check-ignore -q .env
  git check-ignore -q pocket/.env.local
  git check-ignore -q pocket/.dev.vars
  git check-ignore -q src/bunri/pocket/bundle/manifest.json
  ! git check-ignore -q pocket/.dev.vars.example
  ```
- [ ] **A-17 文書**: `git grep -n -e "shimabox/bunri-pocket" -e "Deploy to Cloudflare" -- README.md pocket` が 0 件(計画時に、該当は `pocket/README.md` と `pocket/docs/` だけで、A-2 で変えないファイルには無いことを確認済み)。`pocket/README.md` に、PR1 の時点では Bunri からの設置がまだ使えないことが書いてある。
- [ ] **A-18**: `tests/test_pocket_deploy_package.py` が成功する(wheel に `pocket/` のファイルが無い)。`tests/test_dockerfile.py` が成功する。
- [ ] **A-19**: push の前に、公開する最終の HEAD について、ベース SHA から HEAD までの**すべての commit の差分**(`git log -p`。移すだけの commit の 134 ファイルを含む)、commit メッセージ、作成者の情報を検査し、秘密・個人環境のパス・アカウントの ID・私的なリンクと、これまで Bunri の public の履歴に無い個人名・メールアドレスが無いことを確かめた。途中の commit にだけ有って後で消したものも該当とする。該当があれば push せずに止まって報告する。履歴を整理した場合は、整理した後の HEAD でやり直す。

### PR2

- [ ] **B-1**: `make pocket-bundle` の後、`git status --short` に出るのは `src/bunri/pocket/bundle/` だけ。`make pocket-bundle-check` が成功する。
- [ ] **B-2**: CI の `pocket` ジョブの `--check`(Linux)が、macOS で作って commit した一式に対して成功する。版の検査も成功する(base に一式なし)。
- [ ] **B-3**: `uv run pytest -q -n auto` が成功し、「一式が入っていて検査に通る」テストが skip されていない。
- [ ] **B-4**: `git check-ignore -q src/bunri/pocket/bundle/manifest.json` が失敗する(一時的な無視を外した)。
- [ ] **B-5**: 一式の `manifest.json` の `app.version` が `pocket/package.json` の `version` と同じ。
- [ ] **B-6**: push の前に、一式の差分に秘密と個人の情報が無いことを確かめた(作成時の検査に加えて)。

## 未確定事項・リスクと判断の委ね方

| 項目 | 内容 | 実装時の扱い |
|---|---|---|
| 取り込む commit | `5b7602eeab45eef715abe0dc593ed6c86b1a90f8`。計画時に、ファイル数 174(docs/plans 39、.github 1)を確認済み | 違っていれば止まって報告 |
| macOS と Linux で一式が違う | 同じになる見込みだが未確認 | A-12 で確かめる。違えば、違うファイルを特定して止まって報告(選択肢: 原因を直す / Linux で作ったものを正にする。後者は利用者が決める) |
| 写しと `pocket/` の fixture の差 | 計画時に、`schemas/`・`valid/`・`invalid/`・`media/` の中身が同じことを確認済み | 違いが出たら止まって報告 |
| `Dockerfile` と `tests/test_dockerfile.py` | 全文が資料に無い | 担当が判断。dev ステージに COPY を足し、テストが並びを固定していれば合わせる。cpu / cuda の中身を変える必要が出たら報告 |
| Pocket のテストが、文書・CI のファイル・README の文言を固定している | 資料に無い | 担当が判断。削った節と移した場所に関する部分だけを直す。Worker の動作のテストを変える必要が出たら、止まって報告 |
| `flow.py` / `messages.py` の `tag` / `commit` の利用 | grep では見当たらないが、全文は資料に無い | 担当が判断(表示から外すだけ)。状態ファイルの形を変える必要が出たら報告 |
| `.dev.vars` の `SETUP_TOKEN_HASH` | fixture に値が有るか不明 | 担当が判断。fixture に有ればそれ、無ければ `vitest.config.ts` と同じ公開のテスト値を使う。2 値だけで `wrangler dev` が起動するなら 2 値でもよい |
| golden の置き場所 | `pocket/fixtures/stable-json-v1/` を推奨 | 担当が判断。既存の spec が `fixtures/` を列挙していて壊れるなら、列挙の側を合わせる |
| `schema_version` | 1 のまま `source` を外すと決定(旧形は未配布で、旧形の一式は項目の違いで拒否される) | 変えない |
| `npm ci` の規則 | 隠し lockfile の時刻で判定する | 担当が判断。A-15(b)を満たせば、判定の方法は変えてよい |
| push の base が取れない場合 | 強制 push など | `pocket` は動かす。版の検査は `HEAD^1` と比べる。それも無ければ(`--base` が空なら)注記を出して合格。空でないのに読めない `--base` は失敗 |
| 計画書の置き場所 | `docs/plans/2026-12-28-merge-pocket/` | 決定済み |
| PR1 のマージの仕方 | squash すると、移すだけの commit が main に残らない | マージする人が決める。推奨は squash しない |
| `docs/plans` | 入れないと決定。元のリポジトリに非公開の記録として残る | 入れない |
| Workers Builds が `pocket/.node-version` を読むか | 資料に無い | 実装の範囲外。つなぎ替えのときに、ビルドのログの Node.js の版を利用者が確かめる |
| Workers Builds での `npm test` | 一式を作るスクリプトのテストは Git と wrangler を使う。Workers Builds の環境で動くかは未確認。落ちても deploy されないだけで、本番は前の版のまま動く | 実装の範囲外。つなぎ替えの最初のビルドで確かめる。落ちたら、原因を直すか、Workers Builds のビルドのコマンドを見直す(テストは Bunri の CI で動いている) |
| 止まる条件(共通) | 方針の対象外に手を入れないと進めない(A-2 が保てない)、privacy 検査に該当がある、認証情報や既存の資源を守る検査を弱めないと通らない | 止まって報告 |

## 公開経路

1. **PR1**: 作業ブランチ → privacy 検査 → push(この時点で Pocket のソースが公開される)→ Pull Request → CI(`changes`・`test`・`pocket`)→ レビュー → main へマージ。利用者の動きと本番は変わらない。
2. **本番のつなぎ替え**(利用者の作業、別に承認): PR1 のマージ後すぐに行うと決定。手順は方針 13。次に `pocket/` を変える Pull Request をマージする前に終える。それまで bunri-pocket の main には何も入れない。
3. **実 Cloudflare での確認**(別に承認): PR1 の main で作った一式を `--bundle DIR` に渡し、検証用の別名で設置と更新を確かめる。
4. **PR2**(別に承認、3 に合格した後): 一式を入れる → CI(`--check` と版の検査)→ マージ。ここで初めて、main を使う人が `bunri pocket deploy` / `update` を使える。
5. **Bunri のリリース**(別に承認): Bunri の版を上げ、タグと Release を作る。Release notes に、入っている Pocket の版(0.7.1)と利用者に必要な操作を書く。
6. **元のリポジトリの後始末**(どれも別に承認、2 を確かめ終えた後): README への移転の案内の追記、archive。公開はしない。追記の push は、つなぎ替えの前に行うと本番の deploy を起こすので、必ず後にする。
7. **その後の Pocket の変更**: `pocket/` を変える → 版を上げる → `make pocket-bundle` → 1 つの Pull Request。CI が作り直しとの一致と版の上げ忘れを確かめる。マージすると本番に deploy される(つなぎ替え後)。利用者には Bunri のリリースで届く。
