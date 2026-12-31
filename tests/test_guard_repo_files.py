"""The files that build, check and serve Bunri keep their guards.

Only what these files say is looked at: not what the shell makes of a script,
and not whether a package does what its lockfile entry promises.
"""

from __future__ import annotations

import json
import re
import tomllib
from pathlib import Path
from typing import Any

import pytest
import yaml

from checkout_only import skip_module_without

_REPO_ROOT = Path(__file__).resolve().parents[1]
_MAKEFILE = _REPO_ROOT / "Makefile"
_WORKFLOWS = _REPO_ROOT / ".github" / "workflows"
_PUBLIC = _REPO_ROOT / "pocket" / "public"
_POCKET_PACKAGE = _REPO_ROOT / "pocket" / "package.json"
_POCKET_LOCK = _REPO_ROOT / "pocket" / "package-lock.json"
_DEPLOY_TOOLS = _REPO_ROOT / "src" / "bunri" / "pocket" / "deploy" / "npm"
skip_module_without(_MAKEFILE)


# --- Makefile -----------------------------------------------------------------------


def make_references(text: str) -> list[str]:
    """The lines where `make` puts something into a recipe. `$$`, which leaves
    a dollar sign to the shell, is the only use of `$`: a variable given on
    the command line would be read as `make` syntax and then by a shell."""
    return [line for line in text.splitlines() if "$" in line.replace("$$", "")]


def test_make_expands_nothing():
    text = _MAKEFILE.read_text(encoding="utf-8")
    assert "$$" in text
    assert make_references(text) == []


def test_a_reference_to_a_make_variable_is_found():
    assert make_references("all:\n\techo $$HOME\n\techo $(X)\n\techo $$$@") == ["\techo $(X)", "\techo $$$@"]


# --- Workflows ------------------------------------------------------------------------

# Every permission a job asks for itself, with the reason.
_ALLOWED_JOB_PERMISSIONS = {
    ("manual.yml", "publish", "contents: read"): "checks out the manual; the permissions of a job replace those of the workflow",
    ("manual.yml", "publish", "pages: write"): "deploys the manual to GitHub Pages",
    ("manual.yml", "publish", "id-token: write"): "shows GitHub Pages which workflow the deployment comes from",
}


def job_permissions(name: str, workflow: dict[Any, Any]) -> set[tuple[str, str, str]]:
    found = set()
    for key, job in workflow["jobs"].items():
        own = job.get("permissions") or {}
        entries = [own] if isinstance(own, str) else [f"{scope}: {access}" for scope, access in own.items()]
        found |= {(name, key, entry) for entry in entries}
    return found


def workflow_problems(name: str, text: str) -> list[str]:
    workflow = yaml.safe_load(text)
    problems = []
    if workflow.get("permissions") != {"contents": "read"}:
        problems.append(f"{name}: permissions is not exactly `contents: read`")
    # YAML 1.1, which PyYAML follows, reads the key `on` as true. These two
    # events run with the rights of this repository on what someone else sent.
    events = workflow[True]
    problems += [f"{name}: runs on {event}" for event in ("pull_request_target", "workflow_run") if event in events]
    for key, job in workflow["jobs"].items():
        if any("${{" in step.get("run", "") for step in job.get("steps", [])):
            problems.append(f"{name}: a script of the job {key} contains an expression; pass it through env")
    if re.search(r"\$\{\{[^}]*\bsecrets\b|^\s*secrets:", text, re.MULTILINE):
        problems.append(f"{name}: refers to secrets")
    return problems


def required_checks(workflow: dict[Any, Any]) -> dict[str, str]:
    """The jobs shown under the name of a required check. One that is renamed
    is waited for forever, and another job under its name would pass for it."""
    shown = {key: job.get("name", key) for key, job in workflow["jobs"].items()}
    return {key: name for key, name in shown.items() if name in ("test", "pocket")}


