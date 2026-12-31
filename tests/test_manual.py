"""The manual in docs/manual is complete by itself and matches the commands."""

from __future__ import annotations

import re
import shlex
from html.parser import HTMLParser
from pathlib import Path

import pytest
import typer.main

from bunri.pocket.cli import app
from checkout_only import skip_module_without

_REPO_ROOT = Path(__file__).resolve().parents[1]
_DOCS = _REPO_ROOT / "docs"
skip_module_without(_DOCS)
_MANUAL = _DOCS / "manual"
_COMMAND = "bunri pocket "
_REPOSITORY = "https://github.com/shimabox/Bunri/blob/main/"


class _Page(HTMLParser):
    """The parts of a page the tests look at."""

    def __init__(self, source: str) -> None:
        super().__init__()
        self.tags: list[tuple[str, dict[str, str]]] = []
        self.text = self.code = self.css = ""
        self._inside: list[str] = []
        self.feed(source)
        self.close()

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.tags.append((tag, {name: value or "" for name, value in attrs}))
        if tag in ("code", "style"):
            self._inside.append(tag)

    def handle_endtag(self, tag: str) -> None:
        if tag in ("code", "style"):
            self._inside.remove(tag)
            self.code += "\n"

    def handle_data(self, data: str) -> None:
        if "style" in self._inside:
            self.css += data
            return
        self.text += data
        if "code" in self._inside:
            self.code += data

    def values(self, tag: str, attribute: str) -> list[str]:
        return [attrs[attribute] for name, attrs in self.tags if name == tag and attribute in attrs]


@pytest.fixture(scope="module")
def page() -> _Page:
    return _Page((_MANUAL / "index.html").read_text(encoding="utf-8"))


def test_every_image_is_there_and_every_file_is_used(page: _Page) -> None:
    images = set(page.values("img", "src"))
    assert images
    # The files a srcset names would go unchecked, so none is used.
    assert [tag for tag, attrs in page.tags if "srcset" in attrs] == []
    # The Finder leaves a .DS_Store, which Git ignores.
    files = {path.relative_to(_MANUAL).as_posix() for path in _MANUAL.rglob("*") if path.name != ".DS_Store"}
    assert images | {"index.html"} == files


def test_links_within_the_page_lead_somewhere(page: _Page) -> None:
    ids = [attrs["id"] for _, attrs in page.tags if "id" in attrs]
    assert len(ids) == len(set(ids))
    links = page.values("a", "href")
    within = {link[1:] for link in links if link.startswith("#")}
    assert within and within - set(ids) == set()
    assert [link for link in links if not link.startswith(("#", "https://"))] == []


def test_links_into_the_repository_lead_somewhere(page: _Page) -> None:
    links = [link.removeprefix(_REPOSITORY) for link in page.values("a", "href") if link.startswith(_REPOSITORY)]
    assert links
    for link in links:
        path, _, name = link.partition("#")
        assert (_REPO_ROOT / path).is_file(), link
        assert not name or f'<a name="{name}"></a>' in (_REPO_ROOT / path).read_text(encoding="utf-8"), link


def test_nothing_is_loaded_from_another_site(page: _Page) -> None:
    # A link is followed only when clicked; every other address is loaded.
    assert {name for name, _ in page.tags} & {"script", "link", "iframe", "object", "embed", "base"} == set()
    loaded = [
        (tag, name, value)
        for tag, attrs in page.tags
        for name, value in attrs.items()
        if (tag, name) != ("a", "href") and ("//" in value or name == "style" or name.startswith("on"))
    ]
    assert loaded == []
    assert page.css and re.findall(r"//|url\(|@import|image-set\(", page.css) == []


def test_the_commands_are_ones_bunri_accepts(page: _Page) -> None:
    typed = [line.split(_COMMAND, 1)[1] for line in page.code.splitlines() if _COMMAND in line]
    # None is hidden in the running text, where it would go unchecked.
    assert typed and len(typed) == page.text.count(_COMMAND)
    commands = typer.main.get_command(app).commands
    for line in typed:
        name, *arguments = shlex.split(line)
        assert name in commands, line
        # Reads the arguments as the command itself would, without running
        # it; one it does not accept is raised as an error.
        commands[name].make_context(name, arguments)
