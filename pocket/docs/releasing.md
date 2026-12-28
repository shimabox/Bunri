# リリース手順

この文書は Bunri Pocket の保守者向け手順です。`package.json` の `version` を唯一の正本とし、その先頭に `v` を付けた値を Release タグに使います。

## main へマージするまで

1. `npm version X.Y.Z --no-git-tag-version` を実行し、`package.json` と `package-lock.json` の `version` を同時に次の semver へ更新します。このコマンドでは commit とタグを作らず、通常の変更として commit します。`git diff` で両ファイルの `version` 行だけが変わっていることを確認します。
2. version の更新 commit を含む変更について、`npm run typecheck` と `npm test` を完走させます。
3. レビュー済みの変更を main へマージします。
4. main を最新化し、マージ commit の `package.json` に意図した version が記録されていることを確認します。

```sh
git switch main
git pull --ff-only
node -p 'JSON.parse(require("node:fs").readFileSync("package.json", "utf8")).version'
```

## タグと Release を作る

main のマージ commit を指していることを確認し、その commit に version と一致するタグを付けます。たとえば `package.json` の version が `0.2.0` ならタグは `v0.2.0` です。タグを push する前に、タグが指す commit の version も一致することを確認します。

```sh
git tag vX.Y.Z
git show vX.Y.Z:package.json
git push origin vX.Y.Z
gh release create vX.Y.Z --draft --generate-notes
```

`git show` の出力にある `version` が `X.Y.Z` と一致しない場合はタグを push せず、対象 commit とタグ名を見直します。下書きの notes を編集し、次の必須項目をすべて含めます。内容を確認してから `gh release edit vX.Y.Z --draft=false` で公開します。公開した時点で Watch 利用者へ通知されるため、公開前に必須項目を揃えます。

- 変更点
- 利用者に必要な操作。Secret の追加やそのほかの手動作業を具体的に記載し、何もなければ「なし」と記載します
- タグ名を含む取り込みコマンド（例: `git merge --ff-only vX.Y.Z`）
- 対応する Bunri の版。対応版がある場合に列挙します
- 設置用の一式の `manifest.json` の SHA-256。次の節の手順で得た値を記載します

### 設置用の一式を作る

タグを push すると、CI がそのタグの[設置用の一式](deploy-bundle.md)を作って検査し、成果物 `bunri-pocket-deploy-vX.Y.Z` として残します。Bunri に取り込む一式は、この成果物を正とします。

1. タグの push で始まった CI が成功したことを確認します。
2. 成果物を取得し、`manifest.sha256` の値を Release notes に記載します。同じ値は CI の実行結果の Summary にも表示されます。

   ```sh
   gh run list --workflow ci.yml --branch vX.Y.Z
   gh run download <実行の ID> --name bunri-pocket-deploy-vX.Y.Z --dir <空のディレクトリ>
   ```

3. `manifest.json` の `source.tag` がタグ名と、`source.commit` がタグの指す commit と一致することを確認します。

成果物には保存期限があるため、期限内に取得します。期限が切れた場合や CI が使えない場合は、タグを checkout した clean な作業ツリーで `npm ci` と `npm run bundle:deploy -- --out <空のディレクトリ>` を実行すると、同じ `manifest.json` を持つ一式を作れます。Release notes に記載済みの SHA-256 があれば、一致することを確認します。

Bunri は、自身が使う wrangler の版と `manifest.json` の `wrangler.version` が違う一式を取り込みません。`package.json` の wrangler の版を上げるときは、Bunri 側の版も同時に上げます。

### 公開前の確認

公開(`--draft=false`)の前に、Release のタグが main の対象マージ commit を指すこと、タグ名と同じ commit の `package.json` version が一致すること、必須項目が Release notes に揃っていることを再確認します。
