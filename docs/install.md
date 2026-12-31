# Bunri のインストールとアンインストール

## セットアップ(手動でやる場合)

[uv](https://docs.astral.sh/uv/) と ffmpeg を導入済みなら:

```bash
uv sync --extra web   # CLI だけでよければ --extra web は不要
```

`make` が無い環境では `./setup.sh` → `uv run bunri-web` でも同じです。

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
