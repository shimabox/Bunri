# パソコンの Bunri から Bunri Pocket を扱う

Bunri Pocket は、スマートフォンのブラウザーで練習音源を聴くためのアプリです。利用者自身の Cloudflare アカウントで動かします。本体はこのリポジトリの `pocket/` にあり、詳しい使い方は [pocket/README.md](../pocket/README.md) にまとめています。

## 連携と更新

Bunri から連携と更新ができます。連携は、Web 画面の「[Bunri Pocket と連携](web.md)」からもできます。手順は[取扱説明書の「Bunri Pocket を用意する」](https://shimabox.github.io/Bunri/#install)で、画面の写真つきで説明しています。

次のものが必要です。

- Cloudflare のアカウント。R2 の有効化(支払い方法の登録が必要です)と、workers.dev のサブドメインの登録を済ませておきます。
- Node.js 22.19.0 以上(npm を含む)

```bash
uv run bunri pocket deploy -o out          # Cloudflare に Bunri Pocket を設定して、連携する
uv run bunri pocket update -o out          # Bunri から設定した Bunri Pocket を更新する(先に Bunri を新しくします)
uv run bunri pocket deploy-status -o out   # URL、バージョン、更新の有無を見る
```

`update` で更新できるのは、Web 画面の「はじめて使う」か `bunri pocket deploy` で連携し、Bunri と接続している Bunri Pocket だけです。`-o` には連携したときと同じ出力先を指定します。手動で設置した場合は、[pocket/README.md](../pocket/README.md) の「設置と更新」を参照してください。

費用は Cloudflare から利用者に請求されます。無料の枠がありますが、R2 には使いすぎを自動で止める仕組みがありません。

## 接続・同期・削除のコマンド

利用者自身の Bunri Pocket に接続し、生成済みパッケージの MP3 を明示的に同期できます。

```bash
uv run bunri pocket connect https://your-pocket.example -o out
uv run bunri pocket sync '曲名' -o out
uv run bunri pocket sync '曲名' -o out --no-original
uv run bunri pocket sync --all -o out
uv run bunri pocket sync --all -o out --no-original
uv run bunri pocket delete '曲名' -o out
uv run bunri pocket delete --song-id abcdef123456 -o out
uv run bunri pocket delete --select -o out
uv run bunri pocket reset-password -o out
```

## 接続する

Web 画面の「はじめて使う」か `bunri pocket deploy` で連携した場合は接続まで済んでいるので、`connect` は要りません。

`connect` では、アップロードトークン(画面の表示は upload token)を端末で入力します。入力は表示されません。パイプなどの標準入力からは渡せず、端末でない場所から実行すると何も読まずに終了します。Web 画面のヘッダーからも同じ設定で接続できます。

アップロードトークンは `out/.pocket/config.json` に平文で保存されます。設定は `-o` で指定した出力先ごとに分かれます。接続情報を消すには、対象の `out/.pocket/config.json` を削除してください。Web 画面の「Bunri Pocket の設定」の「接続を解除」でも解除できます。

Bunri Pocket への https 接続は、環境変数 `https_proxy` と `no_proxy` に従います。http 接続は loopback に限定して常に直接接続し、`http_proxy` は使いません。

<a name="sync"></a>

## Bunri Pocket へ同期する

`sync` の曲名には、出力先(`-o`。既定は `out/`)の直下にあるフォルダ名を指定します。表示名の検索語ではありません。

同期では次のものを送ります。

- 原曲の MP3(`--no-original` で除外できます)
- `<target>.mp3` と `<target>.backing.mp3`
- L/R がある曲では `<target>.left.mp3` と `<target>.right.mp3`。L/R に分かれていない曲では、L/R について「分かれていない」という判定だけを送ります。

MP3 のタグと曲の識別子は、README の「[外へ送られるもの](../README.md#sent)」を参照してください。

`--no-original` は、今回の同期で原曲の MP3 を新しく送らない指定です。Bunri Pocket にある原曲は削除しません。

身元ファイルに L/R ありと記録されているのに L/R の mp3 が無い曲は同期せず、`bunri lr-split '曲名' --force -o out` での作り直しを案内します。

### 古いバージョンとの組み合わせ

L のみ / R のみを送れるのは、Bunri Pocket 0.3.0 以降に接続しているときだけです。それより前のバージョンの Bunri Pocket には従来どおりの 3 ファイルだけを送り、同期の最後に「この Bunri Pocket は L のみ / R のみに未対応です。Bunri Pocket を更新して再同期すると送られます」と表示します。

古いバージョンの Bunri Pocket へ同期した曲は、Bunri Pocket を更新した後に再同期すると L/R だけが追加で送られます。Web 画面では、その曲が「差分あり」と表示されます。

複数のマシンで Bunri を使い分けている場合、L のみ / R のみを同期した曲は v0.6.0 以前の Bunri から同期・状態確認できません。Bunri 側の検証で停止し、「Pocket の同期に失敗しました」と表示されます。すべてのマシンの Bunri を更新してください。

L/R を同期した後に Bunri Pocket を 0.2.x へ戻すと、その曲は Bunri Pocket で開けず、Bunri の同期も失敗します。Bunri Pocket を再度更新するか、Bunri から曲を削除して再同期してください。

### 旧パッケージ

`.bunri-package.json` のない旧パッケージは同期せず、「再生成が必要」と表示します。元の入力ファイルを指定して `uv run bunri <入力ファイル>` を再実行すると MP3 を再出力できます。`out/.cache/` に同じ入力と target のキャッシュが残っていれば、分離処理は省略されます。一括同期では旧パッケージをすべて報告し、それ以外の有効なパッケージの同期を続けます。

<a name="delete"></a>

## 曲を削除する

`delete` は既定で最終確認を行います。自動化では、対象が確定する safe name(`-o` で指定した出力先の直下にあるフォルダ名。既定は `out/`)または `--song-id` と `--yes` を併用できます。対話選択が必要な `--select` と `--yes` は併用できません。

503、タイムアウト、応答の喪失などで削除の完了を確認できない場合は、同じ song ID の削除を再実行すると安全に収束します。

Bunri Pocket から削除した曲がローカルに残っている場合は `未同期` と表示されます。通常の `uv run bunri pocket sync SAFE_NAME` または Web 画面のアップロード操作で、正式に Bunri Pocket へ復元できます。

## 閲覧パスワードを再設定する

`reset-password` は、Bunri Pocket の閲覧パスワードを忘れたときに使います。`out/.pocket/config.json` のアップロードトークンで認証し、閲覧パスワードだけを決め直します。

- Bunri Pocket 0.4.0 以降が必要です。未対応の Bunri Pocket には更新を案内し、何も送りません。
- 新しいパスワードは 12 文字(Unicode コードポイント)以上です。入力した文字列をそのまま UTF-8 にして鍵を導出し、正規化はしません。見た目が同じでも入力方法によって別の文字列になることがあるため、迷う場合は英数字と記号をおすすめします。平文のパスワードは送らず、PBKDF2 で導出した鍵だけを送ります。
- 成功すると、Bunri Pocket にログインしていたすべての端末がログアウトされます。曲とアップロードトークンは残ります。直前にログインに失敗していた場合は、最大 60 秒待つことがあります。
- 既定で最終確認を行います(`--yes` で省略できます)。パスワードは端末から対話で入力します。引数・環境変数・標準入力からは渡せません。
- 通信の失敗やタイムアウトで応答を確認できない場合、Bunri は Bunri Pocket に結果を問い合わせて、「完了した / 反映されていない / 確認できなかった」を表示します。反映されていない場合と確認できなかった場合は、同じパスワードで再実行してください。
- この操作はロック(Pocket mutation lock)を取りません。同期や削除の最中でも実行できます。
- パスワードなどの秘密はメモリから確実には消せないため、信頼できる端末で実行してください。

## 操作の重なりと中断

同じ出力先での Bunri Pocket への同期と削除は、コマンドと Web 画面で共通のロック(Pocket mutation lock)を使って1つずつ実行されます。連携と更新、Web 画面からの接続先の変更と接続の解除も、同じロックを使います。別の操作が進行中の場合は待機せず拒否されます。

途中で通信に失敗した一括同期はその曲で停止します。同期処理は冪等なので、問題を解消して同じ操作を再実行すると Bunri Pocket の状態へ収束します。
