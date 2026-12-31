# Pocket のバージョンの上げ方

この文書は保守者向けの手順です。Bunri Pocket のバージョンは `pocket/package.json` の `version` が正本で、設置用の一式の `manifest.json` にも同じ値が入ります。

## バージョンを上げる

`pocket/` の変更で[設置用の一式](deploy-bundle.md)のファイルが変わるときは、同じ Pull Request でバージョンを上げ、一式を作り直します。Bunri の main をそのまま使う人にも一式が届くため、中身の違う一式を同じバージョンで main に載せません。

1. `pocket/` でバージョンを次の semver へ上げます。`package.json` と `package-lock.json` の `version` が同時に変わります。このコマンドは commit とタグを作りません。

   ```sh
   cd pocket
   npm version X.Y.Z --no-git-tag-version
   ```

2. リポジトリの根で、テストを通し、一式を作り直します。

   ```sh
   make pocket-test
   make pocket-bundle
   ```

3. バージョンと一式を、元の変更と同じ Pull Request で commit します。

一式のファイルが変わらない変更(文書、テスト、wrangler のバージョンだけの変更など)では、バージョンを上げる必要はありません。バージョンの上げ忘れは、CI が直前の main の一式と比べて見つけます。手元では次のように確かめられます。

```sh
python3 scripts/check_pocket_bundle_version.py --base origin/main
```

> **今の状態:** 一式はまだ Bunri に入っていません(`src/bunri/pocket/bundle/` は Git の対象外です)。最初の一式を入れるまでは、手順 2 の `make pocket-bundle` は手元の確認だけに使い、一式を commit しません。

## タグと Release

タグと Release は Bunri のもの(`vX.Y.Z`)に一本化します。Pocket だけのタグや Release は作りません。

Bunri の Release notes には、次を書きます。

- 入っている Bunri Pocket のバージョン
- 利用者に必要な操作。Secret の追加やそのほかの手動作業を具体的に書き、何もなければ「なし」と書きます

## wrangler のバージョンを上げる

一式を作って確かめる wrangler と、Bunri が設置に使う wrangler は、同じバージョンでなければなりません。次の 2 つを同じ Pull Request で上げます。

- `pocket/package.json` と `pocket/package-lock.json`
- `src/bunri/pocket/deploy/npm/` の `package.json` と `package-lock.json`

バージョンが違うと、Bunri のテストが失敗し、一式も取り込めません。`manifest.json` に wrangler のバージョンが入るため、`make pocket-bundle` で一式も作り直します。

2 つの `package.json` の `overrides` にある ws は、miniflare が固定する ws が 8.23.4 以上になったら、2 か所とも消します。
