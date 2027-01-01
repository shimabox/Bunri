# Bunri

Bunri (分離, "separation") extracts a single instrument stem (guitar by default; bass, drums, vocals, piano also supported) from a song and builds a practice package: the instrument alone, the backing track without it, the original, and an offline HTML player with A-B loop and pitch-preserving slow-down. Separation is completed locally, and the input audio is never sent as-is. Only an explicit Pocket upload sends the separated MP3 files and, by default, an MP3 re-encoded from the original song to Bunri Pocket storage owned by the user. The CLI can omit the original with `--no-original`; the Web UI always includes it. Uploaded MP3 files do not inherit input tags and contain only the song title as their title tag, while the Pocket manifest uses the input file's SHA-1 digest as an identifier. Documentation is in Japanese.

| アップロード | 曲一覧 | 練習プレイヤー |
|---|---|---|
| ![アップロード](docs/images/upload.png) | ![曲一覧](docs/images/web-ui.png) | ![練習プレイヤー](docs/images/player.png) |

作った音源は、[Bunri Pocket](#pocket) を使うとスマートフォンでも聴けます。

![スマートフォンで開いた Bunri Pocket。曲一覧、曲名で探す画面、音を切り替える画面、ゆっくりくり返し再生する画面](docs/images/pocket.png)

音源から特定の楽器パート(まずはギター)の stem を抽出し、練習用パッケージを作るツールです。パッケージには、その楽器だけの音、その楽器を抜いた伴奏、原曲と、オフラインで再生できる HTML プレイヤーが入ります。

## はじめての方へ

画面の写真つきの[取扱説明書](https://shimabox.github.io/Bunri/)をご覧ください。Bunri の入れ方からスマートフォンで聴く方法までを、順番に説明しています。

## クイックスタート

対応 OS は Apple Silicon 搭載 Mac(macOS 14 以降)と Linux です。Intel Mac には対応していません。Windows では WSL2 経由で使えます。手順は「[Windows で使う](docs/install.md#windows)」を見てください。

初回だけ、先に次のものを入れておいてください。

- **Mac**
  - Xcode Command Line Tools: ターミナルで `xcode-select --install` を実行します(`git` と `make` が入ります)。
  - Homebrew: <https://brew.sh> に書かれている1行のコマンドを実行します(ffmpeg の導入に使います)。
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
#    (詳しくは docs/web.md、コマンドラインは docs/cli.md を参照)
make web
```

止めるときはターミナルで Ctrl+C を押します。作った練習パッケージは `out/曲名/` に残ります。中の `◯◯.player.html` は、サーバーを動かしていなくてもダブルクリックでそのまま使えます。ほかに入っているファイルは「[できあがるファイル](docs/files.md)」を見てください。

<a name="sent"></a>

## 外へ送られるもの

分離処理はお使いのマシン内で完結し、入力音源がそのまま外部へ送信されることはありません。Web 画面も 127.0.0.1 だけで動作します。

分離後の音源などを外部へ送信するのは、利用者が `bunri pocket` コマンドか、Web 画面で Bunri Pocket へのアップロードを明示的に実行した場合だけです。送り先は利用者自身の Bunri Pocket で、送るものは次のとおりです。

- 分離後の MP3 と、既定では原曲を再エンコードした MP3 を送ります。コマンドでは `--no-original` で原曲の MP3 を除外できます。Web 画面では常に原曲の MP3 も送ります。
- 送る MP3 は入力ファイルのタグを引き継がず、曲名だけを title に書きます。
- Bunri Pocket の manifest には、識別子として入力ファイルの SHA-1 が入ります。

## 注意事項

- 本ツールは現状のまま・無保証で提供されます。利用は自己責任でお願いします。
- 入力は**正当に入手し、処理する権利のある音源だけ**にしてください。私的利用として許される範囲は国・地域と入手経路によって異なります。
- 本ツールは分離した stem の公開・販売・共有を許諾するものではありません。出力物をどう扱うかの責任は利用者にあります。
- 本ツールは音源の検索・取得・配信機能を持ちません。手元のファイルを手元で処理するだけです。
- Bunri が使っているソフトや AI モデルの一部には、非商用の条件があります。そのため、**現在の Bunri は非商用利用を前提としています**。詳細は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) と [MODEL_LICENSES.md](MODEL_LICENSES.md) を参照してください。
- 初回の分離時に、分離モデル(約45MB〜、対象楽器による)がこのフォルダ内の `models/` へ自動でダウンロードされます。保存先の変更とファイルの検証は「[分離モデル](docs/cli.md#models)」、削除方法は「[アンインストール](docs/install.md#uninstall)」を参照してください。
- 分離には Apple Silicon の GPU(MPS)でも1曲あたり数分〜20分程度かかります。
- Web 画面には認証がありません。ほかの人もログインするマシンでは使わないか、使い終わったらすぐに止めてください。詳しくは「[認証がないことの注意](docs/web.md#security)」を参照してください。

<a name="pocket"></a>

## Bunri Pocket(スマートフォンで聴く)

Bunri Pocket は、スマートフォンのブラウザーで練習音源を聴くためのアプリです。利用者自身の Cloudflare アカウントで動かします。連携は、Web 画面の「Bunri Pocket と連携」からできます。連携と更新はコマンドでもできます。

費用は Cloudflare から利用者に請求されます。無料の枠がありますが、R2 には使いすぎを自動で止める仕組みがありません。

連携の手順は[取扱説明書の「Bunri Pocket を用意する」](https://shimabox.github.io/Bunri/#install)、コマンドと条件は [docs/pocket.md](docs/pocket.md) で説明しています。

## ドキュメント

| 文書 | 内容 |
|---|---|
| [取扱説明書](https://shimabox.github.io/Bunri/) | 画面の写真つきの手順。Bunri の入れ方から、スマートフォンで聴く方法まで |
| [docs/install.md](docs/install.md) | 手動のセットアップ、Windows(WSL2)、アンインストール |
| [docs/web.md](docs/web.md) | Web 画面の使い方とオプション |
| [docs/cli.md](docs/cli.md) | `bunri` コマンドの使い方、抽出対象とモデル |
| [docs/files.md](docs/files.md) | できあがるファイルとキャッシュ |
| [docs/pocket.md](docs/pocket.md) | パソコンの Bunri から Bunri Pocket を扱うコマンド |
| [docs/docker.md](docs/docker.md) | Docker での使い方 |
| [docs/development.md](docs/development.md) | 開発者向けのコマンド |
| [pocket/README.md](pocket/README.md) | Bunri Pocket 本体の詳しい使い方 |

## ライセンス

Bunri 自身のコードは [MIT License](LICENSE) です(Copyright (c) 2026 shimabox)。

ただし、実行に必要な依存ライブラリと学習済み AI モデルのファイルには別の条件があり、一部に非商用条件が含まれます(上の「注意事項」参照)。

- 依存ライブラリ・ツール: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- 学習済み AI モデルのファイル: [MODEL_LICENSES.md](MODEL_LICENSES.md)

AI モデルのファイルはリポジトリに含めず、初回実行時に各配布元からダウンロードされます。
