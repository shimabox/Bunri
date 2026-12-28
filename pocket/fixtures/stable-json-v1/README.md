# stable JSON の golden

`stableJson()`(`src/protocol/stable-json.ts`)の出力を、バイト列のまま置いたものです。Pocket 本体(TypeScript)と Bunri 側(Python)が同じ JSON を書くことを、両方のテストがこのファイルで確かめます。

- TypeScript: `test/node/stable-json-golden.spec.ts`
- Python: リポジトリの根の `tests/test_pocket_protocol.py`

## それぞれの入力

| golden | `stableJson()` に渡す値 |
|---|---|
| `manifest-v1.stable.json` | `../protocol-v1/valid/manifest-v1.json` を `JSON.parse()` したもの |
| `library-v1.stable.json` | `../protocol-v1/valid/library-v1.json` を `JSON.parse()` したもの |
| `number-forms.stable.json` | `number-forms.input.json` を `JSON.parse()` したもの。入力の `1.0` と `-0` は、わざと残している |
| `unicode-keys-nested.stable.json` | `unicode-keys-nested.input.json` を `JSON.parse()` したもの。配列の添字の形をしたキーの並びも、これで確かめる |
| `lone-surrogates.stable.json` | `lone-surrogates.input.json` を `JSON.parse()` したもの。文字列の値とキーの両方に、対になっていないサロゲートを含む |
| `non-finite.stable.json` | JavaScript の値 `{ nan: NaN, negative: -Infinity, positive: Infinity }`。JSON では書けないため、入力のファイルは無い |

## 足すとき・作り直すとき

`<名前>.input.json` を置き、`pocket/` で次を実行すると、`<名前>.stable.json` ができます。今ある golden も同じ入力から作り直します。

```sh
npm run golden:stable-json
```

golden が変わるのは、保存する JSON の形が変わるときだけです。差分が出たら、Python 側のテストも通ることを確かめます。
