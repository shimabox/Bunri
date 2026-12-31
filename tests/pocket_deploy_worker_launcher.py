"""Run the process the web server installs with, with its waits made short.

`launcher` starts this file in place of `bunri.web.pocket_deploy_worker`. It
enters the same function, with the small bundle of the test instead of the one
Bunri ships. `ScriptedLauncher` starts no process at all.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import time
from pathlib import Path
from typing import Any, Callable


def launcher(world: Any, **options: Any) -> Callable[[list[str]], "subprocess.Popen[bytes]"]:
    """Starts processes in `world`; they are kept in `launcher.started`.

    `options` are `password_wait` and `key_wait`, in seconds, and `slow_start`:
    the installation begins only once the process was told to stop, and its
    first step then takes that many seconds.
    """
    environment = {
        **world.environment(), "BUNDLE": str(world.bundle), **{name.upper(): str(value) for name, value in options.items()}
    }

    def launch(arguments: list[str]) -> "subprocess.Popen[bytes]":
        process = subprocess.Popen(
            [sys.executable, __file__, *arguments],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            env=environment,
            start_new_session=True,
        )
        launch.started.append(process)
        return process

    launch.started = []
    return launch


class ScriptedWorker:
    """Stands in for the process where the test decides what it says."""

    def __init__(self, arguments: list[str], *, obedient: bool) -> None:
        self.arguments, self._obedient = arguments, obedient
        self.told: list[dict[str, Any]] = []
        self._ended = threading.Event()
        self._once = threading.Lock()
        (outgoing, says), (hears, incoming) = os.pipe(), os.pipe()
        self.stdout, self._says = open(outgoing, "rb"), open(says, "wb")
        self._hears, self.stdin = open(hears, "rb"), open(incoming, "wb")
        threading.Thread(target=self._listen, daemon=True).start()

    def _listen(self) -> None:
        with self._hears:
            for line in self._hears:
                self.told.append(json.loads(line))
                if self.told[-1]["type"] == "cancel" and self._obedient:
                    self.finish("cancelled")
        self.finish("cancelled")

    def say(self, kind: str, /, **fields: Any) -> None:
        self._says.write(json.dumps({"type": kind, **fields}).encode() + b"\n")
        self._says.flush()

    def finish(self, outcome: str, **fields: Any) -> None:
        with self._once:
            if not self._ended.is_set():
                self.say("result", outcome=outcome, **fields)
                self.die()

    def die(self) -> None:
        """End without a result, like a process that was killed."""
        self._says.close()
        self._ended.set()

    def wait(self, timeout: float | None = None) -> int:
        self._ended.wait(timeout)
        return 0


class ScriptedLauncher:
    """Starts `ScriptedWorker`s; with `obedient`, they end when told to stop."""

    def __init__(self, *, obedient: bool = True) -> None:
        self.obedient = obedient
        self.started: list[ScriptedWorker] = []

    def __call__(self, arguments: list[str]) -> ScriptedWorker:
        self.started.append(ScriptedWorker(arguments, obedient=self.obedient))
        return self.started[-1]


if __name__ == "__main__":
    from bunri.pocket.deploy import flow, setup_client, wrangler
    from bunri.web import pocket_deploy_worker

    setup_client.STATUS_INTERVAL_SECONDS = 0.01
    setup_client.STALE_TOKEN_WAIT_SECONDS = 0.01
    setup_client.RETRY_AFTER_MARGIN_SECONDS = 0.0
    flow.CONNECT_INTERVAL_SECONDS = 0.01
    wrangler.INTERRUPT_GRACE_SECONDS = 0.5
    pocket_deploy_worker.PASSWORD_WAIT_SECONDS = float(os.environ.get("PASSWORD_WAIT", "120"))
    pocket_deploy_worker.KEY_WAIT_SECONDS = float(os.environ.get("KEY_WAIT", "90"))

    if "SLOW_START" in os.environ:
        remembered: list[int] = []
        remember, install = pocket_deploy_worker._Server._remember, flow.install

        def noted(server: Any, signum: int, frame: object) -> None:
            remember(server, signum, frame)
            remembered.append(signum)

        def install_late(*arguments: Any, **options: Any) -> Any:
            while not remembered:
                time.sleep(0.01)
            return install(*arguments, **options)

        pocket_deploy_worker._Server._remember = noted
        flow.install = install_late
        flow.clean_leftover = lambda *_arguments: time.sleep(float(os.environ["SLOW_START"]))

    pocket_deploy_worker.main(sys.argv[1:],bundle_dir=Path(os.environ["BUNDLE"]))
