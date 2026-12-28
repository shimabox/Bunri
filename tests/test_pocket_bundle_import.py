"""Checking and importing the files a Bunri Pocket is deployed from."""

from __future__ import annotations

import hashlib
import importlib.util
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

import pytest

from bunri.pocket.deploy import bundle as bundle_module
from bunri.pocket.deploy.bundle import BundleError, check_parent_configs, load_bundled, make_work_copy, verify_bundle
from bunri.pocket.deploy.messages import DeployError
from pocket_deploy_fakes import ALL_SECRET_NAMES, NODE_MINIMUM, WRANGLER_VERSION, config_document, make_bundle

SCRIPT = Path(__file__).resolve().parent.parent / "scripts" / "import_pocket_bundle.py"


def verify(root, sha256):
    return verify_bundle(root, wrangler_version=WRANGLER_VERSION, node_minimum=NODE_MINIMUM, manifest_sha256=sha256)


def put(manifest, path, value):
    *parents, last = path
    for key in parents:
        manifest = manifest[key]
    manifest[last] = value


# Each entry breaks one rule. It returns the hash the import is given.
def _wrong_manifest_hash(root):
    make_bundle(root)
    return "0" * 64


def _changed_file(root):
    sha256 = make_bundle(root)
    (root / "index.js").write_bytes((root / "index.js").read_bytes().replace(b"fetch", b"FETCH"))
    return sha256


def _longer_file(root):
    sha256 = make_bundle(root)
    with (root / "index.js").open("ab") as stream:
        stream.write(b"\n")
    return sha256


def _recorded_size(difference):
    """The files and their hashes are right; only the size recorded is not."""

    def change(manifest):
        manifest["files"][1]["size"] += difference

    return lambda root: make_bundle(root, change=change)


def _other_default_name(root):
    """Sound in itself, but for another name than the one a bundle comes with."""

    def change(manifest):
        manifest["resources"].update(worker_name="other-pocket", bucket_name="other-pocket")

    return make_bundle(root, config=config_document("other-pocket"), change=change)


def _extra_file(root):
    sha256 = make_bundle(root)
    (root / "public" / "extra.js").write_text("")
    return sha256


def _missing_file(root):
    sha256 = make_bundle(root)
    (root / "public" / "app.js").unlink()
    return sha256


def _no_assets(root):
    def change(manifest):
        manifest["files"] = [item for item in manifest["files"] if not item["path"].startswith("public/")]

    sha256 = make_bundle(root, change=change)
    shutil.rmtree(root / "public")
    return sha256


def _symlinked_file(root):
    sha256 = make_bundle(root)
    copy = root.parent / "copy.js"
    shutil.move(root / "index.js", copy)
    (root / "index.js").symlink_to(copy)
    return sha256


def _symlinked_directory(root):
    sha256 = make_bundle(root)
    shutil.move(root / "public", root.parent / "public")
    (root / "public").symlink_to(root.parent / "public")
    return sha256


def _path(value):
    return lambda root: make_bundle(root, change=lambda manifest: put(manifest, ("files", 2, "path"), value))


def _manifest(path, value):
    return lambda root: make_bundle(root, change=lambda manifest: put(manifest, path, value))


def _config(**changes):
    def build(root):
        config = config_document()
        for key, value in changes.items():
            if value is None:
                del config[key]
            else:
                config[key] = value
        return make_bundle(root, config=config)

    return build


LIMITER = config_document()["ratelimits"][0]


def _period(value):
    return _config(ratelimits=[{**LIMITER, "simple": {"limit": 5, "period": value}}])


