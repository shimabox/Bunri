"""The links in README.md and docs/*.md lead somewhere, and the commands exist.

Not looked at: whether other sites answer, `bunri <file>` (its argument has to
be a file that is there), and the commands of other tools.
"""

from __future__ import annotations

import re
import shlex
from pathlib import Path

import typer.main

from bunri.lr_split_cli import app as lr_split_app
from bunri.player_cli import app as player_app
from bunri.pocket.cli import app as pocket_app
from bunri.web.cli import app as web_app
from checkout_only import skip_module_without

_REPO_ROOT = Path(__file__).resolve().parents[1]
_README = _REPO_ROOT / "README.md"
_MAKEFILE = _REPO_ROOT / "Makefile"
_DOCS = _REPO_ROOT / "docs"
skip_module_without(_DOCS)
_MANUAL_URL = "https://shimabox.github.io/Bunri/"
_INLINE_CODE = re.compile(r"`([^`]+)`")
_COMMANDS = {
    name: typer.main.get_command(app)
    for name, app in {"bunri pocket ": pocket_app, "bunri lr-split ": lr_split_app, "bunri player ": player_app, "bunri-web ": web_app}.items()
}


class _Document:
    """A Markdown file, taken apart into its code and the text around it."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.code: list[str] = []
        lines: list[str] = []
        fenced = False
        for line in path.read_text(encoding="utf-8").splitlines():
            if line.lstrip().startswith("```"):
                fenced = not fenced
            else:
                (self.code if fenced else lines).append(line)
        assert not fenced, path.name
        self.inline = [code for line in lines for code in _INLINE_CODE.findall(line)]
        self.text = "\n".join(_INLINE_CODE.sub("", line) for line in lines)
        self.links = [inline or automatic for inline, automatic in re.findall(r"\]\(([^)]*)\)|<(\w+:[^>]*)>", self.text)]
        self.names = re.findall(r'<a name="([^"]+)"></a>', self.text)


_DOCUMENTS = [_Document(path) for path in (_README, *sorted(_DOCS.glob("*.md")))]
_LINKS = [(document, link) for document in _DOCUMENTS for link in document.links]


def test_links_are_written_in_one_of_three_ways() -> None:
    assert len(_DOCUMENTS) > 1 and _LINKS
    # A relative path, a name within the page, or an https address.
    allowed = re.compile(r"https://\S+|(?![/\\]|\w+:)[^\s#]*(#[\w-]+)?")
    assert [(document.path.name, link) for document, link in _LINKS if not link or not allowed.fullmatch(link)] == []
    # Any other way to write a link would go unchecked.
    others = re.compile(r"\]\[|^\s*\[[^\]]+\]:|\b(?:href|src)\s*=", re.MULTILINE)
    assert [(document.path.name, others.findall(document.text)) for document in _DOCUMENTS if others.search(document.text)] == []


def test_links_within_the_repository_lead_somewhere() -> None:
    broken = []
    for document, link in _LINKS:
        if link.startswith("https://"):
            continue
        path, _, name = link.partition("#")
        target = (document.path.parent / path).resolve() if path else document.path
        if not target.is_relative_to(_REPO_ROOT) or not target.exists() or (name and name not in _Document(target).names):
            broken.append((document.path.name, link))
    assert broken == []


def test_links_into_the_manual_lead_somewhere() -> None:
    ids = re.findall(r'\bid="([^"]+)"', (_DOCS / "manual" / "index.html").read_text(encoding="utf-8"))
    links = [(document.path.name, link) for document, link in _LINKS if link.startswith(_MANUAL_URL + "#")]
    assert links
    assert [(name, link) for name, link in links if link.partition("#")[2] not in ids] == []


def test_the_commands_are_ones_bunri_accepts() -> None:
    found = set()
    for document in _DOCUMENTS:
        for prefix, command in _COMMANDS.items():
            # None is hidden in the running text, where it would go unchecked.
            assert prefix not in document.text, document.path.name
            for lines, is_example in ((document.code, True), (document.inline, False)):
                for line in lines:
                    if prefix not in line:
                        continue
                    found.add(prefix)
                    name, arguments = prefix.strip(), shlex.split(line.split(prefix, 1)[1], comments=True)
                    chosen = command
                    if prefix == "bunri pocket ":
                        name, *arguments = arguments
                        assert name in command.commands, line
                        chosen = command.commands[name]
                    # A command that is only mentioned by its name has no arguments to read.
                    if is_example or arguments:
                        # Reads the arguments as the command itself would, without
                        # running it; one it does not accept is raised as an error.
                        chosen.make_context(name, arguments)
    assert found == set(_COMMANDS)


def test_the_make_targets_exist() -> None:
    phony = re.search(r"^\.PHONY:(.*)$", _MAKEFILE.read_text(encoding="utf-8"), re.MULTILINE)
    assert phony is not None
    lines = [line.strip() for document in _DOCUMENTS for line in document.code if line.strip().startswith("make ")]
    assert lines
    assert [line for line in lines if not set(shlex.split(line, comments=True)[1:]) <= set(phony[1].split())] == []
