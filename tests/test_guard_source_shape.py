"""The Python sources and templates of Bunri keep their guards.

Only what is written out in a call, an import or a template is looked at. What
a variable holds is not followed, and neither is a function under another name.
"""

from __future__ import annotations

import ast
import re
from collections import Counter
from collections.abc import Iterator
from pathlib import Path

import pytest

_SOURCE = Path(__file__).resolve().parents[1] / "src" / "bunri"


def _read(pattern: str) -> dict[str, str]:
    return {path.relative_to(_SOURCE).as_posix(): path.read_text(encoding="utf-8") for path in sorted(_SOURCE.rglob(pattern))}


@pytest.fixture(scope="module")
def sources() -> dict[str, str]:
    found = _read("*.py")
    assert len(found) >= 30
    return found


def _calls(source: str) -> Iterator[tuple[ast.Call, str]]:
    """Every call with the name of its function as it is written."""
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Call):
            yield node, ast.unparse(node.func)


def _names(source: str) -> Iterator[tuple[int, str]]:
    """Everything imported (`from a import b` as "a.b") or used with a dot, by its line."""
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Import):
            yield from ((node.lineno, alias.name) for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and not node.level:
            yield from ((node.lineno, f"{node.module}.{alias.name}") for alias in node.names)
        elif isinstance(node, ast.Attribute):
            yield node.lineno, ast.unparse(node)


def _keyword(call: ast.Call, name: str) -> str | None:
    """The value given for `name`, as it is written."""
    return next((ast.unparse(keyword.value) for keyword in call.keywords if keyword.arg == name), None)


# --- Child processes -------------------------------------------------------------

_PROCESS_CALL = re.compile(r"(subprocess\.)?(run|Popen|call|check_call|check_output|getoutput|getstatusoutput)")
_OTHER_PROCESS_CALL = re.compile(r"os\.(system|popen|exec\w+|spawn\w+)")


def _is_text(node: ast.expr) -> bool:
    if isinstance(node, ast.BinOp):
        return _is_text(node.left) or _is_text(node.right)
    return isinstance(node, ast.JoinedStr) or (isinstance(node, ast.Constant) and isinstance(node.value, str))


def shell_problems(name: str, source: str) -> list[str]:
    """Programs are started with a list of arguments and without a shell."""
    problems = [f"{name}:{line}: uses {used}" for line, used in _names(source) if _OTHER_PROCESS_CALL.fullmatch(used)]
    for call, function in _calls(source):
        if _keyword(call, "shell") not in (None, "False"):
            problems.append(f"{name}:{call.lineno}: {function} is given shell=")
        if _PROCESS_CALL.fullmatch(function) and call.args and _is_text(call.args[0]):
            problems.append(f"{name}:{call.lineno}: the command of {function} is a string, not a list")
    return problems


def test_programs_are_started_without_a_shell(sources):
    assert sum(function in ("subprocess.run", "subprocess.Popen") for source in sources.values() for _, function in _calls(source)) >= 7
    assert [problem for name, source in sources.items() for problem in shell_problems(name, source)] == []


@pytest.mark.parametrize(
    ("source", "reason"),
    [
        ("subprocess.run(cmd, shell=True)", "subprocess.run is given shell="),
        ("subprocess.run('ls ' + f'{x}')", "the command of subprocess.run is a string, not a list"),
        ("os.system(cmd)", "uses os.system"),
    ],
)
def test_a_program_started_with_a_shell_is_found(source, reason):
    assert shell_problems("example.py", source) == [f"example.py:1: {reason}"]


def test_a_program_started_with_a_list_is_passed():
    assert shell_problems("example.py", "subprocess.run(['ls'] + more, shell=False)\nsubprocess.Popen(cmd)") == []


# --- Connections -----------------------------------------------------------------


def certificate_problems(name: str, source: str) -> list[str]:
    """Certificates are checked the way Python does by default."""
    problems = [f"{name}:{line}: uses {used}" for line, used in _names(source) if used.split(".")[0] == "ssl"]
    return problems + [f"{name}:{call.lineno}: verify=False" for call, _ in _calls(source) if _keyword(call, "verify") == "False"]


def test_certificates_are_checked(sources):
    assert [problem for name, source in sources.items() for problem in certificate_problems(name, source)] == []


@pytest.mark.parametrize(("source", "reason"), [("import ssl", "uses ssl"), ("client.get(url, verify=False)", "verify=False")])
def test_changed_certificate_checks_are_found(source, reason):
    assert certificate_problems("example.py", source) == [f"example.py:1: {reason}"]


# Every place that opens connections, and what becomes of a redirect there.
_CONNECTIONS = {
    ("pocket/http.py", "build_opener"): "carries the upload token, so it follows no redirect",
    ("pocket/deploy/setup_client.py", "build_opener"): "carries the setup token, so it follows no redirect",
    ("separate.py", "urlretrieve"): "sends nothing secret, and checks the SHA-256 of what arrives",
}


def connections(sources: dict[str, str]) -> Counter[tuple[str, str]]:
    """How often each file uses or imports what opens connections."""
    found = Counter()
    for name, source in sources.items():
        for _, used in _names(source):
            first, last = used.split(".")[0], used.split(".")[-1]
            if first in ("requests", "httpx") or last in ("build_opener", "urlopen", "urlretrieve"):
                found[name, last] += 1
    return found


def openers_with_redirects(sources: dict[str, str]) -> list[str]:
    """The openers whose first handler is not the one that refuses redirects."""
    return [
        f"{name}:{call.lineno}"
        for name, source in sources.items()
        for call, function in _calls(source)
        if function.endswith("build_opener") and [ast.unparse(handler) for handler in call.args[:1]] != ["_NoRedirect()"]
    ]


def test_connections_are_opened_at_the_known_places_only(sources):
    assert connections(sources) == dict.fromkeys(_CONNECTIONS, 1)
    assert openers_with_redirects(sources) == []


def test_another_way_to_connect_is_found():
    example = {"a.py": "from urllib.request import urlopen", "b.py": "import httpx", "c.py": "urllib.request.build_opener(Other())"}
    assert connections(example) == {("a.py", "urlopen"): 1, ("b.py", "httpx"): 1, ("c.py", "build_opener"): 1}
    assert openers_with_redirects(example) == ["c.py:1"]


def server_hosts(sources: dict[str, str]) -> list[str | None]:
    return [
        _keyword(call, "host")
        for source in sources.values()
        for call, function in _calls(source)
        if function in ("uvicorn.run", "uvicorn.Config")
    ]


def test_the_web_server_listens_on_this_machine_only(sources):
    assert server_hosts(sources) == ["'127.0.0.1'"]


@pytest.mark.parametrize(("host", "found"), [("'0.0.0.0'", "'0.0.0.0'"), ("host", "host")])
def test_a_server_for_other_machines_is_found(host, found):
    assert server_hosts({"example.py": f"uvicorn.run(app, host={host})"}) == [found]


def url_path_uses(name: str, source: str) -> list[str]:
    return [f"{name}:{line}" for line, used in _names(source) if used.endswith(".url.path")]


def test_the_web_app_never_decides_on_the_path_of_the_url(sources):
    # It can differ from the path that the router and the file lookup use.
    web = {name: source for name, source in sources.items() if name.startswith("web/")}
    assert "web/app.py" in web
    assert [use for name, source in web.items() for use in url_path_uses(name, source)] == []


def test_a_decision_on_the_path_of_the_url_is_found():
    assert url_path_uses("example.py", "request.url.scheme\nrequest.url.path.startswith('/api/')") == ["example.py:2"]


# --- Output ------------------------------------------------------------------------


def commands_showing_locals(name: str, source: str) -> list[str]:
    return [
        f"{name}:{call.lineno}"
        for call, function in _calls(source)
        if function in ("typer.Typer", "Typer") and _keyword(call, "pretty_exceptions_show_locals") != "False"
    ]


def test_no_command_shows_local_variables_when_it_crashes(sources):
    assert sum(function == "typer.Typer" for source in sources.values() for _, function in _calls(source)) >= 5
    assert [place for name, source in sources.items() for place in commands_showing_locals(name, source)] == []


@pytest.mark.parametrize("arguments", ["", "pretty_exceptions_show_locals=True"])
def test_a_command_that_would_show_local_variables_is_found(arguments):
    assert commands_showing_locals("example.py", f"app = typer.Typer({arguments})") == ["example.py:1"]


def environments(source: str) -> list[str | None]:
    """What each Jinja environment is told about escaping."""
    return [_keyword(call, "autoescape") for call, function in _calls(source) if re.fullmatch(r"(jinja2\.)?(\w*Environment|Template)", function)]


_FORBIDDEN_IN_TEMPLATES = {
    "the safe filter": r"\|\s*safe\b",
    "autoescape": r"\{%[-+]?\s*autoescape\b",
    "outerHTML": r"outerHTML",
    "insertAdjacentHTML": r"insertAdjacentHTML",
    "document.write": r"document\s*\.\s*write",
    "eval": r"\beval\s*\(",
    "new Function": r"new\s+Function\b",
    # Emptying an element is the one use that puts no markup in.
    "innerHTML": r"""innerHTML(?! = "";)""",
}


def template_problems(name: str, text: str) -> list[str]:
    """Templates put no value into the page as markup or as code."""
    return [f"{name}: {what}" for what, pattern in _FORBIDDEN_IN_TEMPLATES.items() if re.search(pattern, text)]


def test_templates_are_rendered_with_escaping(sources):
    escaping = [value for source in sources.values() for value in environments(source)]
    assert escaping and not {None, "False"} & set(escaping)
    templates = _read("*.j2")
    assert {"templates/player.html.j2", "web/templates/index.html.j2"} <= set(templates)
    assert [problem for name, text in templates.items() for problem in template_problems(name, text)] == []


def test_an_environment_without_escaping_is_found():
    assert environments("Environment(loader=loader)\njinja2.Environment(autoescape=False)") == [None, "False"]


@pytest.mark.parametrize(
    ("text", "reason"),
    [("{{ title | safe }}", "the safe filter"), ('a.innerHTML = "" + title;', "innerHTML"), ("eval(title);", "eval")],
)
def test_markup_or_code_put_together_in_a_template_is_found(text, reason):
    assert template_problems("example.j2", f'a.innerHTML = "";\n{text}') == [f"example.j2: {reason}"]