BROKEN = {
    "manifest hash": _wrong_manifest_hash,
    "file hash": _changed_file,
    "file size on disk": _longer_file,
    "recorded size, one more": _recorded_size(1),
    "recorded size, one less": _recorded_size(-1),
    "another default name": _other_default_name,
    "another worker name": _manifest(("resources", "worker_name"), "other-pocket"),
    "another bucket name": _manifest(("resources", "bucket_name"), "other-pocket"),
    "extra file": _extra_file,
    "missing file": _missing_file,
    "no assets": _no_assets,
    "symlinked file": _symlinked_file,
    "symlinked directory": _symlinked_directory,
    "parent path": _path("../outside.js"),
    "nested parent path": _path("public/../../outside.js"),
    "absolute path": _path("/etc/hosts"),
    "path outside the known places": _path("node_modules/x.js"),
    "no tag": _manifest(("source", "tag"), None),
    "tag of another version": _manifest(("source", "tag"), "v9.9.9"),
    "wrangler version": _manifest(("wrangler", "version"), "4.0.0"),
    "node minimum": _manifest(("node", "minimum"), "18.0.0"),
    "schema version": _manifest(("schema_version",), 2),
    "boolean schema version": _manifest(("schema_version",), True),
    "secret names": _manifest(("secrets",), ["SETUP_TOKEN_HASH"]),
    "total size": _manifest(("files", 0, "size"), bundle_module.MAX_TOTAL_BYTES + 1),
    "config: account": _config(account_id="0" * 32),
    "config: routes": _config(routes=["example.invalid/*"]),
    "config: vars": _config(vars={"A": "b"}),
    "config: build command": _config(build={"command": "true"}),
    "config: other name": _config(name="other"),
    "config: main": _config(main="src/index.ts"),
    "config: bundling": _config(no_bundle=False),
    "config: preview urls": _config(preview_urls=True),
    "config: workers_dev missing": _config(workers_dev=None),
    "config: secrets": _config(secrets={"required": ["SETUP_TOKEN_HASH"]}),
    "config: another bucket": _config(r2_buckets=[{"binding": "POCKET_BUCKET", "bucket_name": "other"}]),
    "config: assets elsewhere": _config(assets={"directory": "../"}),
    "config: no rate limits": _config(ratelimits=None),
    "config: other assets binding": _config(assets={"directory": "./public", "binding": "OTHER"}),
    "config: other rate limiter": _config(ratelimits=[{**LIMITER, "name": "OTHER"}]),
    "config: two rate limiters": _config(ratelimits=[LIMITER, LIMITER]),
    "config: no compatibility date": _config(compatibility_date=None),
    "config: rate limit period": _period(30),
}


def _routes(value=...):
    assets = {"directory": "./public", "binding": "ASSETS"}
    return _config(assets=assets if value is ... else {**assets, "run_worker_first": value})


# What the pinned wrangler refuses as `assets.run_worker_first`.
ROUTES_REFUSED = {
    "none": [],
    "no slash": ["api/*"],
    "negative without a slash": ["/api/*", "!api/public"],
    "only negative": ["!/assets/*"],
    "not text": ["/api/*", 1],
    "neither rules nor a switch": "/api/*",
    "too many": [f"/{number}" for number in range(101)],
    "too long": ["/" + "a" * 100],
    "too long for JavaScript": ["/" + "\U0001f3b5" * 50],
    "twice": ["/api/*", "/api/*"],
    "covered by another": ["/api/*", "/api/v1"],
    "negative covered by another": ["/api/*", "!/api/public/*", "!/api/public/a"],
}
BROKEN.update({f"config: routing rules, {name}": _routes(value) for name, value in ROUTES_REFUSED.items()})

# Settings outside the list of allowed ones, and the name the refusal shows.
UNLISTED = {
    "triggers": ({"triggers": {"crons": ["* * * * *"]}}, "triggers"),
    "build": ({"build": {"command": "a-command-not-to-repeat"}}, "build"),
    "another binding": ({"kv_namespaces": [{"binding": "KV", "id": "0" * 32}]}, "kv_namespaces"),
    "services": ({"services": [{"binding": "S", "service": "other"}]}, "services"),
    "migrations": ({"migrations": [{"tag": "v1", "deleted_classes": ["C"]}]}, "migrations"),
    "schema": ({"$schema": "x"}, "$schema"),
    "secrets": ({"secrets": {"required": list(ALL_SECRET_NAMES), "x": 1}}, "secrets.x"),
    "bucket": (
        {"r2_buckets": [{"binding": "POCKET_BUCKET", "bucket_name": "bunri-pocket", "remote": True}]}, "r2_buckets.remote",
    ),
    "assets": ({"assets": {"directory": "./public", "binding": "ASSETS", "x": 1}}, "assets.x"),
    "rate limiter": ({"ratelimits": [{**LIMITER, "x": 1}]}, "ratelimits.x"),
    "limits": ({"ratelimits": [{**LIMITER, "simple": {"limit": 5, "period": 60, "x": 1}}]}, "ratelimits.simple.x"),
}


