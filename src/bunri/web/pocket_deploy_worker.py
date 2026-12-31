"""Installs a Bunri Pocket in a process of its own, for the web page.

`flow.install` can only be interrupted, and clean up after itself, on the main
thread of a process, so the server starts this module as a child instead of
calling it. The two talk in lines of JSON: what the page has to show goes out
on standard output, and what the page answers comes in on standard input.

The server never kills this process. To stop it, it says so or just goes away;
either way this process sends itself the signal a terminal would, and ends the
way `bunri pocket deploy` does, with the login removed.

The viewing password never gets here. The page derives the key, and only says
that it holds the password.
"""

from __future__ import annotations

import contextlib
import json
import queue
import signal
import sys
import threading
import time
from pathlib import Path
from typing import IO, Any, Callable, Iterable, Literal

from bunri.pocket.deploy import flow
from bunri.pocket.deploy.messages import RETRY, DeployError
from bunri.pocket.deploy.setup_client import KdfParameters
from bunri.pocket.deploy.wrangler import LoginGuidance
from bunri.pocket.password import DK_LEN, b64url, decode_b64url

# How long the page may take. Read at call time. The key has to arrive well
# within the limit for signing in (`setup_client.AUTHORIZE_LIMIT_SECONDS`).
PASSWORD_WAIT_SECONDS = 600.0
KEY_WAIT_SECONDS = 90.0
INTERRUPT_INTERVAL_SECONDS = 0.05


class _Server:
    """The other end: the web server, and through it the page."""

    def __init__(self, incoming: IO[bytes], outgoing: IO[bytes]) -> None:
        self._incoming, self._outgoing = incoming, outgoing
        self._answers: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self._requests = 0
        self._stopped = False

    def listen(self) -> None:
        # Outside the flow's own handlers a signal is only remembered: raising
        # there could lose the result, or skip the cleaning.
        for signum in flow.SignalGuard.SIGNALS:
            signal.signal(signum, self._remember)
        threading.Thread(target=self._read, daemon=True).start()

    def _remember(self, _signum: int, _frame: object) -> None:
        self._stopped = True

    def _read(self) -> None:
        with contextlib.suppress(Exception):
            for line in self._incoming:
                message = json.loads(line)
                if message["type"] == "cancel":
                    break
                self._answers.put(message)
        # Told to stop, or the server is gone. The signal goes to the main
        # thread itself, so that it interrupts whatever that is waiting for.
        self._stopped = True
        self._interrupt()
        self._answers.put(None)

    def _interrupt(self) -> None:
        """Repeat the signal until a handler of the flow itself has had it.

        Before the flow installs one, and between two of them, it would only
        be remembered, and the flow would go on until it asks for something.
        """
        while True:
            handler = signal.getsignal(signal.SIGTERM)
            signal.pthread_kill(threading.main_thread().ident, signal.SIGTERM)
            if handler != self._remember and signal.getsignal(signal.SIGTERM) == handler:
                return
            time.sleep(INTERRUPT_INTERVAL_SECONDS)

    def send(self, kind: str, /, **fields: object) -> None:
        """Tell the server; nobody listening is no reason to stop the work."""
        with contextlib.suppress(OSError, ValueError):
            self._outgoing.write(json.dumps({"type": kind, **fields}).encode("ascii") + b"\n")
            self._outgoing.flush()

    def ask(self, kind: str, timeout: float, late: str, **fields: object) -> dict[str, Any]:
        """Send a request and wait for the answer that carries its number."""
        if self._stopped:
            raise flow.Interrupted(signal.SIGTERM)
        self._requests += 1
        number = self._requests
        self.send(kind, id=number, **fields)
        deadline = time.monotonic() + timeout
        while True:
            try:
                answer = self._answers.get(timeout=max(0.0, deadline - time.monotonic()))
            except queue.Empty:
                raise DeployError("timeout", late) from None
            if answer is None:
                raise flow.Interrupted(signal.SIGTERM)
            if answer["type"] == kind and answer["id"] == number:
                return answer

    def forget_answers(self) -> None:
        with contextlib.suppress(queue.Empty):
            while True:
                self._answers.get_nowait()


class _PageUI:
    """Shows an installation on the page, which answers no question."""

    interactive = False

    def __init__(self, server: _Server) -> None:
        self._server = server

    def say(self, message: str) -> None:
        self._server.send("say", text=message)

    def show_login(self, guidance: LoginGuidance) -> None:
        self._server.send("login", url=guidance.url, code=guidance.code, lines=list(guidance.lines))

    def confirm(self, _question: str) -> bool:
        return False


class _PageCredential:
    """A viewing password that stays in the page; only keys come from there."""

    def __init__(self, server: _Server) -> None:
        self._server = server

    def prepare(self, purpose: Literal["new", "current"]) -> None:
        late = "閲覧パスワードが時間内に入力されなかったため、止めました。" + RETRY
        self._server.ask("password", PASSWORD_WAIT_SECONDS, late, purpose=purpose)

    def derive(self, parameters: KdfParameters) -> bytes:
        late = "閲覧パスワードから作った鍵が、時間内に画面から届かなかったため、止めました。" + RETRY
        answer = self._server.ask("key", KEY_WAIT_SECONDS, late, salt=b64url(parameters.salt))
        return decode_b64url(answer["key"], DK_LEN)

    def secrets(self) -> Iterable[str]:
        # The flow itself remembers every key it is given.
        return ()

    def discard(self) -> None:
        self._server.forget_answers()


def _finish(work: Callable[[], dict[str, object]]) -> dict[str, object]:
    """What became of `work`, as the last message to the server."""
    try:
        return work()
    except flow.Interrupted:
        return {"outcome": "cancelled"}
    except DeployError as exc:
        return {"outcome": "stopped", "kind": exc.kind, "message": str(exc)}
    except Exception as exc:
        # Unforeseen: the exception's own text could name a host or a path.
        return {
            "outcome": "stopped",
            "kind": "unexpected",
            "message": f"予期しない理由で止まりました({type(exc).__name__})。{RETRY}",
        }


def main(
    arguments: list[str], *, bundle_dir: Path | None = None, sleep: Callable[[float], None] = time.sleep
) -> None:
    """`install OUT [NAME]`, or `clean OUT` to remove what a killed run left."""
    action, out, *name = arguments
    # Unbuffered input: the thread still reading it when this process ends would
    # otherwise hold a lock that Python needs to exit.
    server = _Server(sys.stdin.buffer.raw, sys.stdout.buffer)
    server.listen()
    ui = _PageUI(server)

    def install() -> dict[str, object]:
        result = flow.install(
            Path(out),
            ui,
            _PageCredential(server),
            name=name[0] if name else None,
            assume_yes=True,
            bundle_dir=bundle_dir,
            sleep=sleep,
        )
        return {"outcome": "done", "url": result.url}

    def clean() -> dict[str, object]:
        flow.clean_up_first(Path(out), ui)
        return {"outcome": "done"}

    server.send("result", **_finish({"install": install, "clean": clean}[action]))


if __name__ == "__main__":
    main(sys.argv[1:])
