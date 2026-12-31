# Docker で使う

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