def test_a_sound_bundle_is_accepted(tmp_path):
    sha256 = make_bundle(tmp_path / "bundle")
    bundle = verify(tmp_path / "bundle", sha256)
    assert (bundle.app_version, bundle.tag, bundle.wrangler_version) == ("0.5.1", "v0.5.1", WRANGLER_VERSION)
    assert bundle.manifest_sha256 == sha256 and len(bundle.files) == 5


@pytest.mark.parametrize("name", BROKEN)
def test_a_broken_bundle_is_refused(tmp_path, name):
    root = tmp_path / "bundle"
    sha256 = BROKEN[name](root)
    with pytest.raises(BundleError):
        verify(root, sha256)


@pytest.mark.parametrize("difference", [1, -1])
def test_a_recorded_size_that_is_off_by_one_is_refused_for_that_alone(tmp_path, difference):
    root = tmp_path / "bundle"
    sha256 = _recorded_size(difference)(root)
    # Every file is as long as it was made and has the hash recorded for it;
    # nothing but the size recorded for one of them is wrong.
    manifest = json.loads((root / "manifest.json").read_text())
    for item in manifest["files"]:
        data = (root / item["path"]).read_bytes()
        assert item["sha256"] == hashlib.sha256(data).hexdigest()
        assert item["size"] - len(data) == (difference if item["path"] == "index.js" else 0)
    with pytest.raises(BundleError, match="ファイルの内容が manifest と違います"):
        verify(root, sha256)


@pytest.mark.parametrize("names", [("worker_name",), ("bucket_name",), ("worker_name", "bucket_name")], ids="+".join)
def test_a_bundle_for_another_default_name_is_refused(tmp_path, names):
    root = tmp_path / "bundle"
    if len(names) == 2:
        sha256 = _other_default_name(root)
        # Its four names agree with one another, as do its hashes.
        manifest = json.loads((root / "manifest.json").read_text())
        config = json.loads((root / "wrangler.jsonc").read_text())
        assert {
            manifest["resources"]["worker_name"], manifest["resources"]["bucket_name"], config["name"],
            config["r2_buckets"][0]["bucket_name"],
        } == {"other-pocket"}
    else:
        sha256 = _manifest(("resources", names[0]), "other-pocket")(root)
    with pytest.raises(BundleError, match=f"manifest の resources.{names[0]} が違います"):
        verify(root, sha256)


NODE_REFUSED = "Node.js の最低の版が、Bunri の lockfile にある wrangler の要件と違います"


@pytest.mark.parametrize("minimum", ["18.0.0", "21.9.9", "22.0.1", "24.0.0"])
def test_a_node_minimum_other_than_the_pinned_wranglers_is_refused_for_that_alone(tmp_path, minimum):
    root, sound = tmp_path / "bundle", tmp_path / "sound"
    sha256 = _manifest(("node", "minimum"), minimum)(root)
    # Apart from that one value, it is the bundle that is accepted.
    verify(sound, make_bundle(sound))
    manifest = json.loads((root / "manifest.json").read_text())
    assert manifest == {**json.loads((sound / "manifest.json").read_text()), "node": {"minimum": minimum}}
    files = {path.relative_to(root).as_posix(): path.read_bytes() for path in root.rglob("*") if path.is_file()}
    del files["manifest.json"]
    assert files == {item["path"]: (sound / item["path"]).read_bytes() for item in manifest["files"]}
    with pytest.raises(BundleError, match=NODE_REFUSED):
        verify(root, sha256)


@pytest.mark.parametrize("period", [10, 60, 0, 11, 30, 60.0, "60", None])
def test_only_the_periods_wrangler_knows_are_accepted(tmp_path, period):
    root = tmp_path / "bundle"
    sha256 = _period(period)(root)
    if period in (10, 60) and isinstance(period, int):
        verify(root, sha256)
    else:
        with pytest.raises(BundleError, match="ratelimits.simple.period"):
            verify(root, sha256)


