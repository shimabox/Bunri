# 開発者向け

```bash
make test          # Bunri のテスト
make pocket-dev    # Bunri Pocket を手元で起動(http://127.0.0.1:8787/ Cloudflare へのログインは不要)
make pocket-test   # Bunri Pocket の型検査とテスト
```

`make pocket-…` には Node.js 24.20.0 が必要です。使うのも開発するのも Bunri だけなら、Node.js は要りません。Bunri Pocket の開発については [pocket/README.md](../pocket/README.md) の「開発者向け」を参照してください。

## dev イメージ(テスト実行用)

```bash
docker build --target dev -t bunri:dev .
docker run --rm bunri:dev            # pytest -q を実行
```

pytest・playwright(Chromium 込み)を含む開発用イメージです。CI などでコンテナ内にテストを閉じ込めたい場合に使えます。

## ネイティブ Windows 対応の検討

ネイティブ Windows 対応(setup.ps1・GPU 対応など)の検討状況は `.claude/plans/windows-support-plan.md` にまとめてあります。