def test_no_workflow_has_more_rights_than_it_needs():
    workflows = {path.name: path.read_text(encoding="utf-8") for path in sorted(_WORKFLOWS.glob("*.y*ml"))}
    assert [problem for name, text in workflows.items() for problem in workflow_problems(name, text)] == []
    # A permission that is not on the list is refused, and so is one on it that no job has.
    permissions = [job_permissions(name, yaml.safe_load(text)) for name, text in workflows.items()]
    assert set().union(*permissions) == set(_ALLOWED_JOB_PERMISSIONS)
    assert all(_ALLOWED_JOB_PERMISSIONS.values())
    assert required_checks(yaml.safe_load(workflows["ci.yml"])) == {"test": "test", "pocket": "pocket"}


_WORKFLOW = """
on:
  pull_request:
permissions:
  contents: read
jobs:
  test:
    steps:
      - env:
          BASE: ${{ github.event.before }}
        run: echo "$BASE"
"""


@pytest.mark.parametrize(
    ("before", "after", "reason"),
    [
        ("contents: read", "contents: write", "permissions is not exactly `contents: read`"),
        ("pull_request:", "pull_request_target:", "runs on pull_request_target"),
        ("github.event.before", "secrets.TOKEN", "refers to secrets"),
        ('"$BASE"', "${{ github.event.before }}", "a script of the job test contains an expression; pass it through env"),
    ],
)
def test_a_workflow_with_more_rights_is_found(before, after, reason):
    assert workflow_problems("example.yml", _WORKFLOW) == []
    assert workflow_problems("example.yml", _WORKFLOW.replace(before, after)) == [f"example.yml: {reason}"]


def test_the_permissions_and_the_name_of_a_job_are_found():
    workflow = {"jobs": {"test": {"name": "Tests", "permissions": {"pages": "write"}}, "all": {"name": "test", "permissions": "write-all"}}}
    assert job_permissions("example.yml", workflow) == {("example.yml", "test", "pages: write"), ("example.yml", "all", "write-all")}
    assert required_checks(workflow) == {"all": "test"}


# --- What Bunri Pocket serves ------------------------------------------------------------

# The whole file, comments aside. A second block could change the headers for some paths.
_HEADERS = """\
/*
  Content-Security-Policy: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; media-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'
  X-Content-Type-Options: nosniff
  Referrer-Policy: no-referrer
  X-Frame-Options: DENY
  Strict-Transport-Security: max-age=31536000
"""


def header_lines(text: str) -> list[str]:
    return [line.rstrip() for line in text.splitlines() if line.strip() and not line.lstrip().startswith("#")]


def test_everything_is_served_with_the_same_strict_headers():
    assert header_lines((_PUBLIC / "_headers").read_text(encoding="utf-8")) == header_lines(_HEADERS)


@pytest.mark.parametrize(
    ("before", "after"),
    [("script-src 'self'", "script-src 'self' 'unsafe-inline'"), ("  X-Frame-Options: DENY\n", ""), ("31536000\n", "31536000\n/setup.html\n")],
)
def test_changed_headers_are_found(before, after):
    assert header_lines(f"# A comment\n\n{_HEADERS}") == header_lines(_HEADERS)
    assert header_lines(_HEADERS.replace(before, after)) != header_lines(_HEADERS)


# Text that becomes markup or code, and copies that outlive the session.
_FORBIDDEN_IN_THE_APP = re.compile(
    r"innerHTML|outerHTML|insertAdjacentHTML|document\s*\.\s*write|\beval\s*\(|new\s+Function\b|srcdoc|javascript:"
    r"|serviceWorker|localStorage|sessionStorage|indexedDB",
    re.IGNORECASE,
)


def test_the_app_builds_no_markup_or_code_and_stores_nothing():
    files = [path for path in sorted(_PUBLIC.rglob("*")) if path.suffix in (".js", ".mjs", ".html")]
    assert {"app.js", "index.html"} <= {path.name for path in files}
    assert [(path.name, _FORBIDDEN_IN_THE_APP.findall(path.read_text(encoding="utf-8"))) for path in files] == [(path.name, []) for path in files]


