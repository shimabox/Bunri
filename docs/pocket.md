# パソコンの Bunri から Bunri Pocket を扱う

## Bunri Pocket を設置・更新する

Bunri Pocket は、スマートフォンのブラウザーで練習音源を聴くための、利用者自身の Cloudflare アカウントで動かすアプリです。Bunri から設置と更新ができます。手順は[取扱説明書の「Bunri Pocket を用意する」](https://shimabox.github.io/Bunri/#install)で、画面の写真つきで説明しています。

必要なもの:

- Cloudflare のアカウント。R2 の有効化(支払い方法の登録が必要です)と、workers.dev のサブドメインの登録を済ませておきます
- Node.js 22.19.0 以上(npm を含む)

```bash
uv run bunri pocket deploy -o out          # 設置する(Bunri との接続まで行います)
uv run bunri pocket update -o out          # 設置した Bunri Pocket を更新する(先に Bunri を新しくします)
uv run bunri pocket deploy-status -o out   # URL、バージョン、更新の有無を見る
```

`update` で更新できるのは、`bunri pocket deploy` で設置し、Bunri と接続している Bunri Pocket だけです。`-o` には、設置したときと同じ出力先を指定します。手動で設置した場合は、[pocket/README.md の「設置と更新」](pocket/README.md#設置と更新)を参照してください。

費用は、Cloudflare から利用者に請求されます。無料の枠がありますが、R2 には使いすぎを自動で止める仕組みがありません。

本体はこのリポジトリの `pocket/` にあり、詳しい使い方は [pocket/README.md](pocket/README.md) にまとめています。

## Bunri Pocket へ同期する

利用者自身の Bunri Pocket に接続し、生成済みパッケージの MP3 を明示的に同期できます。`bunri pocket deploy` で設置した場合は接続まで済んでいるので、`connect` は要りません。

```bash
bunri pocket connect https://your-pocket.example -o out
bunri pocket sync '曲名' -o out
bunri pocket sync '曲名' -o out --no-original
bunri pocket sync --all -o out
bunri pocket sync --all -o out --no-original
bunri pocket delete '曲名' -o out
bunri pocket delete --song-id abcdef123456 -o out
bunri pocket delete --select -o out
bunri pocket reset-password -o out
```

`connect` は upload token を端末で入力します(入力は表示されません)。パイプなどの標準入力からは渡せず、端末でない場所から実行すると何も読まずに終了します。Web UI のヘッダーからも同じ設定で接続できます。

`sync` の曲名は表示名の検索語ではなく、`out/` 直下の directory 名です。Bunri Pocket の manifest では入力ファイルの SHA-1 を曲の識別子に使いますが、送信する MP3 は入力ファイルのタグを引き継がず、曲名だけを title に書きます。`--no-original` は今回 original MP3 を新しく送らない指定であり、Pocket にある original を削除しません。Web UI のアップロードは常に original MP3 を含みます。upload token は `out/.pocket/config.json` に平文で保存され、接続先ごとに `-o` で分かれます。Pocket の https 接続は環境変数 `https_proxy` と `no_proxy` に従います。http 接続は loopback に限定して常に直接接続し、`http_proxy` は使いません。接続情報を消すには対象の `out/.pocket/config.json` を削除してください。Web UI の「Bunri Pocket の設定」の「接続を解除」でも解除できます。

同期で送るのは、original(`--no-original` で除外可)、`<target>.mp3`、`<target>.backing.mp3` と、L/R がある曲では `<target>.left.mp3` / `<target>.right.mp3` です。L/R に分かれていない曲は、「分かれていない」という判定だけを送ります。L のみ / R のみを送れるのは、Bunri Pocket 0.3.0 以降に接続しているときだけです。それより前のバージョンの Bunri Pocket には従来どおりの 3 ファイルだけを送り、同期の最後に「この Bunri Pocket は L のみ / R のみに未対応です。Bunri Pocket を更新して再同期すると送られます」と表示します。身元ファイルに L/R ありと記録されているのに L/R の mp3 が無い曲は同期せず、`bunri lr-split '曲名' --force -o out` での作り直しを案内します。

古いバージョンの Bunri Pocket へ同期した曲は、Bunri Pocket を更新した後に再同期すると L/R だけが追加で送られます。Web UI では、その曲が「差分あり」と表示されます。

複数のマシンで Bunri を使い分けている場合、L のみ / R のみを同期した曲は v0.6.0 以前の Bunri から同期・状態確認できません(Bunri 側の検証で停止し、「Pocket の同期に失敗しました」と表示されます)。すべてのマシンの Bunri を更新してください。

L/R を同期した後に Bunri Pocket を 0.2.x へ戻すと、その曲は Bunri Pocket で開けず Bunri の同期も失敗します。Bunri Pocket を再度更新するか、Bunri から曲を削除して再同期してください。

`.bunri-package.json` のない旧パッケージは同期せず「再生成が必要」と表示します。元の入力ファイルを指定して `bunri <入力ファイル>` を再実行すると MP3 を再出力でき、`out/.cache/` に同じ入力と target のキャッシュが残っていれば分離処理は省略されます。一括同期では旧パッケージをすべて報告し、それ以外の有効なパッケージの同期を続けます。

`delete` は既定で最終確認を行います。自動化では対象が確定する safe name または `--song-id` と `--yes` を併用できますが、対話選択が必要な `--select` と `--yes` は併用できません。503、timeout、応答喪失などで削除完了を確認できない場合は、同じ song ID の削除を再実行すると安全に収束します。

`reset-password` は、Bunri Pocket の閲覧パスワードを忘れたときに使います。`out/.pocket/config.json` の upload token で認証し、閲覧パスワードだけを決め直します。

- Bunri Pocket 0.4.0 以降が必要です。未対応の Bunri Pocket には更新を案内し、何も送りません。
- 新しいパスワードは 12 文字(Unicode コードポイント)以上です。入力した文字列をそのまま UTF-8 にして鍵を導出し、正規化はしません。見た目が同じでも入力方法によって別の文字列になることがあるため、迷う場合は英数字と記号をおすすめします。平文のパスワードは送らず、PBKDF2 の derived key だけを送ります。
- 成功すると、Bunri Pocket にログインしていたすべての端末がログアウトされます。曲と upload token は残ります。直前にログインに失敗していた場合は、最大 60 秒待つことがあります。
- 既定で最終確認を行います(`--yes` で省略できます)。パスワードは端末から対話で入力します。引数・環境変数・標準入力からは渡せません。
- 通信の失敗や timeout で応答を確認できない場合、Bunri は Bunri Pocket に結果を問い合わせて、「完了した / 反映されていない / 確認できなかった」を表示します。反映されていない場合と確認できなかった場合は、同じパスワードで再実行してください。
- この操作は Pocket mutation lock を取りません。同期や削除の最中でも実行できます。
- パスワードなどの秘密はメモリから確実には消せないため、信頼できる端末で実行してください。

同じ出力先への Pocket 同期と削除は、CLI と Web で共通の Pocket mutation lock を使って1つずつ実行されます。Web UI からの接続先の変更と接続の解除も、同じ lock を使います。別の操作が進行中の場合は待機せず拒否されます。途中で通信に失敗した一括同期はその曲で停止しますが、同期処理は冪等なので、問題を解消して同じ操作を再実行すると Bunri Pocket の状態へ収束します。Bunri Pocket から削除した曲がローカルに残っている場合は `未同期` と表示され、通常の `bunri pocket sync SAFE_NAME` または Web のアップロード操作で正式に Bunri Pocket へ復元できます。
