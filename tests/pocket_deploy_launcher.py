"""Run the real `bunri` command on a terminal, with its waits made short.

The tests start this file as a child process attached to a pseudo-terminal.
It makes that terminal the controlling one, so that hidden input and Ctrl+C
behave as they do for a user, and then enters `bunri` the way the installed
command does.
"""

from __future__ import annotations

import os
import signal
import sys
from pathlib import Path

if __name__ == "__main__":
    if os.isatty(0):
        os.login_tty(os.dup(0))

    from bunri.pocket.deploy import bundle, flow, setup_client, wrangler

    setup_client.STATUS_INTERVAL_SECONDS = 0.01
    setup_client.STALE_TOKEN_WAIT_SECONDS = 0.01
    setup_client.RETRY_AFTER_MARGIN_SECONDS = 0.0
    setup_client.VERSION_INTERVAL_SECONDS = 0.01
    flow.CONNECT_INTERVAL_SECONDS = 0.01
    wrangler.INTERRUPT_GRACE_SECONDS = float(os.environ.get("GRACE", "0.5"))

    if "SHIPPED_BUNDLE" in os.environ:
        # In place of whatever this checkout of Bunri ships.
        bundle.BUNDLE_DIR = Path(os.environ["SHIPPED_BUNDLE"])

    if "SIGNAL_AFTER_BUCKET" in os.environ:
        # Between the answer to `r2 bucket create` and recording it.
        create_bucket = wrangler.Wrangler.create_bucket

        def create_and_signal(self, bucket):
            created = create_bucket(self, bucket)
            os.kill(os.getpid(), int(os.environ["SIGNAL_AFTER_BUCKET"]))
            return created

        wrangler.Wrangler.create_bucket = create_and_signal

    if "DIE_WHILE_SAVING" in os.environ:
        # A forced kill between writing the connection and renaming it.
        replace = os.replace

        def die(source, destination):
            if os.path.basename(destination) == "config.json":
                os.kill(os.getpid(), signal.SIGKILL)
            replace(source, destination)

        os.replace = die

    from bunri.cli import dispatch

    sys.argv[0] = "bunri"
    dispatch()
