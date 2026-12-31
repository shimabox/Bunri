# Bunri

Bunri (分離, "separation") extracts a single instrument stem (guitar by default; bass, drums, vocals, piano also supported) from a song and builds a practice package: the instrument alone, the backing track without it, the original, and an offline HTML player with A-B loop and pitch-preserving slow-down. Separation is completed locally, and the input audio is never sent as-is. Only an explicit Pocket upload sends the separated MP3 files and, by default, an MP3 re-encoded from the original song to Bunri Pocket storage owned by the user. The CLI can omit the original with `--no-original`; the Web UI always includes it. Uploaded MP3 files do not inherit input tags and contain only the song title as their title tag, while the Pocket manifest uses the input file's SHA-1 digest as an identifier. Documentation is in Japanese.

| アップロード | 曲一覧 | 練習プレイヤー |
|---|---|---|
| ![アップロード](docs/images/upload.png) | ![曲一覧](docs/images/web-ui.png) | ![練習プレイヤー](docs/images/player.png) |

音源から特定の楽器パート(まずはギター)の stem を抽出し、練習用パッケージ(その楽器だけ / その楽器を抜いた伴奏 / 原曲 + オフラインで再生できる HTML プレイヤー)を生成するツールです。分離処理はお使いのマシン内で完結し、入力音源がそのまま外部へ送信されることはありません。利用者が CLI の `bunri pocket` または Web UI のアップロード操作を明示的に実行した場合だけ、分離後の MP3 と、既定では原曲を再エンコードした MP3 が、利用者自身の Pocket storage へ送信されます。CLI は `--no-original` で原曲 MP3 を除外でき、Web UI は常に原曲 MP3 を含めます。送信 MP3 は入力ファイルのタグを引き継がず、曲名だけを title に書きますが、Bunri Pocket の manifest には識別子として入力ファイルの SHA-1 が入ります。Web UI も localhost 内だけで動作します。