@pytest.mark.parametrize("name", ROUTES_REFUSED)
def test_routing_rules_wrangler_refuses_are_refused(tmp_path, name):
    root = tmp_path / "bundle"
    sha256 = _routes(ROUTES_REFUSED[name])(root)
    with pytest.raises(BundleError, match="assets.run_worker_first"):
        verify(root, sha256)


@pytest.mark.parametrize(
    "rules",
    [
        ..., True, False, ["/api/*"], ["/api/*", "!/api/public/*"], ["/api/v1", "/api/v2", "!/api/v1"],
        ["/" + "a" * 99], [f"/{number}" for number in range(100)],
    ],
    ids=["absent", "on", "off", "one", "with an exception", "side by side", "longest", "most"],
)
def test_routing_rules_wrangler_takes_are_accepted(tmp_path, rules):
    root = tmp_path / "bundle"
    verify(root, _routes(rules)(root))


@pytest.mark.parametrize("name", UNLISTED)
def test_a_setting_that_is_not_listed_is_refused_by_name(tmp_path, name):
    root = tmp_path / "bundle"
    changes, shown = UNLISTED[name]
    sha256 = _config(**changes)(root)
    with pytest.raises(BundleError) as refused:
        verify(root, sha256)
    assert f"使えない項目があります({shown})" in str(refused.value)
    assert "a-command-not-to-repeat" not in str(refused.value)


def test_duplicate_keys_in_the_config_are_refused(tmp_path):
    root = tmp_path / "bundle"
    make_bundle(root)
    text = (root / "wrangler.jsonc").read_text().replace('"main"', '"name": "other",\n  "main"', 1)
    (root / "wrangler.jsonc").write_text(text)

    manifest = json.loads((root / "manifest.json").read_text())
    entry = next(item for item in manifest["files"] if item["path"] == "wrangler.jsonc")
    entry.update(sha256=hashlib.sha256(text.encode()).hexdigest(), size=len(text.encode()))
    (root / "manifest.json").write_text(json.dumps(manifest))
    with pytest.raises(BundleError, match="JSON"):
        verify(root, None)


# -- the copy a deploy works on ------------------------------------------------


@pytest.mark.parametrize("workers_dev", [True, False])
def test_the_copy_differs_in_three_settings_only(tmp_path, workers_dev):
    root, copy = tmp_path / "bundle", tmp_path / "copy"
    bundle = verify(root, make_bundle(root))
    copy.mkdir()
    path = make_work_copy(bundle, copy, "another-name", workers_dev=workers_dev)
    expected = config_document("another-name")
    expected["workers_dev"] = workers_dev
    assert json.loads(path.read_text()) == expected
    names = {item.relative_to(copy).as_posix() for item in copy.rglob("*") if item.is_file()}
    assert names == {item.path for item in bundle.files}
    assert (copy / "index.js").read_bytes() == (root / "index.js").read_bytes()


def test_a_file_changed_after_the_check_is_not_copied(tmp_path):
    root, copy = tmp_path / "bundle", tmp_path / "copy"
    bundle = verify(root, make_bundle(root))
    (root / "index.js").write_text("changed")
    copy.mkdir()
    with pytest.raises(BundleError):
        make_work_copy(bundle, copy, "name", workers_dev=True)


@pytest.mark.parametrize("name", ["wrangler.jsonc", "wrangler.json", "wrangler.toml"])
def test_a_config_in_any_parent_is_noticed(tmp_path, name):
    below = tmp_path / "a" / "b"
    below.mkdir(parents=True)
    check_parent_configs(below)
    (tmp_path / name).symlink_to("nowhere")
    with pytest.raises(DeployError, match=name):
        check_parent_configs(below)


# -- the import script ------------------------------------------------------------


@pytest.fixture
def repository(tmp_path):
    """A copy of the script beside an otherwise empty source tree."""
    root = tmp_path / "repository"
    (root / "scripts").mkdir(parents=True)
    (root / "src" / "bunri" / "pocket").mkdir(parents=True)
    shutil.copyfile(SCRIPT, root / "scripts" / SCRIPT.name)
    return root


def run(repository, *arguments):
    return subprocess.run(
        [sys.executable, str(repository / "scripts" / SCRIPT.name), *map(str, arguments)],
        capture_output=True, text=True, stdin=subprocess.DEVNULL,
    )


def pocket_dir(repository):
    return repository / "src" / "bunri" / "pocket"


