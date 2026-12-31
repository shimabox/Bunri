"""Static checks on the Dockerfile itself.

CI runs `uv sync` on the host (see .github/workflows/ci.yml), never inside a
built Docker image, so a missing `--extra web` on one of the Dockerfile's own
`uv sync` lines would never be caught by CI's own test run -- only a Docker
build (which CI deliberately doesn't do; see docs/plans's "やらないこと")
would surface it, and only at image-build time, not at pytest time. This
regression-tests the specific bug the dev-deps/dev stages had: their `uv
sync` lines installed the locked dependencies without the `web` extra, so
`import fastapi` (and therefore every tests/test_web_*.py test) failed inside
the `dev` image despite passing on a host `uv sync --extra web`.
"""

from __future__ import annotations

import ast
import itertools
from pathlib import Path

import pytest

from checkout_only import skip_module_without

_REPO_ROOT = Path(__file__).resolve().parents[1]
_DOCKERFILE = _REPO_ROOT / "Dockerfile"
skip_module_without(_DOCKERFILE)


def _uv_sync_lines(stage_lines: list[str]) -> list[str]:
    return [line for line in stage_lines if "uv sync" in line]


def _stage_lines(dockerfile_text: str, stage_name: str) -> list[str]:
    """Lines belonging to `FROM ... AS <stage_name>` up to (not including)
    the next `FROM` line, or end of file."""
    lines = dockerfile_text.splitlines()
    start = None
    for i, line in enumerate(lines):
        stripped = line.strip()
        if stripped.upper().startswith("FROM") and stripped.endswith(f"AS {stage_name}"):
            start = i
            break
    assert start is not None, f"stage {stage_name!r} not found in Dockerfile"
    end = len(lines)
    for i in range(start + 1, len(lines)):
        if lines[i].strip().upper().startswith("FROM"):
            end = i
            break
    return lines[start:end]


def test_dockerfile_exists():
    assert _DOCKERFILE.exists()


def test_a_module_is_skipped_only_outside_a_checkout(tmp_path: Path):
    path = tmp_path / "Dockerfile"
    with pytest.raises(pytest.skip.Exception, match="Dockerfile is not part of the dev image"):
        skip_module_without(path)
    # A linked worktree has a file here, any other checkout a directory.
    (tmp_path / ".git").write_text("gitdir: elsewhere\n", encoding="utf-8")
    skip_module_without(path)
    (tmp_path / ".git").unlink()
    (tmp_path / ".git").mkdir()
    skip_module_without(path)
    (tmp_path / ".git").rmdir()
    path.write_text("", encoding="utf-8")
    skip_module_without(path)


def test_dev_deps_stage_uv_sync_includes_web_extra():
    text = _DOCKERFILE.read_text(encoding="utf-8")
    sync_lines = _uv_sync_lines(_stage_lines(text, "dev-deps"))
    assert sync_lines, "expected at least one `uv sync` line in the dev-deps stage"
    assert all("--extra web" in line for line in sync_lines), sync_lines


def test_dev_stage_uv_sync_includes_web_extra():
    text = _DOCKERFILE.read_text(encoding="utf-8")
    sync_lines = _uv_sync_lines(_stage_lines(text, "dev"))
    assert sync_lines, "expected at least one `uv sync` line in the dev stage"
    assert all("--extra web" in line for line in sync_lines), sync_lines


def _copied_paths(stage_lines: list[str]) -> list[str]:
    """What the stage copies from the repository, not from another stage."""
    copies = [line.split()[1:] for line in stage_lines if line.startswith("COPY ")]
    return [source for words in copies if not words[0].startswith("--from") for source in words[:-1]]


_ROOT_EXPRESSIONS = ("Path(__file__).resolve().parent.parent", "Path(__file__).resolve().parents[1]")


def _repository_paths(source: str) -> set[str]:
    """The paths a test module builds from the root of the repository.

    `ROOT / "a" / "b"` gives "a/b", where `ROOT` is one of the expressions
    above or a module-level name for one. A part that is not a literal ends
    the path.
    """
    tree = ast.parse(source)
    roots = set(_ROOT_EXPRESSIONS)
    for node in tree.body:
        if isinstance(node, ast.Assign) and ast.unparse(node.value) in roots:
            roots.update(target.id for target in node.targets if isinstance(target, ast.Name))
    found = set()

    def visit(node: ast.AST) -> None:
        parts, start = [], node
        while isinstance(start, ast.BinOp) and isinstance(start.op, ast.Div):
            parts.insert(0, start.right)
            start = start.left
        if parts and ast.unparse(start) in roots:
            literal = itertools.takewhile(lambda part: isinstance(part, ast.Constant), parts)
            found.add("/".join(str(part.value) for part in literal))
            return
        for child in ast.iter_child_nodes(node):
            visit(child)

    visit(tree)
    return found - {""}