初めての方は、画面の写真つきの[取扱説明書](https://shimabox.github.io/Bunri/)をご覧ください。Bunri の入れ方から、スマートフォンで聴く方法までを説明しています。

## クイックスタート

対応 OS は Apple Silicon 搭載 Mac(macOS 14 以降)と Linux です。Intel Mac には対応していません。Windows の方は「[Windows で使う](#windows-で使う)」を見てください(WSL2 経由で使えます)。

先に次のものを入れておいてください(初回だけ):

- **Mac**
  - Xcode Command Line Tools: ターミナルで `xcode-select --install` (`git` と `make` が入ります)
  - Homebrew: <https://brew.sh> に書かれている1行のコマンドを実行(ffmpeg の導入に使います)
- **Linux(Ubuntu / Debian)**

  ```bash
  sudo apt update
  sudo apt install -y ffmpeg make git curl build-essential
  ```

Python は不要です(`make setup` が自動で用意します)。

```bash
# 1. リポジトリを取得して移動(ZIP の場合は、展開してできたフォルダへ移動して手順 2 へ)
git clone https://github.com/shimabox/Bunri.git
cd Bunri

# 2. セットアップ(uv / ffmpeg の確認と依存の導入。初回は数分)
#    uv を新しく入れたときは、終わったらターミナルを開き直し、もう一度このフォルダに移動してから手順 3 へ
make setup

# 3. 起動 — ブラウザで画面が開くので、曲をドラッグ&ドロップするだけ
#    (詳しくは「Web UI で使う」、コマンドラインは「使い方(CLI)」を参照)
make web
```

停止はターミナルで Ctrl+C。作った練習パッケージは `out/曲名/` に残り、中の `◯◯.player.html` はサーバーなしでもダブルクリックでそのまま使えます。

`make` が無い環境では `./setup.sh` → `uv run bunri-web` でも同じです。

### 注意事項(自己責任でご利用ください)

- 本ツールは現状のまま・無保証で提供されます。利用は自己責任でお願いします
- 入力は**正当に入手し、処理する権利のある音源だけ**にしてください。私的利用として許される範囲は国・地域と入手経路によって異なります
- 本ツールは分離した stem の公開・販売・共有を許諾するものではありません。出力物をどう扱うかの責任は利用者にあります
- 本ツールは音源の検索・取得・配信機能を持ちません。手元のファイルを手元で処理するだけです
- Bunri が使っているソフトや AI モデルの一部には、非商用の条件があります。そのため、**現在の Bunri は非商用利用を前提としています**。詳細は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) と [MODEL_LICENSES.md](MODEL_LICENSES.md) を参照してください
- 初回の分離時に、分離モデル(約45MB〜、対象楽器による)がこのフォルダ内の `models/` へ自動ダウンロードされます(`BUNRI_MODEL_DIR` 環境変数で変更可能)。登録済みモデルは初回取得時と既存キャッシュ利用時に SHA-256 を検証します。不一致ファイルは削除して停止するため、再実行すると再取得されます。削除方法は「[アンインストール](#アンインストール)」を参照してください
- 分離には Apple Silicon の GPU(MPS)でも1曲あたり数分〜20分程度かかります

## セットアップ(手動でやる場合)

[uv](https://docs.astral.sh/uv/) と ffmpeg を導入済みなら:

```bash
uv sync --extra web   # CLI だけでよければ --extra web は不要
```

## Web UI で使う

ブラウザから音源をドラッグ&ドロップ/アップロードして分離を実行し、完了したらそのまま練習用プレイヤーを開ける、ローカル専用の簡易 Web UI です。コマンドラインに慣れていない方はまずこちらをどうぞ。

```bash
make web
```

これだけで起動します(初回は先に `make setup`)。`make` が無い環境では:

```bash
uv sync --extra web
uv run bunri-web
```

起動すると `http://127.0.0.1:8330/` がブラウザで自動的に開きます(**127.0.0.1 のみで待ち受け**。LAN 公開や認証には対応していません)。画面と API には認証がありません。起動している間は、同じマシンにログインしているほかの利用者も、同じ画面と API を使えます(曲の取得と削除、Bunri Pocket の接続先の変更や閲覧パスワードの再設定を含みます)。ほかの人もログインするマシンでは使わないか、使い終わったらすぐに Ctrl+C で止めてください。

- 音源をドロップ(またはクリックして選択)すると曲名確認欄が出るので、必要なら曲名を編集し、ギター / ベース / ドラム / ボーカル / ピアノから分離する楽器を複数選んでアップロードします。選択した楽器はサーバー側で1件ずつ順番に処理され、ブラウザを閉じてもジョブは継続します
- 曲一覧には Web から登録した曲に加え、同じ出力先へ CLI で生成した検証済みパッケージも表示されます。1曲ごとに楽器別の「待機中 / 処理中(経過時間)/ 完了 / 失敗 / ファイル欠損」が表示され、実在する成果物だけにプレイヤーとダウンロードのリンクが表示されます
- 完了した楽器の「ダウンロード」欄から、「楽器のみ」と「楽器なし」(その楽器を抜いた伴奏)を mp3 / wav で保存できます。ファイル名は「曲名_ギターのみ.mp3」のように分かりやすく、スマホに入れて聴いたり DAW に読み込んだりできます
- 同じ音源(内容が同一)を再アップロードすると、CLI 生成分を含む既存の曲フォルダへ楽器が追加されます。同じ楽器が完了済みなら再分離せず既存の結果を再利用します
- 曲を開いて「この曲を削除」を選ぶと、CLI 生成パッケージも含め、その曲の練習パッケージ、全ジョブ履歴とログ、ほかの曲と共有していないアップロード元とキャッシュをまとめて削除できます。Pocket 接続中は、確認画面で「Bunri Pocket からも削除する」を明示的に選べます。この場合は Bunri Pocket からの削除成功を確認してからローカルデータを削除します。待機中または処理中のジョブを含む曲は削除できません。削除は取り消せないため、確認画面の内容を確認してから実行してください
- 身元ファイルが無い旧形式や身元を安全に確認できないフォルダは、曲カードにせず「再生成が必要なパッケージ」へ名前だけを表示します。同じ音源のフォルダが複数ある場合や、NFC 正規化後に同名となるフォルダがある場合は競合として表示し、削除・再アップロード・Pocket 同期を停止します
- Bunri Pocket に未接続のときは、ヘッダーに「Bunri Pocket に接続」が表示されます。Bunri Pocket の URL と upload token を入力すると、出力先の `.pocket/config.json` に保存されます(CLI の `bunri pocket connect` と同じ設定を共有します)。接続済みのときは、ヘッダーの「Bunri Pocket の設定」から「接続先を変更」で置き換えられます。同期・削除の実行中は変更できません。接続の解除は「Bunri Pocket の設定」の「接続を解除」で行えます。解除しても Bunri Pocket にある曲は消えません。ブラウザが upload token の保存を勧めても、保存しないことをおすすめします(保存先が Bunri の画面になり、Bunri Pocket のものとして扱えないためです)
- 「Bunri Pocket の設定」の「閲覧パスワードを再設定」で、upload token の権限により Bunri Pocket の閲覧パスワードを決め直せます(Bunri Pocket 0.4.0 以降)。パスワードはブラウザの中で鍵に変換され、Bunri のサーバーにも Bunri Pocket にも平文は送られません。成功すると、Bunri Pocket にログインしていたすべての端末がログアウトされます。応答が返らない場合は、Bunri が Bunri Pocket に結果を問い合わせて、完了したかどうかを表示します。ブラウザがパスワードの保存を勧めても、同じ理由で保存しないことをおすすめします。入力した文字列はブラウザのメモリから確実には消せないため、信頼できる端末で操作してください

### 主なオプション

```bash
bunri-web --port 8330       # 待ち受けポート(既定: 8330)
bunri-web -o path/to/out    # 出力先ディレクトリ(既定: out。bunri CLI と共有可能)
bunri-web --no-open         # 起動時のブラウザ自動オープンを無効化
```

同じ出力先で Bunri Pocket に接続済みの場合、Web UI に「Bunri Pocket 連携中」と表示されます。曲ごとの `Pocket にある` / `未同期` / `差分あり` の確認と個別アップロード、出力先の全パッケージを対象にした全曲アップロードを利用できます。CLI 生成パッケージも Web の曲一覧と同期対象の両方に含まれます。Bunri Pocket にだけ残っている曲は、ローカル曲と分けた読み取り専用の「Bunri Pocket にのみある曲」一覧に表示されます。Bunri Pocket にのみある曲を削除する場合は CLI の `--select` または `--song-id` を使います。接続先 URL や upload token は画面や API には表示されません。

### できあがるファイル(ギターの場合)

曲 `song.m4a` を分離すると、`out/song/` に次のファイルができます。

| ファイル | 中身 | 用途 |
|---|---|---|
| `song.guitar.mp3` | ギターだけ | 「ここ何を弾いてる?」を聴き取る |
| `song.guitar.backing.mp3` | ギター抜き(それ以外全部) | 自分のギターを重ねて練習する |
| `song.original.mp3` | 原曲 | 聴き比べ |
| `song.guitar.left.mp3` | ギターの左側に定位した成分(L のみ) | 左右に振り分けられた 2 本のギターを片方ずつ聴き取る |
| `song.guitar.right.mp3` | ギターの右側に定位した成分(R のみ) | 同上(L のみと R のみを足すと「ギターだけ」と同じ音) |
| `song.guitar.player.html` | 練習プレイヤー | 上のトラックを切り替えながら A-B ループ・スロー再生。ダブルクリックで開ける |
| `song.guitar.wav` / `song.guitar.backing.wav` / `song.guitar.left.wav` / `song.guitar.right.wav` | 上の mp3 と同じ音の無圧縮版 | DAW などで編集したいとき用。Web UI のダウンロード欄からも保存可能。練習だけなら不要(消しても OK) |

L のみ / R のみは、ギターの定位(左右の位置)が 2 か所に分かれている曲でだけ作られます。L/R に分かれていない曲では作られず、プレイヤーの「L のみ」「R のみ」ボタンは押せない状態で理由が表示されます。L/R は、Bunri Pocket 0.3.0 以降に接続しているときだけ同期で送られます。それより前のバージョンの Bunri Pocket には従来どおりの 3 ファイルだけを送り、同期の最後に更新を促す案内を表示します。

元の `song.m4a` はそのまま残ります(CLI は読むだけ。Web UI はアップロードした複製を `out/web/uploads/` に保存)。

なぜ wav があるのかというと、Bunri では音声の形式をそろえて安定して処理・再利用できるよう、入力を一度 wav に変換してから分離し、分離結果も wav で受け取るからです。mp3 はそこから「聴く用」に作っています。変換した入力の wav は `out/.cache/` に置かれ、同じ曲で別の楽器を追加するときに再利用されます。

## 使い方(CLI)

ターミナルから直接分離する場合はこちら。Web UI と出力形式は同じです。

```bash
uv run bunri song.mp3
```

実行すると `song.mp3` からギター stem を抽出し、`out/song/` に練習用パッケージ一式を生成します:

```
out/song/
├── song.guitar.wav / .mp3            # ギターのみ
├── song.guitar.backing.wav / .mp3    # ギターなし(それ以外全部)
├── song.guitar.left.wav / .mp3       # L のみ(ギターの左側の成分)
├── song.guitar.right.wav / .mp3      # R のみ(ギターの右側の成分)
├── song.original.mp3                 # 原曲
└── song.guitar.player.html           # オフライン練習プレイヤー
                                      #  (原曲/ギターのみ/ギターなし/L のみ/R のみ切替・
                                      #   ABループ・ピッチ維持スロー再生)
```

`song.guitar.left` / `song.guitar.right` は、ギターの定位が左右 2 か所に分かれている曲でだけ作られます(L/R に分かれていない曲では作られません)。

ファイル名に抽出対象(`guitar` など)が入っているのは、同じ曲を別の `--target` で追加ビルドしたとき(例: `--target vocals` でカラオケ音源を作る)に、同じフォルダへ共存できるようにするためです。`song.original.mp3` だけはどの対象でも同一内容なので共有されます。

中間生成物(正規化済み音声・分離済み stem)は `out/.cache/<入力ファイルのダイジェスト>/` にキャッシュされ、同じ入力・同じオプションでの再実行はスキップされます。

### 主なオプション

```bash
bunri song.mp3 --target vocals             # 抽出対象(既定: guitar)
bunri song.mp3 --model htdemucs_6s.yaml     # 分離モデルを明示指定(失敗時のフォールバックなし)
bunri song.mp3 --device cpu                 # auto(既定) | cpu | mps | cuda
bunri song.mp3 --no-mp3                     # wav のみ出力(mp3 変換をスキップ)
bunri song.mp3 --no-cache                   # キャッシュを無視して全段再計算
bunri song.mp3 -o path/to/out               # 出力先ディレクトリ
```

`--device` に `mps`/`cuda` を明示した場合、そのデバイスが実際に使えるか確認したうえで、使えなければ黙って CPU 等へフォールバックせずエラーになります(`auto` は従来どおり利用可能な最良のデバイスを自動選択します)。

### 抽出対象(--target)

| target | 既定モデル | 備考 |
|---|---|---|
| `guitar`(既定) | ギター特化 Mel-Band Roformer(becruily) | 実測比較で選定(ボーカル混入が htdemucs_6s の 1/3) |
| `bass` | htdemucs_6s(6-stem Demucs) | 専用モデルなし。6 stem 分離から該当パートを抽出 |
| `drums` | htdemucs_6s(6-stem Demucs) | 専用モデルなし。6 stem 分離から該当パートを抽出 |
| `vocals` | vocals_mel_band_roformer | カタログ実測 SDR 首位(12.60)。「ボーカルなし」はそのままカラオケ音源 |
| `piano` | htdemucs_6s(6-stem Demucs) | 専用モデルなし。6 stem 分離から該当パートを抽出 |

同じ曲でも `--target` ごとに分離キャッシュは独立しているため、対象を切り替えても過去の分離結果はそのまま再利用されます。

`--model` を省略した場合、対象楽器ごとに登録されたデフォルトモデルが失敗したときだけ自動でフォールバックモデルに切り替わります(ギターの場合 `htdemucs_6s.yaml`)。`--model` で明示的に指定した場合はフォールバックせず、失敗はそのままエラーとして報告されます。

上表の登録済みモデルは `--model` で明示した場合も固定 SHA-256 の検証対象です。一方、任意の未登録モデルを `--model` で指定した場合は Bunri の固定検証対象外で、取得と読み込みを audio-separator に委譲します。

### 既存パッケージに L/R を追加する

L のみ / R のみに対応する前に作ったパッケージには、キャッシュに残っている分離済みのギター stem から L/R を追加できます。元の入力音源は不要です。

```bash
bunri lr-split '曲名' -o out    # 1 曲だけ(曲名は out/ の下のフォルダ名)
bunri lr-split --all -o out     # 出力先の全パッケージ
```

- 分離済み stem のキャッシュ(`out/.cache/`)が必要です。キャッシュが無い場合は、元の音源から `bunri 元の音源` で再生成してください(分離済みのキャッシュが残っていれば分離処理は省略されます)。
- L/R の判定結果が記録済みのパッケージはスキップされます。やり直す場合は `--force` を付けます。
- Web UI で分離を実行している間は、完了を待ってから実行してください。
- 分離の実行と重なって、L/R が古い stem から作られた場合は `bunri lr-split '曲名' --force` で作り直せます。
- Web UI で同じ曲を再アップロードしても、完了済みのパッケージは作り直されないため L/R は追加されません。このコマンドを使ってください。追加した L/R は Web UI のダウンロード欄にも表示されます。

### プレイヤーを今のバージョンで作り直す

練習プレイヤー(`曲名.guitar.player.html` など)はパッケージを作ったときに書き出される HTML なので、Bunri を更新してもそれまでに作ったプレイヤーは古いままです。Bunri を更新したあとにこのコマンドを使うと、既存パッケージのプレイヤーが新しいプレイヤーに置き換わります。

```bash
bunri player '曲名' -o out    # 1 曲だけ(曲名は out/ の下のフォルダ名)
bunri player --all -o out     # 出力先の全パッケージ
```

- 書き直すのはプレイヤーの HTML だけです。分離や L/R の計算はせず、音声ファイルやキャッシュも変わりません。
- パッケージ内の全ての抽出対象(ギター、ベースなど)のプレイヤーを書き直します。L/R ボタンは、記録済みの L/R の判定結果に合わせて表示されます。
- L/R の音声を足すのは `bunri lr-split` です。L/R が無いパッケージに L/R を追加したい場合はそちらを使ってください。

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

分離する入力ファイルの名前がちょうど `pocket` / `lr-split` / `player` の場合は、サブコマンドと区別するため `bunri ./pocket` のように `./` を付けて指定してください。

## Docker で使う

ffmpeg・Python 3.13・分離モデルをまとめて動かしたいだけなら、`uv sync` のかわりに Docker イメージを使えます。ローカルに Python 環境を用意する必要はありません。

### ワンライナー

```bash
docker build --target cpu -t bunri:cpu .

docker run --rm \
  -v ./songs:/in \
  -v ./out:/out \
  -v bunri-models:/root/.cache/bunri/models \
  bunri:cpu /in/song.mp3 -o /out
```

- `bunri-models` という名前付きボリュームに分離モデルを永続化します。初回起動時にモデルがここへダウンロードされ、以降は同じボリュームの検証済みファイルを再利用します。
- `ENTRYPOINT` は `bunri` なので、`docker run` の末尾に渡す引数はそのまま CLI オプションとして扱われます(`--target` / `--model` / `--device` など、「主なオプション」節と同じものが使えます)。

### compose で使う

```bash
docker compose run --rm bunri /in/song.mp3 -o /out
```

`compose.yaml` は `./songs` を読み取り専用で `/in` に、`./out` を `/out` に、`bunri-models` ボリュームを `/root/.cache/bunri/models` にマウントします。`./songs` に音源ファイルを置いてから実行してください。

### 注意: Mac では GPU が使えない

macOS の Docker Desktop はコンテナに GPU を渡せないため、`cpu` イメージの分離処理は(ホストの Apple Silicon GPU=MPS を使うネイティブ実行に比べて)大幅に遅くなります(実測: 3分45秒の曲で MPS 実測295秒 → CPU コンテナでは15〜40分程度かかりうる)。日常的に何曲も分離するなら、Mac 上では `uv sync` によるネイティブ実行(`--device mps` または既定の `auto`)の方が高速な経路です。Docker はホスト環境を汚したくない場合や Linux/CI 上での実行に向いています。

### GPU (cuda) イメージについて

NVIDIA CUDA ランタイムベースの GPU 向けイメージを定義しています。`onnxruntime-gpu` が x86_64 の wheel しか公開していないため**linux/amd64 専用**です(Apple Silicon などの arm64 ホストでは `--platform linux/amd64` の指定が必須):

```bash
docker build --platform linux/amd64 --target cuda -t bunri:cuda .
```

このビルドが通ること(torch 2.13.0+cu130 / onnxruntime-gpu 1.27 が解決・インストールされること)は確認済みですが、**開発機(macOS / Apple Silicon)では GPU コンテナを実行できないため、GPU での分離処理そのものは未検証です**。Linux + NVIDIA GPU(CUDA 13 対応ドライバ)環境で使う場合は、まず動作確認してから使ってください。詳しい選定理由は NOTES.md を参照してください。

### dev イメージ(テスト実行用)

```bash
docker build --target dev -t bunri:dev .
docker run --rm bunri:dev            # pytest -q を実行
```

pytest・playwright(Chromium 込み)を含む開発用イメージです。CI などでコンテナ内にテストを閉じ込めたい場合に使えます。

## Windows で使う

ネイティブの Windows には現状対応していませんが、**WSL2(Windows 標準の Linux 実行環境)経由でそのまま使えます**。おすすめはこちらです。

### WSL2 で使う(推奨)

```powershell
# PowerShell(管理者)で初回のみ。終わったら再起動
wsl --install -d Ubuntu
```

再起動後、スタートメニューから Ubuntu を開いて、その中で:

```bash
sudo apt update
sudo apt install -y ffmpeg make git curl build-essential
git clone https://github.com/shimabox/Bunri.git
cd Bunri
make setup   # uv を新しく入れたときは、終わったらターミナルを開き直し、もう一度 Bunri のフォルダに移動してから次へ
make web
```

WSL2 の localhost は Windows 側に自動で転送されるので、**Windows のブラウザで http://127.0.0.1:8330/ がそのまま開きます**。曲もエクスプローラーからブラウザへドラッグ&ドロップするだけです(WSL の中のパスを意識する必要はありません)。

- 処理速度の注意: GPU なし(または NVIDIA 以外)の場合は CPU 処理になり、**1曲あたり 30〜40 分程度**かかります。NVIDIA GPU 搭載機では WSL2 の CUDA 対応で高速化できる余地がありますが、現状は未対応です(検討中)
- Docker Desktop をお使いなら「Docker で使う」節の手順もそのまま動きます(こちらも CPU 実行)

ネイティブ Windows 対応(setup.ps1・GPU 対応など)の検討状況は `.claude/plans/windows-support-plan.md` にまとめてあります。

## アンインストール

Bunri が作るもの(仮想環境 `.venv`・モデル `models/`・出力 `out/`・アップロードした音源 `out/web/uploads/`)は、標準設定ではすべてこのフォルダの中にあります。

1. **自分で置いた音源や作った練習パッケージが `songs/` `out/` にあれば、先に別の場所へ退避する**(フォルダごと消えます)
2. Docker で使っていた場合は、**フォルダを消す前に**コンテナ・モデル用ボリューム・イメージを削除します(`compose.yaml` がフォルダ内にあるため):

   ```bash
   docker compose down -v              # compose で使った場合(bunri_bunri-models ボリュームも削除)
   docker volume rm bunri-models       # ワンライナーで使った場合(別名のボリューム)
   docker rmi bunri:cpu                # ビルドしたイメージ
   ```

3. **`Bunri` フォルダを丸ごと削除する**
4. `BUNRI_MODEL_DIR` を変更していた場合は、その保存先も削除してください
5. `make setup` が新たに導入した uv / ffmpeg、および uv が導入した Python 本体やキャッシュはシステム側に残ります。これらはほかのプロジェクトと共有され得るので、不要と判断できる場合のみ各ツールの手順で削除してください:
   - ffmpeg: Homebrew で入れた場合は `brew uninstall ffmpeg`
   - uv: [公式のアンインストール手順](https://docs.astral.sh/uv/getting-started/installation/#uninstallation)を参照(公式インストーラ版はバイナリとキャッシュを手動で削除する方式)

## 開発者向け

```bash
make test          # Bunri のテスト
make pocket-dev    # Bunri Pocket を手元で起動(http://127.0.0.1:8787/ Cloudflare へのログインは不要)
make pocket-test   # Bunri Pocket の型検査とテスト
```

`make pocket-…` には Node.js 24.20.0 が必要です。Bunri だけを使う・開発する場合、Node.js は要りません。Bunri Pocket の開発については [pocket/README.md](pocket/README.md) の「開発者向け」を参照してください。

## ライセンス

Bunri 自身のコードは [MIT License](LICENSE) です(Copyright (c) 2026 shimabox)。

ただし、実行に必要な依存ライブラリと学習済み AI モデルのファイルには別の条件があり、一部に非商用条件が含まれます(上の「注意事項」参照)。

- 依存ライブラリ・ツール: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- 学習済み AI モデルのファイル: [MODEL_LICENSES.md](MODEL_LICENSES.md)

AI モデルのファイルはリポジトリに含めず、初回実行時に各配布元からダウンロードされます。
