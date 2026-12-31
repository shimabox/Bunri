# Bunri — よく使う操作の入り口。詳しくは README.md を参照。

.PHONY: setup web test guards pocket-dev pocket-test pocket-bundle pocket-bundle-check

# 前提チェック(uv / ffmpeg)+依存の導入。何度実行しても安全
setup:
	./setup.sh

# ブラウザ画面を起動(http://127.0.0.1:8330/ が自動で開く。停止は Ctrl+C)
web:
	uv run bunri-web

# 開発用: 全テスト実行(pytest-xdist で並列実行)
test:
	uv run --frozen pytest -q -n auto

# 開発用: 守りの検査だけを実行(make test にも含まれる)
guards:
	uv run --frozen pytest -q tests/test_guard_web_structure.py tests/test_guard_source_shape.py tests/test_guard_repo_files.py \
		tests/test_web_api.py::test_the_settings_endpoints_are_all_that_change_something

# --- Bunri Pocket 本体(pocket/)の開発用。Node.js 24.20.0 が要る。上の操作は Node.js を使わない ---

# どれも、wrangler の利用状況の送信を止めて動かす(ここから起動するコマンドにだけ渡る)
pocket-dev pocket-test pocket-bundle pocket-bundle-check: export WRANGLER_SEND_METRICS = false

# lockfile が変わったときだけ依存を入れ直す
pocket/node_modules/.package-lock.json: pocket/package-lock.json
	cd pocket && npm ci

# 手元で起動(http://127.0.0.1:8787/ 停止は Ctrl+C)。Cloudflare へのログインは要らない。
# .dev.vars が無い初回だけ、公開テスト用の値を手元に用意する。有れば何も書かない
pocket-dev: pocket/node_modules/.package-lock.json
	@if [ ! -e pocket/.dev.vars ] && [ ! -L pocket/.dev.vars ]; then \
		cd pocket && npm run seed:fixture -- --local --write-dev-vars; \
	fi
	cd pocket && npm run dev

# 型検査と全テスト
pocket-test: pocket/node_modules/.package-lock.json
	cd pocket && npm run typecheck && npm test

# 設置用の一式を作って src/bunri/pocket/bundle/ に入れる
pocket-bundle: pocket/node_modules/.package-lock.json
	@out=$$(mktemp -d) && trap 'rm -rf "$$out"' EXIT && trap 'exit 1' HUP INT TERM && \
	(cd pocket && npm run bundle:deploy -- --out "$$out") && \
	uv run python scripts/import_pocket_bundle.py "$$out"/bunri-pocket-deploy-v*

# 入っている一式が、今の pocket/ から作ったものと同じか確かめる
pocket-bundle-check: pocket/node_modules/.package-lock.json
	cd pocket && npm run bundle:deploy -- --check ../src/bunri/pocket/bundle