# The test modules of the first four skip themselves in the image
# (skip_module_without): .dockerignore leaves the Dockerfile out, setup.sh
# sets up a host, the Makefile holds shortcuts for a checkout, and docs is
# only read by people. The rest is read only by tests/test_guard_repo_files.py,
# which skips for the Makefile.
_NOT_IN_THE_DEV_IMAGE = {
    "Dockerfile",
    "Makefile",
    "docs",
    "setup.sh",
    ".github/workflows",
    "pocket/public",
    "pocket/package-lock.json",
}


def test_repository_paths_are_found_however_the_root_is_written():
    source = (
        "ROOT = Path(__file__).resolve().parents[1]\n"
        "A = ROOT / 'a' / 'b.json'\n"
        "B = Path(__file__).resolve().parent.parent / 'c'\n"
        "def test(name, tmp_path):\n"
        "    (ROOT / 'd' / name / 'e').read_text()\n"
        "    ROOT / name\n"
        "    tmp_path / 'f'\n"
    )
    assert _repository_paths(source) == {"a/b.json", "c", "d"}


def test_the_dev_stage_holds_every_repository_file_the_tests_read():
    text = _DOCKERFILE.read_text(encoding="utf-8")
    copied = _copied_paths(_stage_lines(text, "dev-deps") + _stage_lines(text, "dev"))
    assert all((_REPO_ROOT / path).exists() for path in copied), copied
    read = {
        path: module.name
        for module in sorted((_REPO_ROOT / "tests").glob("*.py"))
        for path in _repository_paths(module.read_text(encoding="utf-8"))
    }
    # Guards against a scan that finds nothing.
    assert {"scripts/check_pocket_bundle_version.py", "scripts/import_pocket_bundle.py", "pocket/fixtures"} <= set(read)
    missing = {
        path: module
        for path, module in read.items()
        if path not in _NOT_IN_THE_DEV_IMAGE and not any(path == c or path.startswith(c + "/") for c in copied)
    }
    assert missing == {}


def test_only_the_dev_stage_has_what_only_the_tests_need():
    text = _DOCKERFILE.read_text(encoding="utf-8")
    dev = _stage_lines(text, "dev")
    # tests/test_pocket_bundle_version.py runs git, which python:slim lacks.
    installs = [line for line in text.splitlines() if "apt-get install" in line and "git" in line.split()]
    assert len(installs) == 1 and installs[0] in dev
    test_only = [path for path in _copied_paths(text.splitlines()) if path.split("/")[0] in ("pocket", "scripts", "tests")]
    assert test_only == ["tests", "scripts", "pocket/fixtures", "pocket/schemas", "pocket/package.json"]
    assert [path for path in _copied_paths(dev) if path in test_only] == test_only


def test_deps_and_cpu_runtime_stages_deliberately_omit_web_extra():
    """Sanity guard against an over-broad fix: the shipped runtime image
    (`deps` -> `cpu`) must stay web-free -- the web extra (fastapi/uvicorn)
    is dev/test tooling for exercising the web UI, not something the CLI
    runtime image needs to carry."""
    text = _DOCKERFILE.read_text(encoding="utf-8")
    sync_lines = _uv_sync_lines(_stage_lines(text, "deps"))
    assert sync_lines
    assert all("--extra web" not in line for line in sync_lines), sync_lines


# --- StemLab -> Bunri rename regressions ------------------------------------
#
# The cpu/cuda stages' ENTRYPOINT, the model-cache env var, and the mount
# path are all things a copy-paste-driven rename could silently miss (the
# cuda stage in particular duplicates cpu's ENV/ENTRYPOINT rather than
# inheriting it -- see the stage comment above it), so pin them explicitly
# rather than relying on `git grep -i stemlab` staying clean forever.


def test_cpu_stage_entrypoint_is_bunri():
    text = _DOCKERFILE.read_text(encoding="utf-8")
    lines = _stage_lines(text, "cpu")
    entrypoints = [line.strip() for line in lines if line.strip().startswith("ENTRYPOINT")]
    assert entrypoints == ['ENTRYPOINT ["bunri"]'], entrypoints


def test_cuda_stage_entrypoint_is_bunri():
    text = _DOCKERFILE.read_text(encoding="utf-8")
    lines = _stage_lines(text, "cuda")
    entrypoints = [line.strip() for line in lines if line.strip().startswith("ENTRYPOINT")]
    assert entrypoints == ['ENTRYPOINT ["bunri"]'], entrypoints


def test_cpu_and_cuda_stages_use_bunri_model_dir():
    text = _DOCKERFILE.read_text(encoding="utf-8")
    for stage in ("uv-base", "cuda"):
        lines = _stage_lines(text, stage)
        env_text = "\n".join(lines)
        assert "BUNRI_MODEL_DIR=/root/.cache/bunri/models" in env_text, (stage, lines)
        assert "STEMLAB_MODEL_DIR" not in env_text, (stage, lines)


def test_no_stemlab_entry_point_remains():
    text = _DOCKERFILE.read_text(encoding="utf-8")
    assert "stemlab" not in text.lower()
