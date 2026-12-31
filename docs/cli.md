# コマンドで使う

ターミナルから直接分離する場合の使い方です。出力形式は Web 画面と同じです。

```bash
uv run bunri song.mp3
```

実行すると `song.mp3` からギター stem を抽出し、`out/song/` に練習用パッケージ一式を生成します。中身は「[できあがるファイル](files.md)」を参照してください。

<a name="options"></a>

## 主なオプション

```bash
uv run bunri song.mp3 --target vocals             # 抽出対象(既定: guitar)
uv run bunri song.mp3 --model htdemucs_6s.yaml     # 分離モデルを明示指定(失敗時のフォールバックなし)
uv run bunri song.mp3 --device cpu                 # auto(既定) | cpu | mps | cuda
uv run bunri song.mp3 --no-mp3                     # wav のみ出力(mp3 変換をスキップ)
uv run bunri song.mp3 --no-cache                   # キャッシュを無視して全段再計算
uv run bunri song.mp3 -o path/to/out               # 出力先ディレクトリ
```

`--device` に `mps`/`cuda` を明示した場合は、そのデバイスが実際に使えるかを確認します。使えなければエラーになり、知らせずに CPU などへフォールバックすることはありません。`auto` は、利用可能な最良のデバイスを自動で選びます。

## 抽出対象(--target)

| target | 既定モデル | 備考 |
|---|---|---|
| `guitar`(既定) | ギター特化 Mel-Band Roformer(becruily) | 実測比較で選定(ボーカル混入が htdemucs_6s の 1/3) |
| `bass` | htdemucs_6s(6-stem Demucs) | 専用モデルなし。6 stem 分離から該当パートを抽出 |
| `drums` | htdemucs_6s(6-stem Demucs) | 専用モデルなし。6 stem 分離から該当パートを抽出 |
| `vocals` | vocals_mel_band_roformer | カタログ実測 SDR 首位(12.60)。「ボーカルなし」はそのままカラオケ音源 |
| `piano` | htdemucs_6s(6-stem Demucs) | 専用モデルなし。6 stem 分離から該当パートを抽出 |

分離のキャッシュは、同じ曲でも `--target` ごとに独立しています。対象を切り替えても、過去の分離結果はそのまま再利用されます。

<a name="models"></a>

## 分離モデル

分離モデルは、初回の分離時に、Bunri をセットアップしたフォルダ内の `models/` へ自動でダウンロードされます。保存先は環境変数 `BUNRI_MODEL_DIR` で変更できます。

`--model` を省略した場合は、対象楽器ごとに登録されたデフォルトモデルが失敗したときだけ、自動でフォールバックモデルに切り替わります(ギターの場合は `htdemucs_6s.yaml`)。`--model` で明示的に指定した場合はフォールバックせず、失敗はそのままエラーとして報告されます。

上の表の登録済みモデルは、初回取得時と既存キャッシュの利用時に、固定の SHA-256 で検証します。`--model` で明示した場合も同じです。一致しないファイルは削除して停止するため、再実行すると再取得されます。

登録されていないモデルも `--model` で指定できますが、Bunri の固定検証の対象外です。取得と読み込みは audio-separator に任せます。

## 既存パッケージに L/R を追加する

L のみ / R のみに対応する前に作ったパッケージには、キャッシュに残っている分離済みのギター stem から L/R を追加できます。元の入力音源は不要です。

```bash
uv run bunri lr-split '曲名' -o out    # 1 曲だけ(曲名は out/ の下のフォルダ名)
uv run bunri lr-split --all -o out     # 出力先の全パッケージ
```

- 分離済み stem のキャッシュ(`out/.cache/`)が必要です。キャッシュが無い場合は、元の音源から `uv run bunri 元の音源` で再生成してください(分離済みのキャッシュが残っていれば分離処理は省略されます)。
- L/R の判定結果が記録済みのパッケージはスキップされます。やり直す場合は `--force` を付けます。
- Web 画面で分離を実行しているときは、完了を待ってから実行してください。
- 分離の実行と重なって、L/R が古い stem から作られた場合は `uv run bunri lr-split '曲名' --force` で作り直せます。
- Web 画面で同じ曲を再アップロードしても、完了済みのパッケージは作り直されないため L/R は追加されません。このコマンドを使ってください。追加した L/R は Web 画面のダウンロード欄にも表示されます。

## プレイヤーを今のバージョンで作り直す

練習プレイヤー(`曲名.guitar.player.html` など)はパッケージを作ったときに書き出される HTML なので、Bunri を更新してもそれまでに作ったプレイヤーは古いままです。Bunri を更新したあとにこのコマンドを使うと、既存パッケージのプレイヤーが新しいプレイヤーに置き換わります。

```bash
uv run bunri player '曲名' -o out    # 1 曲だけ(曲名は out/ の下のフォルダ名)
uv run bunri player --all -o out     # 出力先の全パッケージ
```

- 書き直すのはプレイヤーの HTML だけです。分離や L/R の計算はせず、音声ファイルやキャッシュも変わりません。
- パッケージ内の全ての抽出対象(ギター、ベースなど)のプレイヤーを書き直します。L/R ボタンは記録済みの L/R の判定結果に合わせて表示されます。
- L/R が無いパッケージに L/R の音声を追加したい場合は、`bunri lr-split` を使ってください。

## 入力ファイル名がサブコマンドと同じ場合

分離する入力ファイルの名前がちょうど `pocket` / `lr-split` / `player` の場合は、サブコマンドと区別するため `uv run bunri ./pocket` のように `./` を付けて指定してください。