def contents(directory):
    return {path.relative_to(directory).as_posix(): path.read_bytes() for path in directory.rglob("*") if path.is_file()}


def archive(root, path, *, extra=None):
    with tarfile.open(path, "w:gz") as tar:
        tar.add(root, arcname="bunri-pocket-deploy-v0.5.1")
        if extra is not None:
            tar.addfile(extra, io.BytesIO(b"x" * extra.size))
    return path


@pytest.mark.parametrize("packed", [False, True])
def test_the_script_imports_and_then_checks(repository, tmp_path, packed):
    root = tmp_path / "bundle"
    sha256 = make_bundle(root)
    source = archive(root, tmp_path / "bundle.tar.gz") if packed else root
    done = run(repository, source, "--manifest-sha256", sha256)
    assert done.returncode == 0, done.stderr
    target = pocket_dir(repository)
    assert contents(target / "bundle") == contents(root)
    record = json.loads((target / "bundle-source.json").read_text())
    assert record == {"schema_version": 1, "tag": "v0.5.1", "commit": "a" * 40, "manifest_sha256": sha256}
    assert sorted(path.name for path in target.iterdir()) == ["bundle", "bundle-source.json"]
    loaded = load_bundled(
        wrangler_version=WRANGLER_VERSION, node_minimum=NODE_MINIMUM, bundle_dir=target / "bundle",
        source=target / "bundle-source.json",
    )
    assert loaded.app_version == "0.5.1"

    assert run(repository, "--check").returncode == 0
    (target / "bundle" / "index.js").write_text("changed")
    assert run(repository, "--check").returncode == 1


def test_an_import_replaces_the_previous_bundle_as_a_whole(repository, tmp_path):
    old, new = tmp_path / "old", tmp_path / "new"
    assert run(repository, old, "--manifest-sha256", make_bundle(old)).returncode == 0
    (pocket_dir(repository) / "bundle" / "public" / "leftover.js").write_text("")
    assert run(repository, new, "--manifest-sha256", make_bundle(new, "0.6.0")).returncode == 0
    assert contents(pocket_dir(repository) / "bundle") == contents(new)
    assert json.loads((pocket_dir(repository) / "bundle-source.json").read_text())["tag"] == "v0.6.0"


# What the script says about a bundle that is wrong in one respect only.
REFUSED_FOR = {
    "recorded size, one more": "ファイルの内容が manifest と違います",
    "recorded size, one less": "ファイルの内容が manifest と違います",
    "another default name": "manifest の resources.worker_name が違います",
    "node minimum": NODE_REFUSED,
}


@pytest.mark.parametrize(
    "name",
    [
        "manifest hash", "file hash", "recorded size, one more", "recorded size, one less", "another default name",
        "extra file", "no assets", "symlinked file", "parent path", "no tag", "wrangler version", "node minimum", "config: vars", "config: rate limit period", "config: routing rules, none", "config: routing rules, no slash",
        "config: routing rules, only negative",
    ],
)
def test_a_refused_import_changes_nothing(repository, tmp_path, name):
    good, bad = tmp_path / "good", tmp_path / "bad" / "bundle"
    assert run(repository, good, "--manifest-sha256", make_bundle(good)).returncode == 0
    before = contents(pocket_dir(repository))
    done = run(repository, bad, "--manifest-sha256", BROKEN[name](bad))
    assert done.returncode == 1 and "一式を確認できません" in done.stderr
    assert REFUSED_FOR.get(name, "") in done.stderr
    assert contents(pocket_dir(repository)) == before


@pytest.mark.parametrize("name", ["triggers", "another binding", "build"])
def test_the_script_refuses_a_setting_that_is_not_listed(repository, tmp_path, name):
    changes, shown = UNLISTED[name]
    root = tmp_path / "bundle"
    done = run(repository, root, "--manifest-sha256", _config(**changes)(root))
    assert done.returncode == 1 and f"使えない項目があります({shown})" in done.stderr
    assert list(pocket_dir(repository).iterdir()) == []


