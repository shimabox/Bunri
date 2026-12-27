"""The set of files a Bunri Pocket is deployed from.

Bunri ships one such set (`bundle/`) with a manifest that lists every file
and its SHA-256. The same checks run when a new set is imported and every
time a deploy or an update starts, so what reaches Cloudflare is exactly what
was imported. A deploy works on a copy in which three settings are rewritten;
the shipped files themselves are never changed.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import stat
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Collection

from bunri.pocket.deploy.messages import DeployError, plain

PACKAGE_DIR = Path(__file__).resolve().parent.parent
BUNDLE_DIR = PACKAGE_DIR / "bundle"
BUNDLE_SOURCE = PACKAGE_DIR / "bundle-source.json"

MANIFEST_NAME = "manifest.json"
SCHEMA_VERSION = 1
SOURCE_SCHEMA_VERSION = 1
# Far above what a Pocket needs; keeps a wrong file from being copied around.
MAX_TOTAL_BYTES = 32 * 1024 * 1024
MAX_FILES = 2000
MAX_MANIFEST_BYTES = 1024 * 1024

APP_NAME = "bunri-pocket"
ENTRY = "index.js"
CONFIG = "wrangler.jsonc"
ASSETS_DIR = "public"
BUCKET_BINDING = "POCKET_BUCKET"
ASSETS_BINDING = "ASSETS"
RATE_LIMITER = "LOGIN_RATE_LIMITER"
SECRET_NAMES = ("SETUP_TOKEN_HASH", "PASSWORD_PEPPER", "SESSION_HMAC_KEY")
WRANGLER_CONFIG_NAMES = ("wrangler.jsonc", "wrangler.json", "wrangler.toml")
# The only settings a config may have. Any other one could reach something
# besides the Worker and its bucket (routes, schedules, more bindings), or run
# a command on this computer.
_CONFIG_KEYS = frozenset(
    {
        "name", "main", "compatibility_date", "preview_urls", "secrets", "r2_buckets", "assets", "ratelimits",
        "no_bundle", "find_additional_modules", "workers_dev",
    }
)

_NAME = re.compile(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]")
_VERSION = re.compile(r"(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})")
_SHA256 = re.compile(r"[0-9a-f]{64}")


class BundleError(DeployError):
    def __init__(self, reason: str) -> None:
        super().__init__("bundle", f"Bunri Pocket の一式を確認できません: {reason}")


@dataclass(frozen=True)
class BundleFile:
    path: str
    sha256: str
    size: int


@dataclass(frozen=True)
class Bundle:
    root: Path
    app_version: str
    tag: str
    commit: str
    wrangler_version: str
    node_minimum: str
    worker_name: str
    files: tuple[BundleFile, ...]
    manifest_sha256: str
    manifest_bytes: bytes = field(repr=False)


def is_valid_name(name: str) -> bool:
    """Lowercase letters, digits and hyphens, 3 to 63 characters."""
    return _NAME.fullmatch(name) is not None


def version_key(version: str) -> tuple[int, int, int]:
    match = _VERSION.fullmatch(version)
    if match is None:
        raise ValueError("version must be X.Y.Z")
    major, minor, patch = (int(part) for part in match.groups())
    return major, minor, patch


def is_version(value: object) -> bool:
    return isinstance(value, str) and _VERSION.fullmatch(value) is not None


def _no_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError("duplicate key")
    return value


def _parse_json(raw: bytes, name: str) -> dict[str, Any]:
    try:
        value = json.loads(raw.decode("utf-8"), object_pairs_hook=_no_duplicate_keys)
    except (ValueError, RecursionError):
        raise BundleError(f"{name} を JSON として読めません") from None
    if not isinstance(value, dict):
        raise BundleError(f"{name} の形が違います")
    return value


def _section(manifest: dict[str, Any], name: str, keys: set[str]) -> dict[str, Any]:
    value = manifest[name]
    if not isinstance(value, dict) or set(value) != keys:
        raise BundleError(f"manifest の {name} の形が違います")
    return value


def _require(condition: bool, item: str) -> None:
    if not condition:
        raise BundleError(f"manifest の {item} が違います")


def _is_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def is_safe_path(path: object) -> bool:
    """A relative, `/`-separated path that stays below its root."""
    if not isinstance(path, str) or not path or "\\" in path or re.search(r"[\x00-\x1f\x7f]", path):
        return False
    return all(part not in ("", ".", "..") for part in path.split("/"))


def _parse_files(value: object) -> tuple[BundleFile, ...]:
    _require(isinstance(value, list) and 0 < len(value) <= MAX_FILES, "files")
    files: list[BundleFile] = []
    for item in value:
        _require(isinstance(item, dict) and set(item) == {"path", "sha256", "size"}, "files")
        if not is_safe_path(item["path"]):
            raise BundleError("manifest に使えないパスがあります")
        _require(isinstance(item["sha256"], str) and _SHA256.fullmatch(item["sha256"]) is not None, "files の sha256")
        _require(_is_int(item["size"]) and item["size"] >= 0, "files の size")
        files.append(BundleFile(item["path"], item["sha256"], item["size"]))
    paths = [item.path for item in files]
    _require(len(set(paths)) == len(paths) and MANIFEST_NAME not in paths, "files の path")
    _require({ENTRY, CONFIG, "LICENSE"} <= set(paths), "files の path")
    for path in paths:
        _require(path in (ENTRY, CONFIG, "LICENSE") or path.startswith(ASSETS_DIR + "/"), "files の path")
    # wrangler does not deploy when the assets directory is missing.
    _require(any(path.startswith(ASSETS_DIR + "/") for path in paths), "files の path")
    if sum(item.size for item in files) > MAX_TOTAL_BYTES:
        raise BundleError("合計の大きさが上限を超えています")
    return tuple(files)


def _parse_manifest(root: Path, raw: bytes, wrangler_version: str, node_minimum: str) -> Bundle:
    manifest = _parse_json(raw, MANIFEST_NAME)
    if not _is_int(manifest.get("schema_version")) or manifest["schema_version"] != SCHEMA_VERSION:
        raise BundleError("manifest の schema_version に対応していません")
    expected = {
        "schema_version", "app", "source", "wrangler", "node", "entry", "config",
        "assets_dir", "resources", "secrets", "bundled_packages", "files",
    }
    if set(manifest) != expected:
        raise BundleError("manifest の項目が違います")
    app = _section(manifest, "app", {"name", "version"})
    source = _section(manifest, "source", {"tag", "commit"})
    wrangler = _section(manifest, "wrangler", {"version"})
    node = _section(manifest, "node", {"minimum"})
    resources = _section(manifest, "resources", {"worker_name", "bucket_name", "bucket_binding"})

    _require(app["name"] == APP_NAME, "app.name")
    _require(is_version(app["version"]), "app.version")
    if source["tag"] is None:
        raise BundleError("タグの検査を外して作られた一式です(source.tag がありません)")
    _require(source["tag"] == "v" + app["version"], "source.tag")
    _require(isinstance(source["commit"], str) and re.fullmatch(r"[0-9a-f]{40}", source["commit"]) is not None, "source.commit")
    _require(is_version(wrangler["version"]), "wrangler.version")
    if wrangler["version"] != wrangler_version:
        raise BundleError("wrangler の版が、Bunri の lockfile の版と違います")
    _require(is_version(node["minimum"]), "node.minimum")
    if node["minimum"] != node_minimum:
        raise BundleError("Node.js の最低の版が、Bunri の lockfile にある wrangler の要件と違います")
    _require(manifest["entry"] == ENTRY, "entry")
    _require(manifest["config"] == CONFIG, "config")
    _require(manifest["assets_dir"] == ASSETS_DIR, "assets_dir")
    # The names a set of files comes with are fixed. Another name is given
    # only to the copy a deploy works on.
    _require(resources["worker_name"] == APP_NAME, "resources.worker_name")
    _require(resources["bucket_name"] == APP_NAME, "resources.bucket_name")
    _require(resources["bucket_binding"] == BUCKET_BINDING, "resources.bucket_binding")
    _require(manifest["secrets"] == list(SECRET_NAMES), "secrets")
    packages = manifest["bundled_packages"]
    _require(isinstance(packages, list), "bundled_packages")
    for package in packages:
        _require(
            isinstance(package, dict)
            and set(package) == {"name", "version", "license"}
            and all(isinstance(value, str) and value for value in package.values()),
            "bundled_packages",
        )
    return Bundle(
        root=root,
        app_version=app["version"],
        tag=source["tag"],
        commit=source["commit"],
        wrangler_version=wrangler["version"],
        node_minimum=node["minimum"],
        worker_name=resources["worker_name"],
        files=_parse_files(manifest["files"]),
        manifest_sha256=hashlib.sha256(raw).hexdigest(),
        manifest_bytes=raw,
    )


def _only(value: object, keys: Collection[str], item: str = "") -> dict[str, Any]:
    """`value` as an object without other keys; only their names are shown."""
    if not isinstance(value, dict):
        raise BundleError(f"設置用 config の {item} が違います")
    extra = sorted(set(value) - set(keys))
    if extra:
        names = "、".join(plain(f"{item}.{key}" if item else key, 80) for key in extra[:5])
        raise BundleError(f"設置用 config に、使えない項目があります({names})")
    return value


def _are_routing_rules(rules: list[str]) -> bool:
    """Whether wrangler deploys with these `assets.run_worker_first` rules.

    It wants one to a hundred of them, each starting with `/` or, to leave
    paths to the assets, with `!/`, and at least one of the first kind.
    Within a kind, none may be too long, repeated, or covered by another
    that ends in `*`.
    """
    if not 0 < len(rules) <= 100 or not all(rule.startswith(("/", "!/")) for rule in rules):
        return False
    kinds = [rule for rule in rules if rule.startswith("/")], [rule for rule in rules if rule.startswith("!")]
    if not kinds[0]:
        return False
    for kind in kinds:
        # wrangler counts as JavaScript does, in UTF-16 units.
        if len(set(kind)) != len(kind) or any(len(rule.encode("utf-16-le", "surrogatepass")) > 200 for rule in kind):
            return False
        if any(one != other and one.endswith("*") and other.startswith(one[:-1]) for one in kind for other in kind):
            return False
    return True


def _check_config(config: dict[str, Any], bundle: Bundle) -> None:
    def require(condition: bool, item: str) -> None:
        if not condition:
            raise BundleError(f"設置用 config の {item} が違います")

    _only(config, _CONFIG_KEYS)
    require(config.get("name") == bundle.worker_name, "name")
    require(config.get("main") == ENTRY, "main")
    require(config.get("no_bundle") is True, "no_bundle")
    require(config.get("find_additional_modules") is False, "find_additional_modules")
    require(config.get("workers_dev") is True, "workers_dev")
    require(config.get("preview_urls") is False, "preview_urls")
    date = config.get("compatibility_date")
    require(isinstance(date, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", date) is not None, "compatibility_date")
    required = _only(config.get("secrets"), ("required",), "secrets").get("required")
    require(
        isinstance(required, list)
        and all(isinstance(name, str) for name in required)
        and sorted(required) == sorted(SECRET_NAMES),
        "secrets.required",
    )
    buckets = config.get("r2_buckets")
    require(isinstance(buckets, list) and len(buckets) == 1, "r2_buckets")
    bucket = _only(buckets[0], ("binding", "bucket_name"), "r2_buckets")
    require(bucket == {"binding": BUCKET_BINDING, "bucket_name": bundle.worker_name}, "r2_buckets")

    assets = _only(config.get("assets"), ("directory", "binding", "run_worker_first"), "assets")
    directory = assets.get("directory")
    require(
        isinstance(directory, str) and re.fullmatch(r"(\./)?" + ASSETS_DIR + r"/?", directory) is not None,
        "assets.directory",
    )
    require(assets.get("binding") == ASSETS_BINDING, "assets.binding")
    first = assets.get("run_worker_first", False)
    require(
        isinstance(first, bool)
        or (isinstance(first, list) and all(isinstance(rule, str) for rule in first) and _are_routing_rules(first)),
        "assets.run_worker_first",
    )

    limits = config.get("ratelimits")
    require(isinstance(limits, list) and len(limits) == 1, "ratelimits")
    limiter = _only(limits[0], ("name", "namespace_id", "simple"), "ratelimits")
    require(limiter.get("name") == RATE_LIMITER, "ratelimits.name")
    require(isinstance(limiter.get("namespace_id"), str), "ratelimits.namespace_id")
    simple = _only(limiter.get("simple"), ("limit", "period"), "ratelimits.simple")
    require(_is_int(simple.get("limit")) and simple["limit"] > 0, "ratelimits.simple.limit")
    # The only periods wrangler accepts.
    require(_is_int(simple.get("period")) and simple["period"] in (10, 60), "ratelimits.simple.period")


def _regular_files(root: Path) -> set[str]:
    """Every file below `root`; anything that is not a plain file is refused."""
    found: set[str] = set()
    pending = [(root, "")]
    while pending:
        directory, prefix = pending.pop()
        with os.scandir(directory) as entries:
            for entry in entries:
                relative = prefix + entry.name
                if entry.is_symlink():
                    raise BundleError("symlink が含まれています")
                if entry.is_dir(follow_symlinks=False):
                    pending.append((Path(entry.path), relative + "/"))
                elif entry.is_file(follow_symlinks=False):
                    found.add(relative)
                else:
                    raise BundleError("通常のファイルではないものが含まれています")
                if len(found) > MAX_FILES + 1:
                    raise BundleError("ファイルが多すぎます")
    return found


def _read(path: Path, limit: int) -> bytes:
    """Read a plain file without following a link in its last component."""
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
    with os.fdopen(fd, "rb") as stream:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise BundleError("通常のファイルではないものが含まれています")
        return stream.read(limit + 1)


def _read_verified(root: Path, item: BundleFile) -> bytes:
    data = _read(root.joinpath(*item.path.split("/")), item.size)
    if len(data) != item.size or hashlib.sha256(data).hexdigest() != item.sha256:
        raise BundleError("ファイルの内容が manifest と違います")
    return data


def verify_bundle(root: Path, *, wrangler_version: str, node_minimum: str, manifest_sha256: str | None) -> Bundle:
    """Check a set of files against its manifest and return what it says.

    `wrangler_version` and `node_minimum` are what Bunri's lockfile pins.
    `manifest_sha256` is the value obtained separately from the files; None
    skips only that comparison.
    """
    try:
        if root.is_symlink() or not root.is_dir():
            raise BundleError("ディレクトリがありません")
        present = _regular_files(root)
        if MANIFEST_NAME not in present:
            raise BundleError("manifest.json がありません")
        raw = _read(root / MANIFEST_NAME, MAX_MANIFEST_BYTES)
        if len(raw) > MAX_MANIFEST_BYTES:
            raise BundleError("manifest.json が大きすぎます")
        if manifest_sha256 is not None and hashlib.sha256(raw).hexdigest() != manifest_sha256:
            raise BundleError("manifest.json の SHA-256 が、指定された値と違います")
        bundle = _parse_manifest(root, raw, wrangler_version, node_minimum)
        listed = {item.path for item in bundle.files}
        if present - {MANIFEST_NAME} - listed:
            raise BundleError("manifest に無いファイルが含まれています")
        if listed - present:
            raise BundleError("manifest にあるファイルが足りません")
        config = b""
        for item in bundle.files:
            data = _read_verified(root, item)
            if item.path == CONFIG:
                config = data
        _check_config(_parse_json(config, CONFIG), bundle)
    except OSError:
        raise BundleError("ファイルを読み取れません") from None
    return bundle


def source_record(bundle: Bundle) -> bytes:
    document = {
        "schema_version": SOURCE_SCHEMA_VERSION,
        "tag": bundle.tag,
        "commit": bundle.commit,
        "manifest_sha256": bundle.manifest_sha256,
    }
    return (json.dumps(document, indent=2) + "\n").encode("ascii")


def load_bundled(
    *, wrangler_version: str, node_minimum: str, bundle_dir: Path | None = None, source: Path | None = None
) -> Bundle:
    """Check the set shipped with this Bunri against its import record."""
    root = BUNDLE_DIR if bundle_dir is None else bundle_dir
    record_path = BUNDLE_SOURCE if source is None else source
    try:
        record = _parse_json(record_path.read_bytes(), record_path.name)
    except OSError:
        raise BundleError("取り込みの記録を読み取れません") from None
    if set(record) != {"schema_version", "tag", "commit", "manifest_sha256"} or record["schema_version"] != SOURCE_SCHEMA_VERSION:
        raise BundleError("取り込みの記録の形が違います")
    expected = record["manifest_sha256"]
    if not isinstance(expected, str) or _SHA256.fullmatch(expected) is None:
        raise BundleError("取り込みの記録の形が違います")
    bundle = verify_bundle(root, wrangler_version=wrangler_version, node_minimum=node_minimum, manifest_sha256=expected)
    if (record["tag"], record["commit"]) != (bundle.tag, bundle.commit):
        raise BundleError("取り込みの記録と manifest が一致しません")
    return bundle


def has_bundled() -> bool:
    return BUNDLE_DIR.is_dir()


def check_parent_configs(directory: Path) -> None:
    """Refuse to work below someone else's wrangler config.

    Some commands take no `--config` and look for one from the working
    directory upwards, so a config in a parent could steer them.
    """
    resolved = directory.resolve()
    for parent in (resolved, *resolved.parents):
        for name in WRANGLER_CONFIG_NAMES:
            if os.path.lexists(parent / name):
                raise DeployError(
                    "parent_config",
                    f"出力先の上のディレクトリに wrangler の設定ファイル({name})があります。"
                    "それを読み込むおそれがあるため、止めました。別の出力先を指定してください。",
                )


def copy_files(bundle: Bundle, destination: Path) -> None:
    """Copy the listed files, checking each one again as it is read."""
    try:
        for item in bundle.files:
            data = _read_verified(bundle.root, item)
            path = destination.joinpath(*item.path.split("/"))
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
    except OSError:
        raise BundleError("一式を複製できません") from None


def write_config(directory: Path, name: str, *, workers_dev: bool) -> Path:
    """Rewrite the three settings that differ per installation."""
    path = directory / CONFIG
    try:
        config = _parse_json(path.read_bytes(), CONFIG)
        config["name"] = name
        config["r2_buckets"][0]["bucket_name"] = name
        config["workers_dev"] = workers_dev
        path.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except OSError:
        raise BundleError("一式を複製できません") from None
    return path


def make_work_copy(bundle: Bundle, directory: Path, name: str, *, workers_dev: bool) -> Path:
    """Fill the empty `directory` and return the path of its config."""
    copy_files(bundle, directory)
    return write_config(directory, name, workers_dev=workers_dev)