@pytest.mark.parametrize("code", ["a.innerHTML = b;", "document.write(b);", "localStorage.setItem('a', b);"])
def test_markup_code_or_storage_in_the_app_is_found(code):
    assert _FORBIDDEN_IN_THE_APP.search(code)


# --- package-lock.json ----------------------------------------------------------------------

_INSTALL_SCRIPTS = {"esbuild", "fsevents", "workerd"}
# The programs that set up and serve the Pocket, each with the package that starts it.
_TOOLS = {
    "wrangler": "",
    "miniflare": "wrangler",
    "workerd": "wrangler",
    "esbuild": "wrangler",
    "undici": "miniflare",
    "ws": "miniflare",
    "sharp": "miniflare",
}


def _load(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8"))


def _packages(lock: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """The packages by where they are installed, without the project itself."""
    return {path: entry for path, entry in lock["packages"].items() if path}


def _name(path: str, entry: dict[str, Any]) -> str:
    # An entry installed under another name says what it is.
    return entry.get("name", path.rpartition("node_modules/")[2])


def npm_problems(lock: dict[str, Any]) -> list[str]:
    """Everything comes from the public registry with a hash, and only known
    packages run a program when they are installed."""
    problems = []
    for path, entry in _packages(lock).items():
        if not entry.get("resolved", "").startswith("https://registry.npmjs.org/"):
            problems.append(f"{path} is fetched from {entry.get('resolved')}")
        if not entry.get("integrity", "").startswith("sha512-"):
            problems.append(f"{path} has no SHA-512 integrity")
        if entry.get("hasInstallScript") and _name(path, entry) not in _INSTALL_SCRIPTS:
            problems.append(f"{path} has an install script")
    return problems


def tool_versions(lock: dict[str, Any]) -> dict[str, str]:
    """The version of each tool that the package starting it finds: the one
    installed below that package, or else the one at the top."""
    packages = _packages(lock)
    return {
        tool: packages.get(f"node_modules/{user}/node_modules/{tool}", packages.get(f"node_modules/{tool}", {})).get("version", "missing")
        for tool, user in _TOOLS.items()
    }


def override_problems(package: dict[str, Any], lock: dict[str, Any]) -> list[str]:
    """A version forced in package.json is the only one in the lockfile."""
    problems = []
    for name, version in package["overrides"].items():
        found = {entry["version"] for path, entry in _packages(lock).items() if _name(path, entry) == name}
        if found != {version}:
            problems.append(f"{name} is overridden with {version}, but the lockfile has {sorted(found)}")
    return problems


@pytest.mark.parametrize("path", [_POCKET_LOCK, _DEPLOY_TOOLS / "package-lock.json"], ids=["pocket", "deploy"])
def test_npm_packages_come_from_the_registry_with_a_hash(path):
    lock = _load(path)
    assert len(_packages(lock)) >= 50
    assert npm_problems(lock) == []


def test_the_pocket_is_developed_and_deployed_with_the_same_tools():
    versions = tool_versions(_load(_POCKET_LOCK))
    assert "missing" not in versions.values()
    assert versions == tool_versions(_load(_DEPLOY_TOOLS / "package-lock.json"))


@pytest.mark.parametrize(
    ("package", "lock"),
    [(_POCKET_PACKAGE, _POCKET_LOCK), (_DEPLOY_TOOLS / "package.json", _DEPLOY_TOOLS / "package-lock.json")],
    ids=["pocket", "deploy"],
)
def test_overridden_versions_are_in_the_lockfiles(package, lock):
    assert override_problems(_load(package), _load(lock)) == []


def _lock(**changed: Any) -> dict[str, Any]:
    entry = {"version": "1.0.0", "resolved": "https://registry.npmjs.org/a/-/a-1.0.0.tgz", "integrity": "sha512-AAAA"}
    return {"packages": {"": {}, "node_modules/a": {**entry, **changed}}}


@pytest.mark.parametrize(
    ("changed", "reason"),
    [
        ({"resolved": "https://example.test/a.tgz"}, "node_modules/a is fetched from https://example.test/a.tgz"),
        ({"integrity": "sha1-AAAA"}, "node_modules/a has no SHA-512 integrity"),
        ({"hasInstallScript": True}, "node_modules/a has an install script"),
    ],
)
def test_an_npm_package_from_elsewhere_or_with_a_script_is_found(changed, reason):
    assert npm_problems(_lock()) == []
    assert npm_problems(_lock(**changed)) == [reason]


def test_the_tool_that_is_started_is_the_one_compared():
    lock = {"packages": {"node_modules/ws": {"version": "1"}, "node_modules/miniflare/node_modules/ws": {"version": "2"}}}
    assert tool_versions(lock)["ws"] == "2"
    assert tool_versions(lock)["sharp"] == "missing"


def test_an_override_without_effect_is_found():
    assert override_problems({"overrides": {"a": "1.0.0"}}, _lock()) == []
    problems = override_problems({"overrides": {"a": "2.0.0", "b": "1.0.0"}}, _lock())
    assert problems == [
        "a is overridden with 2.0.0, but the lockfile has ['1.0.0']",
        "b is overridden with 1.0.0, but the lockfile has []",
    ]


# --- uv.lock ---------------------------------------------------------------------------------

_SOURCES = ({"registry": "https://pypi.org/simple"}, {"registry": "https://download.pytorch.org/whl/cpu"})
_FILE_HOSTS = ("https://files.pythonhosted.org/", "https://download-r2.pytorch.org/")


def _files(package: dict[str, Any]) -> list[dict[str, Any]]:
    return [*([package["sdist"]] if "sdist" in package else []), *package.get("wheels", [])]


def uv_problems(lock: dict[str, Any], project: dict[str, Any]) -> list[str]:
    """Everything comes from the known indexes with a hash, and nothing limits
    the versions to those of a past day."""
    settings = [*lock.get("options", {}), *project["tool"]["uv"]]
    problems = [f"{key} is set" for key in settings if key.startswith("exclude-newer")]
    for package in lock["package"]:
        name, source = package["name"], package["source"]
        if source not in _SOURCES and (name, source) != ("bunri", {"editable": "."}):
            problems.append(f"{name} comes from {source}")
        for file in _files(package):
            if not file.get("url", "").startswith(_FILE_HOSTS):
                problems.append(f"{name} is fetched from {file.get('url')}")
            if not file.get("hash", "").startswith("sha256:"):
                problems.append(f"{name} has a file without a SHA-256 hash")
    return problems


def test_python_packages_come_from_the_known_indexes_with_a_hash():
    lock, project = (tomllib.loads((_REPO_ROOT / name).read_text(encoding="utf-8")) for name in ("uv.lock", "pyproject.toml"))
    assert sum(len(_files(package)) for package in lock["package"]) >= 500
    assert uv_problems(lock, project) == []


_FILE = {"url": "https://files.pythonhosted.org/a.whl", "hash": "sha256:00"}


@pytest.mark.parametrize(
    ("changed", "options", "reason"),
    [
        ({"source": {"git": "https://example.test/a"}}, {}, "a comes from {'git': 'https://example.test/a'}"),
        ({"wheels": [{**_FILE, "url": "https://example.test/a.whl"}]}, {}, "a is fetched from https://example.test/a.whl"),
        ({"sdist": {"url": _FILE["url"]}}, {}, "a has a file without a SHA-256 hash"),
        ({}, {"exclude-newer": "2026-01-01T00:00:00Z"}, "exclude-newer is set"),
    ],
)
def test_a_python_package_from_elsewhere_or_a_cutoff_is_found(changed, options, reason):
    package = {"name": "a", "source": _SOURCES[0], "wheels": [_FILE]}
    assert uv_problems({"package": [package]}, {"tool": {"uv": {}}}) == []
    assert uv_problems({"options": options, "package": [{**package, **changed}]}, {"tool": {"uv": {}}}) == [reason]