def interrupted_import(repository, monkeypatch, step, error, *arguments):
    """Run the script's `main` in this process and stop it at one of its moves."""
    script, target = repository / "scripts" / SCRIPT.name, pocket_dir(repository)
    spec = importlib.util.spec_from_file_location("import_pocket_bundle_under_test", script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    rename, replace, stopped = os.rename, os.replace, []

    def stop(when, matches):
        if step == when and matches and not stopped:
            stopped.append(when)
            raise error

    def renaming(source, destination):
        rename(source, destination)
        stop("old files moved away", Path(source) == target / "bundle")
        stop("new files moved in", Path(destination) == target / "bundle")

    def replacing(source, destination):
        stop("before the record", Path(destination) == target / "bundle-source.json")
        replace(source, destination)
        stop("after the record", Path(destination) == target / "bundle-source.json")

    with monkeypatch.context() as patch:
        patch.setattr(sys, "argv", [str(script), *map(str, arguments)])
        patch.setattr(os, "rename", renaming)
        patch.setattr(os, "replace", replacing)
        if isinstance(error, OSError):
            assert module.main() == 1
        else:
            with pytest.raises(KeyboardInterrupt):
                module.main()
    assert stopped == [step]


ERRORS = pytest.mark.parametrize("error", [OSError("disk full"), KeyboardInterrupt()], ids=["error", "Ctrl+C"])


@ERRORS
@pytest.mark.parametrize("step", ["old files moved away", "new files moved in", "before the record"])
def test_an_interrupted_import_brings_the_previous_bundle_back(repository, tmp_path, monkeypatch, step, error):
    old, new = tmp_path / "old", tmp_path / "new"
    assert run(repository, old, "--manifest-sha256", make_bundle(old)).returncode == 0
    before = contents(pocket_dir(repository))
    interrupted_import(repository, monkeypatch, step, error, new, "--manifest-sha256", make_bundle(new, "0.6.0"))
    assert contents(pocket_dir(repository)) == before
    assert sorted(path.name for path in pocket_dir(repository).iterdir()) == ["bundle", "bundle-source.json"]
    assert run(repository, "--check").returncode == 0


@ERRORS
@pytest.mark.parametrize("step", ["new files moved in", "before the record"])
def test_an_interrupted_first_import_leaves_nothing(repository, tmp_path, monkeypatch, step, error):
    root = tmp_path / "bundle"
    interrupted_import(repository, monkeypatch, step, error, root, "--manifest-sha256", make_bundle(root))
    assert list(pocket_dir(repository).iterdir()) == []


def test_ctrl_c_after_the_last_step_keeps_the_new_bundle(repository, tmp_path, monkeypatch):
    old, new = tmp_path / "old", tmp_path / "new"
    assert run(repository, old, "--manifest-sha256", make_bundle(old)).returncode == 0
    sha256 = make_bundle(new, "0.6.0")
    interrupted_import(repository, monkeypatch, "after the record", KeyboardInterrupt(), new, "--manifest-sha256", sha256)
    assert contents(pocket_dir(repository) / "bundle") == contents(new)
    assert sorted(path.name for path in pocket_dir(repository).iterdir()) == ["bundle", "bundle-source.json"]
    assert run(repository, "--check").returncode == 0


@pytest.mark.parametrize("kind", ["parent", "absolute", "symlink", "second top"])
def test_an_archive_with_unexpected_members_is_refused(repository, tmp_path, kind):
    root = tmp_path / "bundle"
    sha256 = make_bundle(root)
    names = {"parent": "../escaped", "absolute": "/escaped", "symlink": "bunri-pocket-deploy-v0.5.1/link", "second top": "other/file"}
    member = tarfile.TarInfo(names[kind])
    if kind == "symlink":
        member.type, member.linkname = tarfile.SYMTYPE, "/etc/hosts"
    else:
        member.size = 1
    done = run(repository, archive(root, tmp_path / "bundle.tar.gz", extra=member), "--manifest-sha256", sha256)
    assert done.returncode == 1
    assert list(pocket_dir(repository).iterdir()) == []
    assert not (tmp_path / "escaped").exists()


@pytest.mark.parametrize("arguments", [[], ["x"], ["--check", "x"], ["x", "--manifest-sha256", "short"]])
def test_unusable_arguments(repository, arguments):
    assert run(repository, *arguments).returncode == 2


def test_check_without_a_bundle_fails(repository):
    assert run(repository, "--check").returncode == 1
