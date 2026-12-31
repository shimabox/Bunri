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

### 注意事項(自己責任でご利用ください)

- 本ツールは現状のまま・無保証で提供されます。利用は自己責任でお願いします
- 入力は**正当に入手し、処理する権利のある音源だけ**にしてください。私的利用として許される範囲は国・地域と入手経路によって異なります
- 本ツールは分離した stem の公開・販売・共有を許諾するものではありません。出力物をどう扱うかの責任は利用者にあります
- 本ツールは音源の検索・取得・配信機能を持ちません。手元のファイルを手元で処理するだけです
- Bunri が使っているソフトや AI モデルの一部には、非商用の条件があります。そのため、**現在の Bunri は非商用利用を前提としています**。詳細は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) と [MODEL_LICENSES.md](MODEL_LICENSES.md) を参照してください
- 初回の分離時に、分離モデル(約45MB〜、対象楽器による)がこのフォルダ内の `models/` へ自動ダウンロードされます(`BUNRI_MODEL_DIR` 環境変数で変更可能)。登録済みモデルは初回取得時と既存キャッシュ利用時に SHA-256 を検証します。不一致ファイルは削除して停止するため、再実行すると再取得されます。削除方法は「[アンインストール](#アンインストール)」を参照してください
- 分離には Apple Silicon の GPU(MPS)でも1曲あたり数分〜20分程度かかります

## ライセンス

Bunri 自身のコードは [MIT License](LICENSE) です(Copyright (c) 2026 shimabox)。

ただし、実行に必要な依存ライブラリと学習済み AI モデルのファイルには別の条件があり、一部に非商用条件が含まれます(上の「注意事項」参照)。

- 依存ライブラリ・ツール: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
- 学習済み AI モデルのファイル: [MODEL_LICENSES.md](MODEL_LICENSES.md)

AI モデルのファイルはリポジトリに含めず、初回実行時に各配布元からダウンロードされます。
