"""Job store + worker for the Bunri web UI.

Design (see .claude/plans/stemlab-web-plan.md):

* Jobs are persisted as one JSON file per job under ``<out>/web/jobs/`` so
  they survive server restarts and browser closes/reopens. Writes go to a
  temp file in the same directory followed by ``os.replace`` for atomicity.
* A single daemon worker thread drains a queue and runs jobs strictly
  sequentially (MPS has nothing to gain from parallel separations, per the
  plan). The actual separation happens in a subprocess running the existing,
  already-tested `bunri` CLI (`python -m bunri.cli ...`) -- never
  in-process -- so this module never needs to import torch / audio_separator
  and a crash in the separator can't take the web server down with it.
* The subprocess launcher (``runner``) is constructor-injectable, mirroring
  this repo's FakeSeparator pattern (see tests/test_separate.py): tests swap
  in a fake that fabricates a player.html (or an error) instantly instead of
  actually running the CLI.
* On startup, any job left ``running`` (server crashed mid-job) or ``queued``
  (server stopped before the worker got to it) is re-queued -- the
  separation cache under out/.cache makes a re-run cheap.

This module deliberately duplicates package.py's ``_safe_filename`` regex
rather than importing it: package.py transitively pulls in separate.py,
audio.py etc., and while none of *those* import torch at module scope
either, keeping the web layer's import graph fully disjoint from the
separation stack is the simplest way to guarantee `import bunri.web.app`
never accidentally grows slow or heavy as those modules evolve.
"""

from __future__ import annotations

import hashlib
import json
import os
import queue
import re
import secrets
import subprocess
import sys
import threading
import time
from dataclasses import asdict, dataclass, field, replace
from datetime import datetime, timezone
from enum import Enum
from pathlib import Path
from typing import Any, Callable, Iterable, Optional

from bunri.local_package import (
    PackageArtifactInspection,
    PackageIdentityInspection,
    TargetArtifactInspection,
    inspect_package_artifacts,
    inspect_package_identity,
    package_name_key,
    package_names_equal,
    package_entry_names,
    read_package_metadata_for_directory,
    safe_package_name_issue,
)
from bunri.registry import REGISTRY
from bunri.pocket.http import PocketHTTPError
from bunri.pocket.lock import SyncLock, SyncLockBusy
from bunri.pocket.service import (
    BatchResult,
    DeleteTargetIdentity,
    PocketServiceError,
    delete_track,
    safe_delete_error,
    safe_error,
    sync_all,
    sync_one,
)

from bunri.safepath import (
    DeleteTarget,
    UnsafeOutputPath,
    delete_output_targets,
    is_really as _is_really,
    real_subdir as _real_subdir,
    replace_into as _replace_into,
    validate_output_targets,
    verified_mkdir as _verified_mkdir,
)

# 2 hours: generous upper bound for a single separation + export on CPU.
DEFAULT_TIMEOUT_SECONDS = 2 * 60 * 60

# Job records we write are a few hundred bytes (see Job's fields -- ids,
# statuses, a couple of paths); 1 MiB leaves four orders of magnitude of
# headroom for a title full of multi-byte characters and a long error tail,
# while still capping what a hand-placed or corrupted file can make startup
# read and parse. Anything past it is not a job record.
MAX_JOB_FILE_BYTES = 1024 * 1024

# The read limit above is only half the story: this app also *writes* job
# records, and until these three caps existed it could write one it would
# then refuse to read back. A runner that emits a single multi-megabyte log
# line (a progress bar with no newlines, a dumped payload) made `_tail` hand
# that whole line to `job.error`, which `_write_job` duly serialized past
# MAX_JOB_FILE_BYTES -- so an ordinary failed job produced a record that the
# next startup quarantined, and the job silently vanished.

# How much of a log's tail `_tail` will read at all. 64 KiB holds the last
# handful of lines of any sane log many times over, and bounds the read even
# when the file has no line breaks to work with.
LOG_TAIL_READ_BYTES = 64 * 1024

# Ceiling on the string `_tail` returns, i.e. on what lands in `job.error`
# and therefore in the record on disk. 8 lines of context is what this is
# for; 10k characters is generous for that and still two orders of magnitude
# below the record limit.
MAX_ERROR_CHARS = 10_000

# Prefixed to a value whose beginning was cut away, so the truncation is
# visible in the UI rather than looking like a log that simply starts
# mid-sentence.
_TRUNCATION_NOTE = "... (truncated)\n"

# Longest requested title kept. A song title is realistically well under 100
# characters; 200 leaves room for "Artist - Title (Live at Somewhere, 1994)"
# while keeping the record's one user-supplied free-text field bounded.
# (This is about record size only -- how long a *folder* name may be remains
# the filesystem's business, unchanged by this cap.)
MAX_TITLE_CHARS = 200

# A batch can contain an arbitrary number of packages, but its durable job
# record cannot. Counts remain exact; these caps apply only to the sample of
# names retained for per-song status and diagnostics in the Web UI.
MAX_POCKET_JOB_NAMES_PER_STATE = 100
MAX_POCKET_JOB_NAME_CHARS = 255

# Same rule as bunri.package._safe_filename -- see module docstring for why
# this is duplicated rather than imported.
_UNSAFE_CHARS = re.compile(r'[/\\:*?"<>|#%]')
_SHA1_DIGEST = re.compile(r"[0-9a-f]{40}")


def _limited_pocket_names(names: Iterable[str]) -> list[str]:
    limited: list[str] = []
    for name in names:
        if len(limited) >= MAX_POCKET_JOB_NAMES_PER_STATE:
            break
        limited.append(_storable(name)[:MAX_POCKET_JOB_NAME_CHARS])
    return limited


def _pocket_batch_progress(batch: BatchResult, current: str | None) -> dict[str, Any]:
    return {
        "total": batch.total,
        "completed": batch.completed,
        "failed_count": batch.failed,
        "pending_count": batch.pending,
        "legacy_count": len(batch.legacy),
        "current": (
            _storable(current)[:MAX_POCKET_JOB_NAME_CHARS]
            if current is not None
            else None
        ),
        "legacy": _limited_pocket_names(batch.legacy),
        "done": _limited_pocket_names(
            item.safe_name for item in batch.items if item.status == "done"
        ),
        "failed": _limited_pocket_names(
            item.safe_name for item in batch.items if item.status == "error"
        ),
        "pending": _limited_pocket_names(
            item.safe_name for item in batch.items if item.status == "pending"
        ),
    }


def _pocket_batch_result(batch: BatchResult) -> dict[str, Any]:
    return {
        "total": batch.total,
        "completed": batch.completed,
        "failed": batch.failed,
        "pending": batch.pending,
        "legacy_count": len(batch.legacy),
        "legacy": _limited_pocket_names(batch.legacy),
        "pan_split_supported": batch.pan_split_supported,
    }


class SongNotFoundError(LookupError):
    """No loaded job belongs to the requested song."""


class SongDeleteConflict(RuntimeError):
    """Deleting a song would affect active or shared data."""


def safe_filename(title: str) -> str:
    # See bunri.package._safe_filename's comments for why leading dots are
    # stripped after substitution and why a "web" result is renamed --
    # identical rule, duplicated here on purpose.
    slug = _UNSAFE_CHARS.sub("_", title).strip().lstrip(".")
    if not slug:
        return "untitled"
    if slug.casefold() == "web":
        return "web-package"
    return slug


def _now_iso() -> str:
    # Microsecond precision (not just seconds) so two jobs created in quick
    # succession still sort correctly by created_at ("新しい順" in the job
    # list) instead of tying.
    return datetime.now(timezone.utc).isoformat()


def new_job_id() -> str:
    # Sortable-ish (timestamp prefix) + random suffix to avoid collisions
    # from two uploads landing in the same second ("ulid風" per the plan,
    # without pulling in a ulid dependency for one id format).
    return f"j-{time.strftime('%Y%m%dT%H%M%S', time.gmtime())}-{secrets.token_hex(4)}"


# A runner takes (upload_path, out_dir, title, target, log_path) and returns
# the process's exit code (0 == success). Real jobs use `default_runner`;
# tests inject fakes (see tests/test_web_jobs.py).
Runner = Callable[[Path, Path, str, str, Path], int]


def _open_in_logs_dir(path: Path, *, expected_logs_dir: Path, mode: str):
    """The only way anything in this module opens a file under web/logs.

    Two checks, because each catches what the other cannot:

    * `path.parent` must resolve to `expected_logs_dir` -- a value from
      `_real_subdir`, so this catches `web` or `logs` having been replaced
      by a symlink to somewhere else entirely.
    * the final component is opened with ``O_NOFOLLOW``, so a symlink *at*
      the path is refused rather than followed. O_NOFOLLOW only ever guards
      the last component, which is why the directory check above is not
      redundant; and the directory check follows intermediate links, which
      is why O_NOFOLLOW is not redundant either. The names here are entirely
      predictable (``web/logs/<id>.log`` and its ``.pid``), so planting a
      symlink at one of them is the obvious move, and `default_runner` opens
      the log with O_TRUNC -- that is all it takes to destroy the target.

    Refusing rather than unlinking-and-replacing the symlink is deliberate:
    the whole point is to stop this server destroying things it was never
    asked to touch, and deleting the link would be one more of them.
    """
    if not _is_really(path.parent, expected_logs_dir):
        raise UnsafeOutputPath(f"{path} is not really inside {expected_logs_dir}")
    flags = {
        "rb": os.O_RDONLY,
        "wb": os.O_WRONLY | os.O_CREAT | os.O_TRUNC,
        "ab": os.O_WRONLY | os.O_CREAT | os.O_APPEND,
    }[mode] | os.O_NOFOLLOW
    try:
        fd = os.open(path, flags, 0o644)
    except FileNotFoundError:
        # "There is no such file" is an ordinary answer, not a refusal --
        # a job with no pid sidecar is the common, healthy case, and callers
        # distinguish it from "we could not find out". Let it through as-is.
        raise
    except OSError as exc:
        # ELOOP here means "it is a symlink", which is what this exists for;
        # anything else unexpected is reported the same way so callers keep
        # their single OSError path.
        raise UnsafeOutputPath(f"refusing to open {path}: {exc}") from exc
    return os.fdopen(fd, mode)


def _pid_sidecar(log_path: Path) -> Path:
    """Where the runner advertises its live child's pid. The recovery path
    (and the server's shutdown hook) use this to find and stop a separation
    subprocess that outlived -- or is about to outlive -- its parent server;
    without it, a server restart mid-job leaves an orphan running AND
    re-queues the same job, so two subprocesses end up writing the same
    cache/package files concurrently (observed in practice)."""
    return log_path.with_suffix(".pid")


_WARNED: set[str] = set()


def _warn(message: str) -> None:
    """stderr warning, emitted at most once per distinct message for the life
    of the process. The conditions these warn about (an unreadable sidecar, a
    process we may not signal) persist by design, and `JobStore.shutdown`
    calls the reaper in a tight retry loop -- without this, one stuck job
    would bury the shutdown output under dozens of identical lines."""
    if message in _WARNED:
        return
    _WARNED.add(message)
    print(message, file=sys.stderr)


def _process_command(pid: int) -> Optional[str]:
    """Command line of `pid`, or "" if `ps` ran fine and reported no such
    process. Returns **None when we could not find out at all**.

    That third case must not be flattened into "": "the process is gone" and
    "we have no idea whether the process is gone" lead to opposite decisions
    (drop the sidecar and re-run the job vs. hold the job back), and
    collapsing them is what let a job be re-queued while its previous run was
    demonstrably still alive. So the exit status is part of the verdict, not
    just whether the command produced output -- a `ps` that ran but failed
    prints nothing on stdout too, and reading that as "gone" is the same
    fail-open bug wearing a different hat.

    `ps` is fine here: this project only targets macOS and Linux, and the two
    agree on the statuses that matter (verified on both):

    * rc 0 -- found it; stdout is the command line.
    * rc 1 with empty stderr -- ran correctly, no process with that pid.
      This is the ordinary "already exited" answer.
    * rc 1 with something on stderr -- `ps` rejected the request rather than
      answering it (macOS says e.g. "ps: process id too large: 999999999"
      for an out-of-range pid). Nothing was learned about the process.
    * anything else (rc > 1, or any status we didn't anticipate) -- likewise
      no answer.

    The last two are None, which every caller turns into FAILED.
    """
    try:
        out = subprocess.run(
            ["ps", "-p", str(pid), "-o", "command="],
            capture_output=True, text=True, timeout=10,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None  # ps couldn't be launched, or never came back
    if out.returncode == 0:
        return out.stdout.strip()
    if out.returncode == 1 and not (out.stderr or "").strip():
        return ""  # ran fine, no such process
    return None  # ps complained, or exited in a way we can't interpret


def _process_liveness(pid: int, marker: str) -> Optional[bool]:
    """True if `pid` is still running *and* still looks like the process we
    signalled (marker still in its command line); False if it is confirmed
    gone -- once it exits, `ps` finds nothing for that pid (or the pid may
    already have been recycled by an unrelated process, which fails the
    marker check too). None means the check itself could not be performed;
    see `_process_command`."""
    command = _process_command(pid)
    if command is None:
        return None
    return marker in command


class TerminationOutcome(Enum):
    """What `terminate_pid_from_sidecar` actually managed to do. Callers must
    distinguish these three: "nothing was there" and "it's confirmed gone"
    both mean the job's old subprocess can no longer touch the cache/package
    files, but "we couldn't stop it" means it may still be running and
    writing them, so the job must NOT be re-run yet."""

    #: There is no sidecar, or it points at a process that `ps` confirms is
    #: already gone / whose pid was recycled to something unrelated. Nothing
    #: needed stopping; any stale sidecar has been cleaned up.
    NOTHING_TO_STOP = "nothing_to_stop"
    #: A live, marker-matching process was signalled and confirmed gone (its
    #: process group swept along with it). The sidecar has been removed.
    STOPPED = "stopped"
    #: We could not establish that the old process is gone -- the liveness
    #: check couldn't run, the sidecar couldn't be read or made sense of, the
    #: pid isn't one we may safely signal, the signal failed with something
    #: other than "already gone", or the process was still alive after
    #: SIGKILL. Everything uncertain lands here on purpose. The sidecar is
    #: deliberately kept so the next startup's recovery gets another chance.
    FAILED = "failed"


def _leads_own_process_group(pid: int) -> Optional[bool]:
    """True if `pid` is the leader of its own process group (pgid == pid),
    which is what `default_runner`'s ``start_new_session=True`` arranges.
    None if we couldn't find out (the lookup itself failed).

    This distinction is a safety gate, not a nicety: `os.killpg(pid, ...)`
    signals *the group whose id equals that number*. If the recorded pid is
    not a group leader, that number is some other group's -- quite possibly
    our own server's -- and killpg'ing it would take down the whole server,
    or nothing at all.
    """
    try:
        return os.getpgid(pid) == pid
    except OSError:
        return None


def terminate_pid_from_sidecar(
    log_path: Path,
    *,
    expected_logs_dir: Path,
    marker: str = "bunri.cli",
    grace_seconds: float = 5.0,
    poll_interval: float = 0.1,
) -> TerminationOutcome:
    """Stop the process a pid sidecar points at, but only if its command line
    still contains `marker` -- pids get recycled, and we must never kill an
    unrelated process that happens to have inherited the number.

    The whole *process group* is signalled, not just the recorded pid: the
    CLI shells out to ffmpeg (and audio_separator spawns its own helpers), so
    signalling only the pid we recorded leaves those grandchildren running --
    observed live, an ffmpeg outliving the CLI that was SIGTERM'd above it.
    `default_runner` starts the CLI with ``start_new_session=True`` precisely
    so its pid *is* its process group id and one killpg reaches the whole
    tree.

    A pid that does *not* lead its own process group -- a sidecar written by
    a server version predating that ``start_new_session=True`` -- is
    deliberately **not signalled at all**. There is no safe way to stop it:
    killpg would address our own server's group, and signalling the lone pid
    is exactly the bug above (its ffmpeg keeps running while we report
    success and the job gets re-queued into a file fight). Walking the
    process table for descendants would only re-introduce the pid-recycling
    hazard the marker check exists to avoid. So we return FAILED, keep the
    sidecar, and let the recovery path hold the job. This resolves itself
    without intervention: the old process eventually exits on its own, and
    the next startup's check then reports it gone (NOTHING_TO_STOP) and
    re-queues the job normally.

    SIGTERM first, then poll for up to `grace_seconds` for the leader to
    actually exit; if it's still alive after that, escalate to SIGKILL and
    poll again. Only a *confirmed* exit counts -- a liveness check that
    couldn't run is never read as "gone" (see `_process_command`), so an
    unusable `ps` ends in FAILED rather than in a false all-clear. Once the
    leader is confirmed gone, one final best-effort SIGKILL sweeps any group
    member that outlived it (an ffmpeg that ignored or was slow on SIGTERM);
    an empty group answers ProcessLookupError, which is the normal case and
    is ignored.

    The sidecar is only removed once the process is confirmed gone -- a job
    resuming that pid before it has actually died would race the exiting
    subprocess over the same cache/package files. If it *still* hasn't died
    even after SIGKILL (a stuck zombie/defunct, essentially never in
    practice), the sidecar is left in place and FAILED is returned so the
    next startup's recovery path gets another chance at it.

    A stale sidecar (process confirmed gone, or its pid recycled to an
    unrelated process) is removed immediately, same as before. Everything
    else uncertain -- an unreadable sidecar, garbage in it, a signal that
    failed with something other than "the process is already gone" (e.g.
    PermissionError) -- keeps the sidecar and answers FAILED, because the
    process's actual state is unknown and re-running the job is the one
    thing that must not happen while it might still be alive. See
    `TerminationOutcome` for what each return value obliges the caller to do.
    """
    sidecar = _pid_sidecar(log_path)
    try:
        with _open_in_logs_dir(sidecar, expected_logs_dir=expected_logs_dir, mode="rb") as f:
            raw = f.read().decode("utf-8", errors="replace")
    except FileNotFoundError:
        # No sidecar: the runner never got far enough to write one, or a
        # previous reap already consumed it. Nothing to stop.
        return TerminationOutcome.NOTHING_TO_STOP
    except (OSError, ValueError) as exc:
        # ValueError as well as OSError: `log_path` is built from a job
        # record, and a path the OS cannot even represent (an embedded NUL)
        # raises ValueError rather than OSError. Letting that escape aborts
        # startup, since the recovery path calls this for every running job.
        # Either way the answer is the same -- we learned nothing about the
        # old process, so the job is held.
        _warn(
            f"[bunri-web] cannot read pid sidecar {sidecar.name} ({exc}); "
            "assuming its process may still be running"
        )
        return TerminationOutcome.FAILED

    try:
        pid = int(raw.strip())
    except ValueError:
        pid = -1
    if pid <= 0:
        # Garbage in the sidecar: we can't tell which process (if any) this
        # job left behind. Unlike every other FAILED case this one will not
        # resolve itself on a later start -- the file will still be garbage
        # -- so say plainly that a human has to clear it.
        _warn(
            f"[bunri-web] pid sidecar {sidecar.name} does not contain a usable pid "
            f"({raw.strip()!r}); the job it belongs to will stay held. Check for a "
            f"leftover bunri process, then delete {sidecar} by hand to release it."
        )
        return TerminationOutcome.FAILED

    alive = _process_liveness(pid, marker)
    if alive is None:
        _warn(
            f"[bunri-web] could not check whether pid {pid} (from {sidecar.name}) "
            "is still running; assuming it is"
        )
        return TerminationOutcome.FAILED
    if not alive:
        sidecar.unlink(missing_ok=True)
        return TerminationOutcome.NOTHING_TO_STOP

    # Decided *before* any signal: once the leader dies its pgid can no
    # longer be looked up, and we still need to know whether the final sweep
    # below is allowed to address the group.
    leads_group = _leads_own_process_group(pid)
    if leads_group is not True:
        _warn(
            f"[bunri-web] pid {pid} (from {sidecar.name}) "
            + (
                "does not lead its own process group -- it predates this server's "
                "process-group handling, so stopping it would leave its own children "
                "(ffmpeg) running"
                if leads_group is False
                else "could not be checked for process-group leadership"
            )
            + ". Leaving it alone; its job stays held until the process exits by itself."
        )
        return TerminationOutcome.FAILED

    def _confirmed_gone() -> bool:
        # Strictly `is False`: an unknown liveness must never be mistaken for
        # a confirmed exit, or we'd drop the sidecar and re-run the job while
        # the old process is still writing the same files.
        return _process_liveness(pid, marker) is False

    def _wait_until_gone(deadline: float) -> bool:
        while time.monotonic() < deadline:
            if _confirmed_gone():
                return True
            time.sleep(poll_interval)
        return _confirmed_gone()

    def _sweep_group() -> None:
        """Best-effort SIGKILL of whatever is left in the group after its
        leader is gone. Only ever runs for a group we just verified was led
        by our marker-matching process, so it can't address a stranger's
        group -- barring the leader's pid being reaped and immediately
        recycled *as a new group leader* in the microseconds since the check
        above, which pids-are-handed-out-sequentially makes vanishingly
        unlikely and which no cheaper check can rule out."""
        try:
            os.killpg(pid, 9)  # SIGKILL
        except OSError:
            pass  # empty group (the normal case), or not ours to signal

    try:
        os.killpg(pid, 15)  # SIGTERM
    except ProcessLookupError:
        # The group emptied out between our liveness check above and this
        # signal -- genuinely gone, so the sidecar is stale now too.
        sidecar.unlink(missing_ok=True)
        return TerminationOutcome.NOTHING_TO_STOP
    except OSError as exc:
        # Some other failure (e.g. PermissionError -- we don't own the
        # process) means we don't actually know whether it's still alive.
        # Don't destroy the recovery information: leave the sidecar in
        # place so the next startup's recovery gets another chance at it,
        # same as the "still alive after SIGKILL" case below.
        _warn(f"[bunri-web] could not signal pid {pid} (from {sidecar.name}): {exc}")
        return TerminationOutcome.FAILED

    if not _wait_until_gone(time.monotonic() + grace_seconds):
        try:
            os.killpg(pid, 9)  # SIGKILL
        except OSError:
            pass  # already gone between our last check and here
        if not _wait_until_gone(time.monotonic() + grace_seconds):
            # Still alive, un-reapable, or simply unverifiable after SIGKILL
            # -- leave the sidecar for the next startup's recovery to retry,
            # and tell the caller this job's old process is not safely gone.
            _warn(
                f"[bunri-web] pid {pid} (from {sidecar.name}) is not confirmed gone "
                "after SIGKILL; its job stays held"
            )
            return TerminationOutcome.FAILED

    _sweep_group()
    sidecar.unlink(missing_ok=True)
    return TerminationOutcome.STOPPED


def _kill_process_group(proc: "subprocess.Popen") -> None:
    """Stop `proc` and everything it spawned, and wait for it to go.

    Group-wide, for the same reason every other stop path here is: killing
    only the CLI leaves its ffmpeg running. `start_new_session=True` at spawn
    is what makes the group ours to signal; the fallback covers the case
    where it somehow is not.
    """
    try:
        os.killpg(proc.pid, 9)  # SIGKILL
    except OSError:
        proc.kill()
    proc.wait()


def default_runner(
    upload_path: Path,
    out_dir: Path,
    title: str,
    target: str,
    log_path: Path,
    *,
    timeout: int = DEFAULT_TIMEOUT_SECONDS,
) -> int:
    """Run the existing `bunri` CLI as a subprocess (never in-process --
    see module docstring). PATH-independent: uses sys.executable -m rather
    than relying on a `bunri` script being on PATH.

    ``start_new_session=True`` puts the CLI in a brand-new session, so it
    leads its own process group and every descendant it spawns (ffmpeg,
    audio_separator's helpers) inherits that group id. Every stop path --
    `terminate_pid_from_sidecar` on shutdown/recovery, and the timeout
    escalation below -- then signals the group rather than the lone pid,
    which is what stops an ffmpeg from outliving the CLI above it and
    writing the cache concurrently with the job's later re-run."""
    cmd = [
        sys.executable,
        "-m",
        "bunri.cli",
        str(upload_path),
        "-o",
        str(out_dir),
        "--title",
        title,
        "--target",
        target,
    ]
    expected_logs_dir = _verified_mkdir(Path(out_dir), "web", "logs")
    sidecar = _pid_sidecar(log_path)
    with _open_in_logs_dir(log_path, expected_logs_dir=expected_logs_dir, mode="wb") as log_f:
        # The sidecar is opened *before* the process exists, and the spawn is
        # abandoned if that fails. A pid we cannot record is a subprocess
        # nothing can ever reap -- exactly the orphan the sidecar exists to
        # prevent -- so refusing to start is the safe direction, not a
        # best-effort write after the fact.
        with _open_in_logs_dir(sidecar, expected_logs_dir=expected_logs_dir, mode="wb") as pid_f:
            try:
                proc = subprocess.Popen(
                    cmd, stdout=log_f, stderr=subprocess.STDOUT, start_new_session=True
                )
            except Exception:
                sidecar.unlink(missing_ok=True)
                raise
            try:
                pid_f.write(str(proc.pid).encode())
                pid_f.flush()
            except Exception:
                # Opening the sidecar first means we can *usually* refuse to
                # spawn; if the write itself fails we are already past that,
                # holding a live subprocess whose pid is about to be lost.
                # Nothing would ever reap it -- not shutdown, not the next
                # startup's recovery, both of which find processes only
                # through this file -- and the job's re-run would then
                # separate the same song alongside it, into the same cache.
                # So stop it here, while we still know what it is. The job
                # fails, which is fine; an orphan is not.
                _kill_process_group(proc)
                sidecar.unlink(missing_ok=True)
                raise
        try:
            return proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            _kill_process_group(proc)
            log_f.write(
                f"\n[bunri-web] timed out after {timeout}s; process killed\n".encode()
            )
            return 124
        finally:
            sidecar.unlink(missing_ok=True)


@dataclass
class Job:
    id: str
    digest: str
    title: str
    target: str
    status: str  # queued | running | done | error
    created_at: str
    started_at: Optional[str] = None
    finished_at: Optional[str] = None
    error: Optional[str] = None
    package: Optional[str] = None  # "<safe>/<safe>.<target>.player.html", relative to out_dir
    log: Optional[str] = None  # "web/logs/<id>.log", relative to out_dir
    # Not part of the plan's illustrative schema, but needed by the worker to
    # find the file it must feed the subprocess; relative to out_dir like the
    # other paths above.
    upload: Optional[str] = None
    kind: str = "separate"  # separate | pocket_single | pocket_all | pocket_delete
    pocket_song_id: Optional[str] = None
    pocket_digest: Optional[str] = None
    pocket_safe_name: Optional[str] = None
    pocket_connection_fingerprint: Optional[str] = None
    progress: Optional[dict[str, Any]] = None
    result: Optional[dict[str, Any]] = None

    def to_dict(self) -> dict:
        data = asdict(self)
        if self.kind != "separate":
            for name in ("digest", "title", "target", "package", "log", "upload"):
                data.pop(name, None)
        return data

    @classmethod
    def from_dict(cls, data: dict) -> "Job":
        known = {f for f in cls.__dataclass_fields__}
        values = {k: v for k, v in data.items() if k in known}
        values.setdefault("kind", "separate")
        values.setdefault("digest", "")
        values.setdefault("title", "")
        values.setdefault("target", "")
        return cls(**values)


@dataclass(frozen=True)
class Song:
    """A response-time view of jobs and a validated package for one source."""

    id: str
    digest: str
    title: str
    created_at: str
    package_name: str | None
    targets: tuple["SongTarget", ...]
    conflicts: tuple[str, ...] = ()


@dataclass(frozen=True)
class SongTarget:
    target: str
    status: str
    job: Job | None = None
    artifacts: TargetArtifactInspection | None = None

    @property
    def id(self) -> str | None:
        return self.job.id if self.job is not None else None

    @property
    def digest(self) -> str:
        return self.job.digest if self.job is not None else ""

    @property
    def title(self) -> str:
        return self.job.title if self.job is not None else ""

    @property
    def created_at(self) -> str:
        return self.job.created_at if self.job is not None else ""


@dataclass(frozen=True)
class LocalPackageScan:
    entries: tuple[PackageIdentityInspection, ...]
    artifacts: dict[str, PackageArtifactInspection]
    conflicts: dict[str, tuple[str, ...]]
    legacy: tuple[str, ...]


def song_id(digest: str) -> str:
    return hashlib.sha256(digest.encode("utf-8")).hexdigest()


def scan_local_packages(
    out_dir: Path, *, inspect_artifacts: bool = True
) -> LocalPackageScan:
    """Inspect package identities and, when requested, their artifacts once."""
    entries = tuple(
        inspect_package_identity(out_dir, name) for name in package_entry_names(out_dir)
    )
    digest_groups: dict[str, list[PackageIdentityInspection]] = {}
    name_groups: dict[str, list[PackageIdentityInspection]] = {}
    for entry in entries:
        name_groups.setdefault(package_name_key(entry.name), []).append(entry)
        if entry.identity is not None:
            digest_groups.setdefault(entry.identity.digest, []).append(entry)

    conflict_names: dict[str, set[str]] = {}
    for group in (*digest_groups.values(), *name_groups.values()):
        if len(group) < 2:
            continue
        names = {entry.name for entry in group}
        for entry in group:
            if entry.identity is not None:
                conflict_names.setdefault(entry.identity.digest, set()).update(names)

    artifacts = (
        {
            entry.identity.digest: inspect_package_artifacts(entry)
            for entry in entries
            if entry.state == "ready" and entry.identity is not None
            and entry.identity.digest not in conflict_names
        }
        if inspect_artifacts
        else {}
    )
    legacy = tuple(
        entry.name for entry in entries if entry.state in ("legacy", "invalid")
    )
    return LocalPackageScan(
        entries,
        artifacts,
        {digest: tuple(sorted(names)) for digest, names in conflict_names.items()},
        legacy,
    )


def _ready_package_for_digest(
    scan: LocalPackageScan, digest: str
) -> PackageIdentityInspection | None:
    matches = [
        entry
        for entry in scan.entries
        if entry.state == "ready"
        and entry.identity is not None
        and entry.identity.digest == digest
    ]
    return matches[0] if len(matches) == 1 else None


_VALID_STATUSES = {"queued", "running", "done", "error"}
_VALID_KINDS = {"separate", "pocket_single", "pocket_all", "pocket_delete"}
# Must exist and be a string; every other field is Optional[str] (may be
# absent or None).
_REQUIRED_STR_FIELDS = ("id", "digest", "title", "target", "status", "created_at")
_OPTIONAL_DATETIME_FIELDS = ("started_at", "finished_at")
_OPTIONAL_STR_FIELDS = (
    "error", "package", "log", "upload", "kind", "pocket_song_id",
    "pocket_digest", "pocket_safe_name",
    "pocket_connection_fingerprint",
)
# Every field of Job that can hold text, for checks that apply to all of them.
_ALL_STR_FIELDS = _REQUIRED_STR_FIELDS + _OPTIONAL_DATETIME_FIELDS + _OPTIONAL_STR_FIELDS


def _datetime_problem(value: str, name: str) -> Optional[str]:
    """None if `value` is an ISO-8601 timestamp this app can actually do
    arithmetic with, else why it isn't.

    Timezone-awareness is a hard requirement, not a nicety: everything this
    app writes is UTC-aware (`_now_iso`), and web/app.py's `_elapsed_seconds`
    subtracts `started_at` from an aware "now" for a still-running job.
    Python refuses to subtract an aware datetime from a naive one, so a
    single hand-written naive timestamp in one job file used to raise
    TypeError and turn the *entire* GET /api/jobs listing into a 500. Reject
    it at load time (the file gets quarantined) so one bad record can't take
    the job list down with it.
    """
    try:
        parsed = datetime.fromisoformat(value)
    except ValueError:
        return f"unparseable ISO-8601 datetime in {name!r}: {value!r}"
    if parsed.utcoffset() is None:
        return f"timezone-naive datetime in {name!r} (a UTC offset is required): {value!r}"
    return None


def _log_relpath(job_id: str) -> str:
    """The one and only place a job's log may live, relative to out_dir.

    Derived from the id, never read back from the record. The stored `log`
    field is a *cache* of this value -- something for the API to hand out --
    and never an instruction about where to write. Treating it as one was an
    arbitrary-file-overwrite bug: `default_runner` opens the log with "wb",
    so a record saying `log: "Song/Song.original.mp3"` had the recovery path
    truncate the user's own audio, and a symlinked directory under web/logs
    reached files outside out_dir entirely. A job may write its own log and
    nothing else.
    """
    return str(Path("web") / "logs" / f"{job_id}.log")


def _derived_package(title: str, target: str) -> str:
    """Where a successful run puts its player, relative to out_dir. Like the
    log path, this is derived rather than trusted: `package` is served over
    HTTP, so a stored value is a claim about what to serve, and the only
    claim worth honouring is the one this function would have made."""
    safe = safe_filename(title)
    return f"{safe}/{safe}.{target}.player.html"


def _safe_package_segment(segment: str) -> Optional[str]:
    """None if `segment` is safe as the single directory component of a
    package path, else why it isn't.

    This is a check on *shape*, not on provenance -- deliberately, and the
    distinction cost a regression. Requiring the segment to equal what
    `safe_filename` produces today quarantines records written by released
    versions whose sanitizer left `#` and `%` alone, taking a user's finished
    packages with them. Those records are not dangerous, only old: what makes
    a package path dangerous is escaping its directory or colliding with the
    server's own, and that is what this rules out.
    """
    if not segment:
        return "it has an empty directory name"
    if "/" in segment or "\\" in segment:
        return f"its directory name spans path separators: {segment!r}"
    if "\x00" in segment:
        return f"its directory name contains a NUL byte: {segment!r}"
    if segment in (".", ".."):
        return f"its directory name is {segment!r}"
    if segment.startswith("."):
        # Same rule /packages applies to the file it is about to serve, kept
        # here so a record can't describe a package the server would then
        # refuse to serve (or, worse, one that names a private dotdir).
        return f"its directory name starts with a dot: {segment!r}"
    if segment.casefold() == "web":
        return "its directory name is the server's own 'web' directory"
    try:
        segment.encode("utf-8")
    except UnicodeEncodeError:
        return f"its directory name is not encodable as UTF-8: {segment!r}"
    return None


def _package_problem(value: str, target: str) -> Optional[str]:
    """None if `value` is a package path this server may store and serve.

    The shape is fixed -- ``<dir>/<dir>.<target>.player.html``, the same
    string in both halves -- so a record cannot point the player URL at some
    unrelated file, while an older record whose `<dir>` was slugged by an
    earlier sanitizer still loads. Containment against out_dir is not decided
    here: it is a *serving* question, settled on the resolved path by the
    static layer (web/app.py's _PackageFiles).
    """
    head, sep, tail = value.partition("/")
    if not sep:
        return f"it is not of the form <dir>/<dir>.<target>.player.html: {value!r}"
    problem = _safe_package_segment(head)
    if problem is not None:
        return problem
    if tail != f"{head}.{target}.player.html":
        return (
            f"its file name is {tail!r}, but a package for target {target!r} in "
            f"{head!r} is named {head}.{target}.player.html"
        )
    return None


def _upload_problem(value: str) -> Optional[str]:
    """None if `value` could name an upload, else why it couldn't.

    Shape only -- whether the file is really there, and really inside the
    uploads directory once symlinks are followed, is checked at the moment
    it is used (`JobStore._resolved_upload`). Existence deliberately is not
    checked here: a finished job whose upload has since been cleaned up is
    still a perfectly good record, and quarantining it would throw away the
    package link the user actually wants.
    """
    candidate = Path(value)
    if candidate.is_absolute():
        return f"field 'upload' is an absolute path: {value!r}"
    if ".." in candidate.parts:
        return f"field 'upload' climbs above the output directory: {value!r}"
    if not candidate.name:
        return f"field 'upload' names no file: {value!r}"
    if candidate.parts[:2] != ("web", "uploads"):
        return f"field 'upload' is not under web/uploads: {value!r}"
    return None


def _validate_job_record(data: Any, expected_id: str) -> Optional[str]:
    """Check a decoded job JSON payload against Job's schema before it's
    trusted enough to build a Job from and drive the worker with. Returns
    None if `data` is well-formed, else a short human-readable reason it
    isn't -- a hand-edited or truncated-write job file must never crash
    startup or silently corrupt the in-memory job table for every *other*
    job too.

    `expected_id` is the job id implied by the filename (`<id>.json`): a
    mismatch means the file was renamed/copied/hand-edited into
    inconsistency with its own name, which would otherwise let it silently
    shadow (or be shadowed by) a different job's record.
    """
    if not isinstance(data, dict):
        return "not a JSON object"
    kind = data.get("kind", "separate")
    if kind not in _VALID_KINDS:
        return f"unknown job kind: {kind!r}"
    if kind != "separate":
        for name in ("id", "status", "created_at"):
            if not isinstance(data.get(name), str):
                return f"missing or non-string required field: {name!r}"
        if data["id"] != expected_id:
            return f"id {data['id']!r} does not match filename (expected {expected_id!r})"
        if data["status"] not in _VALID_STATUSES:
            return f"unknown status: {data['status']!r}"
        if kind in ("pocket_single", "pocket_delete"):
            if not isinstance(data.get("pocket_song_id"), str) or not re.fullmatch(r"[0-9a-f]{12}", data["pocket_song_id"]):
                return f"{kind} has an invalid song id"
            if not isinstance(data.get("pocket_digest"), str) or _SHA1_DIGEST.fullmatch(data["pocket_digest"]) is None:
                return f"{kind} has an invalid source digest"
            if not isinstance(data.get("pocket_safe_name"), str) or not data["pocket_safe_name"]:
                return f"{kind} has an invalid package name"
            if _safe_package_segment(data["pocket_safe_name"]) is not None:
                return f"{kind} has an unsafe package name"
        if kind in ("pocket_single", "pocket_all", "pocket_delete"):
            if (
                not isinstance(data.get("pocket_connection_fingerprint"), str)
                or re.fullmatch(r"[0-9a-f]{64}", data["pocket_connection_fingerprint"]) is None
            ):
                return f"{kind} has an invalid connection fingerprint"
        if kind == "pocket_delete":
            result = data.get("result")
            if not isinstance(result, dict) or any(
                type(result.get(name)) is not bool
                for name in ("pocket_deleted", "local_deleted")
            ):
                return "pocket_delete has an invalid result"
        for name in _OPTIONAL_DATETIME_FIELDS:
            value = data.get(name)
            if value is not None and (not isinstance(value, str) or _datetime_problem(value, name) is not None):
                return f"invalid datetime field: {name!r}"
        if _datetime_problem(data["created_at"], "created_at") is not None:
            return "invalid created_at"
        if data.get("error") is not None and not isinstance(data["error"], str):
            return "non-string field: 'error'"
        if data.get("progress") is not None and not isinstance(data["progress"], dict):
            return "non-object field: 'progress'"
        if data.get("result") is not None and not isinstance(data["result"], dict):
            return "non-object field: 'result'"
        for name in ("id", "status", "created_at", "error", "pocket_song_id", "pocket_digest", "pocket_safe_name", "pocket_connection_fingerprint"):
            value = data.get(name)
            if isinstance(value, str):
                try:
                    value.encode("utf-8")
                except UnicodeEncodeError:
                    return f"field {name!r} is not valid UTF-8"
                if "\x00" in value:
                    return f"field {name!r} contains a NUL byte"
        return None
    for name in _REQUIRED_STR_FIELDS:
        if not isinstance(data.get(name), str):
            return f"missing or non-string required field: {name!r}"
    if data["status"] not in _VALID_STATUSES:
        return f"unknown status: {data['status']!r}"
    if data["id"] != expected_id:
        return f"id {data['id']!r} does not match filename (expected {expected_id!r})"
    if len(data["title"]) > MAX_TITLE_CHARS:
        # The same cap create_job applies, enforced on the way in too, and
        # for a subtler reason than symmetry: `package` is derived from the
        # title and is roughly twice its length, so an unbounded title makes
        # the record grow *after* it was admitted, when the job succeeds.
        # `error` is the only field the writer can trim, so a title-driven
        # overflow can't be recovered from -- it has to be refused here.
        # Nothing this app writes can trip this; such a record is hand-made.
        return (
            f"title is {len(data['title'])} characters, over the "
            f"{MAX_TITLE_CHARS}-character limit"
        )
    for name in _OPTIONAL_DATETIME_FIELDS:
        value = data.get(name)
        if value is None:
            continue
        if not isinstance(value, str):
            return f"non-string datetime field: {name!r}"
        problem = _datetime_problem(value, name)
        if problem is not None:
            return problem
    problem = _datetime_problem(data["created_at"], "created_at")
    if problem is not None:
        return problem
    for name in _OPTIONAL_STR_FIELDS:
        value = data.get(name)
        if value is not None and not isinstance(value, str):
            return f"non-string field: {name!r}"
    # Accepting a record obliges us to be able to write it back out again:
    # every job the recovery path touches gets re-saved, and a string that
    # can be *decoded* from JSON is not necessarily one Python can encode to
    # UTF-8 afterwards. A lone surrogate is the case that bites -- `"\ud800"`
    # parses happily and passes every check above, then raises
    # UnicodeEncodeError from _write_job and takes startup down with it,
    # having never been quarantined. Reject it here instead, where a bad
    # record costs nothing but its own file.
    for name in _ALL_STR_FIELDS:
        value = data.get(name)
        if not isinstance(value, str):
            continue
        try:
            value.encode("utf-8")
        except UnicodeEncodeError as exc:
            return f"field {name!r} holds text that cannot be encoded as UTF-8: {exc}"
        # A NUL is valid in a Python str and in JSON, and in nothing else
        # here: `log`, `upload` and `package` become filesystem paths, where
        # a NUL raises ValueError from every path operation, and `title`
        # becomes a folder name. A record carrying one is corrupt, and
        # admitting it strands the job -- the reaper can't read a sidecar at
        # a path that cannot exist, so a "running" one is held forever with
        # nothing able to clear it. Refuse it here, where it costs one file.
        if "\x00" in value:
            return f"field {name!r} contains a NUL byte"
    # The three path fields, each held to what the app itself would have
    # written there. `log` and `package` are fully derived, so anything other
    # than the derived value (or nothing at all) is a record making a claim
    # this server has no reason to honour -- and honouring `log` was an
    # arbitrary-file-overwrite bug, see `_log_relpath`. `upload` cannot be
    # derived, so it gets the strongest shape check available here and a
    # second, symlink-aware check at the moment it is used.
    log = data.get("log")
    if log is not None and log != _log_relpath(expected_id):
        return (
            f"field 'log' is {log!r}, but a job may only ever write its own log at "
            f"{_log_relpath(expected_id)!r}"
        )
    package = data.get("package")
    if package is not None:
        problem = _package_problem(package, data["target"])
        if problem is not None:
            return f"field 'package' is unusable: {problem}"
    upload = data.get("upload")
    if upload is not None:
        problem = _upload_problem(upload)
        if problem is not None:
            return problem
    return None


def _serialize_job_within_limit(job: Job) -> str:
    """`job` as the JSON that goes on disk.

    The contract has two halves, stated separately because only one of them
    holds unconditionally:

    * The result always encodes as UTF-8. Any field that wouldn't (a lone
      surrogate or a NUL, see `_storable`) is normalized here, so "what this returns
      can be written" needs no assumptions about the caller.
    * The result fits within MAX_JOB_FILE_BYTES *provided the fields other
      than `error` do*. `error` is the only field with real slack, so it is
      what gets cut -- halved repeatedly from the front, keeping the
      informative end, and finally dropped. A record whose title or paths
      alone exceed the limit cannot be saved by any amount of trimming, and
      is refused at load time (`_load_and_recover`) rather than accepted and
      then written back unsavably; jobs this app creates can't reach that
      state either, since `create_job` caps the title. That is the loop
      being closed: accept only what can be re-saved, and re-saving always
      succeeds.

    This is the last line of defence, not the first: `_tail`'s clamp and
    MAX_TITLE_CHARS keep both free-length fields far below the limit, so in
    normal operation the function just serializes and returns. It exists
    because writing a record the loader will refuse to read is a uniquely
    nasty failure -- the job doesn't error, it *disappears* on the next
    start -- and that must not be one upstream oversight away.

    `job` itself is left alone: the in-memory copy keeps the full text for
    the UI, and only the on-disk record is trimmed. Callers that need to
    know whether the result actually fits check the returned string; the
    function never raises.
    """
    data = job.to_dict()
    # First half of the contract above. `data` is a fresh dict, so this
    # normalizes only what goes to disk -- `job` keeps whatever it had.
    for key, value in data.items():
        if isinstance(value, str):
            data[key] = _storable(value)

    def encode(payload: dict) -> str:
        return json.dumps(payload, ensure_ascii=False, indent=2)

    def too_big(encoded: str) -> bool:
        return len(encoded.encode("utf-8")) > MAX_JOB_FILE_BYTES

    encoded = encode(data)
    if not too_big(encoded):
        return encoded

    error = data.get("error") or ""
    while error and too_big(encoded):
        # +1 so this strictly shrinks and always terminates, even at length 1.
        error = error[len(error) // 2 + 1:]
        data["error"] = _TRUNCATION_NOTE + error if error else None
        encoded = encode(data)

    if too_big(encoded):
        # Nothing left to give: something other than `error` is oversized.
        # Unreachable for an accepted record -- the loader rejects those --
        # and kept only as depth behind that guarantee. Reporting it is the
        # caller's job (see `_write_job`), since at load time "too big" is a
        # reason to quarantine, not a reason to warn.
        data["error"] = "(error message dropped: job record too large)"
        encoded = encode(data)
    return encoded


def _utf8_len(text: str) -> int:
    """Length in bytes, which is the unit MAX_JOB_FILE_BYTES is expressed in.
    Character counts and byte counts disagree for exactly the text most
    likely to be near the limit, so anything sizing a record uses this."""
    return len(text.encode("utf-8", errors="backslashreplace"))


def _job_record_bytes(job: Job) -> int:
    """Size on disk of the record `_write_job` would write for `job`."""
    return _utf8_len(_serialize_job_within_limit(job))


# The longest string `_now_iso` can produce: ISO-8601 with microseconds and a
# UTC offset. Used to reserve space for timestamps a job has not reached yet
# -- and for ones it has, since a re-run replaces them (a stored timestamp
# whose microseconds happened to be zero is seven characters shorter).
_LONGEST_TIMESTAMP = "2026-12-31T23:59:59.999999+00:00"


def _fully_grown(job: Job) -> Job:
    """A copy of `job` sized as large as any state transition could ever make
    it, for the admission check to measure.

    Checking a record's size as it *arrives* is not enough, and that gap was
    a live bug: a queued job admitted just under the limit grows when it runs
    -- `started_at`, then `finished_at`, then `package`, which is derived
    from the title at roughly twice its length. It would then be written
    oversized (with only a warning) and quarantined on the *next* start, so
    the job disappeared one restart after the point where anything could
    still have been said about it.

    "Fill in what's missing" is not enough either. A field that already has a
    value can be *replaced* by a longer one: recovery re-queues a running job
    and the re-run rewrites both timestamps, `package` is recomputed from the
    title on success, and `status` cycles through values of different
    lengths. So each field reserves the longer of what it holds and what
    could overwrite it.

    That makes the admission check constructive: accept a record and every
    subsequent write of it is guaranteed to fit, for every path the job can
    take. `error` is the one exception, deliberately -- it is the field
    `_serialize_job_within_limit` can trim, so it never needs headroom.
    """
    grown = Job.from_dict(job.to_dict())

    if grown.kind != "separate":
        grown.started_at = grown.started_at or _LONGEST_TIMESTAMP
        grown.finished_at = grown.finished_at or _LONGEST_TIMESTAMP
        grown.status = max(_VALID_STATUSES, key=len)
        return grown

    def reserve(current: Optional[str], replacement: str) -> str:
        # Compared in *bytes*, not characters: the limit this feeds is a byte
        # count, and a multi-byte current value can be the longer of the two
        # by character count while being the shorter on disk. Measuring
        # characters here under-reserves for exactly the records most likely
        # to be near the limit.
        if current is None:
            return replacement
        return replacement if _utf8_len(replacement) > _utf8_len(current) else current

    # `log` is reserved, not merely defaulted: `_log_path_for` replaces a
    # value that is present but unusable -- naming a directory, say -- with
    # the canonical path, which is typically much longer. Reserving the
    # larger of the two covers that without this needing to know *why* a
    # replacement might happen, which is the point of doing it structurally.
    grown.log = reserve(grown.log, str(Path("web") / "logs" / f"{grown.id}.log"))
    grown.started_at = reserve(grown.started_at, _LONGEST_TIMESTAMP)
    grown.finished_at = reserve(grown.finished_at, _LONGEST_TIMESTAMP)
    # Exactly what _run_job builds on success.
    grown.package = reserve(grown.package, _derived_package(grown.title, grown.target))
    grown.status = reserve(grown.status, max(_VALID_STATUSES, key=len))
    return grown


class JobStore:
    """File-backed job queue + sequential worker.

    One instance is created per running server (see web/app.py's
    create_app). `out_dir` is where practice packages, uploads, job records
    and logs all live -- the same directory the `bunri` CLI's `-o` points
    at, so packages produced by jobs land exactly where the API expects to
    find and serve them.
    """

    def __init__(self, out_dir: Path, runner: Runner = default_runner) -> None:
        self.out_dir = Path(out_dir)
        self.jobs_dir = self.out_dir / "web" / "jobs"
        self.logs_dir = self.out_dir / "web" / "logs"
        self.uploads_dir = self.out_dir / "web" / "uploads"
        # Created component by component, and only inside out_dir's real
        # location -- see _verified_mkdir. A plain mkdir(parents=True) here
        # would build the tree on the far side of a relocated `web` before
        # anything got the chance to object.
        for name in ("jobs", "logs", "uploads"):
            try:
                _verified_mkdir(self.out_dir, "web", name)
            except UnsafeOutputPath as exc:
                # Not fatal: every user of these directories checks again at
                # the point of use and refuses there, so the server comes up
                # and says what is wrong rather than failing to start.
                _warn(f"[bunri-web] cannot prepare web/{name}: {exc}")

        self._runner = runner
        self._lock = threading.RLock()
        self._jobs: dict[str, Job] = {}
        # None is the shutdown sentinel (see shutdown()/`_worker_loop`): it's
        # never a real job id, which always starts with "j-".
        self._queue: "queue.Queue[str | None]" = queue.Queue()
        self._stopping = threading.Event()
        self._pocket_locks: dict[str, SyncLock] = {}

        self._load_and_recover()

        self._worker = threading.Thread(target=self._worker_loop, daemon=True, name="bunri-web-worker")
        self._worker.start()

    def _real_logs_dir(self) -> Path:
        """Recomputed per call rather than cached in __init__: it is a
        statement about what the filesystem looks like *now*, and a value
        cached at startup would keep vouching for a directory that has since
        been replaced."""
        return _real_subdir(self.out_dir, "web", "logs")

    def _verified_jobs_dir(self) -> Path:
        """The job-record directory, verified (and created if missing).

        All three directories this app writes into have the same weakness --
        fixed, predictable names -- so all three go through `_verified_mkdir`.
        Without it on web/jobs, pointing that name at another directory had a
        *successful* startup rename someone else's JSON files to `.bad-*` and
        overwrite them during recovery: real data loss outside out_dir, from
        a server doing nothing but starting up.
        """
        return _verified_mkdir(self.out_dir, "web", "jobs")

    def verified_uploads_dir(self) -> Path:
        """Where uploads may be saved. The web layer calls this instead of
        reading `uploads_dir` directly, so the write side is checked exactly
        like the read side (`_resolved_upload`) already is -- and so the
        directory is only ever created inside out_dir."""
        return _verified_mkdir(self.out_dir, "web", "uploads")

    # -- persistence --------------------------------------------------
    def _job_path(self, job_id: str) -> Path:
        return self.jobs_dir / f"{job_id}.json"

    def _write_job(self, job: Job) -> bool:
        try:
            self._verified_jobs_dir()
        except UnsafeOutputPath as exc:
            # Skip rather than raise: the caller is the worker or the
            # recovery path, and neither should die over this. The job keeps
            # whatever in-memory state it has and its record on disk -- which
            # is somebody else's file -- is left exactly as it was.
            _warn(f"[bunri-web] job {job.id}: not saving its record -- {exc}")
            return False
        path = self._job_path(job.id)
        encoded = _serialize_job_within_limit(job)
        if len(encoded.encode("utf-8", errors="backslashreplace")) > MAX_JOB_FILE_BYTES:
            # Can't happen for a record the loader accepted (it checks this
            # very thing before admitting one) or for a job this app built.
            # If it ever does, saving an oversized record beats raising here
            # and killing the worker mid-job -- but it means a cap upstream
            # has been outflanked, so say so.
            _warn(
                f"[bunri-web] job {job.id}: record exceeds the "
                f"{MAX_JOB_FILE_BYTES}-byte limit even with its error dropped; "
                "writing it anyway, but it will not survive a restart"
            )
        tmp = path.with_suffix(f".json.tmp-{secrets.token_hex(4)}")
        try:
            tmp.write_text(encoded, encoding="utf-8")
        except UnicodeEncodeError as exc:
            # Likewise unreachable: _validate_job_record rejects text that
            # won't encode, and nothing this app generates contains lone
            # surrogates. Degrade rather than die -- an escaped-but-readable
            # record keeps the server up, where the exception would abort
            # startup (from the recovery path) or the job (from the worker).
            _warn(
                f"[bunri-web] job {job.id}: record holds text that is not valid "
                f"UTF-8 ({exc}); saving it with the offending characters escaped"
            )
            tmp.write_bytes(encoded.encode("utf-8", errors="backslashreplace"))
        os.replace(tmp, path)  # atomic on the same filesystem
        return True

    def _quarantine_job_file(self, path: Path, reason: str) -> None:
        """Rename an unreadable/invalid job file out of the way so it stops
        being picked up on every future startup, without ever clobbering an
        earlier quarantine of a different bad file (hence the retry-on-
        collision loop, however unlikely a collision actually is with an
        8-hex-char random suffix)."""
        try:
            self._verified_jobs_dir()
        except UnsafeOutputPath as exc:
            _warn(f"[bunri-web] not quarantining {path.name} -- {exc}")
            return
        while True:
            dest = path.with_name(f"{path.name}.bad-{secrets.token_hex(4)}")
            if not dest.exists():
                break
        try:
            path.rename(dest)
        except OSError as exc:
            print(f"[bunri-web] failed to quarantine {path.name}: {exc}", file=sys.stderr)
            return
        print(
            f"[bunri-web] quarantined invalid job file {path.name} -> {dest.name}: {reason}",
            file=sys.stderr,
        )

    def _read_job_file(self, path: Path) -> tuple[Optional[Job], Optional[str]]:
        """One job file, as either `(job, None)` or `(None, reason)`.

        Every admission rule lives here, in the order that does the least
        work for a file that will be refused anyway. The last one is the
        subtle one: passing the read-side size check does not mean the record
        can be *written back*. The canonical form is indented, so a compact
        record of exactly the limit re-serializes larger -- and the record
        also grows later, as the job runs and its timestamps and package path
        get filled in (`_fully_grown`). Admitting such a job would have it
        saved oversized and quarantined on the *next* start: the job
        disappearing one restart after the moment it was actually lost, with
        nothing reported at the time. Refusing it now is what makes
        "whatever the loader accepts, the writer can save -- at every point
        in the job's life" true rather than hopeful.
        """
        # Size first, so a rogue file is never read into memory or handed to
        # the parser at all.
        size = path.stat().st_size
        if size > MAX_JOB_FILE_BYTES:
            return None, f"job file is {size} bytes, over the {MAX_JOB_FILE_BYTES}-byte limit"

        data = json.loads(path.read_text(encoding="utf-8"))

        # The id a well-formed file for this path *should* have -- ".json"
        # stripped from the filename, matching how _job_path/_write_job name
        # job files.
        reason = _validate_job_record(data, path.stem)
        if reason is not None:
            return None, reason

        job = Job.from_dict(data)
        # Pending work needs its derived log path when recovery re-queues it.
        # A terminal record may intentionally have no log at all, as with a
        # completed CLI package adopted by the Web UI, so do not invent a
        # link to a file that was never created.
        if job.status in ("queued", "running"):
            job.log = _log_relpath(job.id)
        # The package this job would *produce* has to be usable too, not just
        # the one it stores. `safe_filename` sanitizes the title, but `target`
        # goes in raw, so a ".." there yields an escaping package the moment
        # the job succeeds -- accepted now, refused on the next load, gone.
        problem = _package_problem(_derived_package(job.title, job.target), job.target)
        if problem is not None:
            return None, f"this job would produce an unusable package path: {problem}"
        grown = _fully_grown(job)
        saved_bytes = _job_record_bytes(grown)
        if saved_bytes > MAX_JOB_FILE_BYTES:
            return None, (
                f"record cannot be saved back: once this job's timestamps and package "
                f"path are filled in it re-serializes to {saved_bytes} bytes, over the "
                f"{MAX_JOB_FILE_BYTES}-byte limit"
            )
        return job, None

    def _load_and_recover(self) -> None:
        try:
            jobs_dir = self._verified_jobs_dir()
        except UnsafeOutputPath as exc:
            # Nothing is read, nothing is renamed, nothing is written. The
            # job list comes up empty and the server runs -- an empty list is
            # recoverable by fixing the directory, whereas quarantining and
            # rewriting a stranger's JSON files is not. Loud, because this is
            # a misconfiguration (or worse) that a person has to resolve.
            _warn(
                f"[bunri-web] {exc}; loading no job records and leaving that "
                "directory untouched. Jobs will not be listed until it is restored."
            )
            return
        for path in sorted(jobs_dir.glob("j-*.json")):
            try:
                job, reason = self._read_job_file(path)
            except Exception as exc:
                # Deliberately not a list of exception types. Enumerating
                # them was tried and lost three times running: JSONDecodeError
                # missed UnicodeDecodeError (bytes that aren't valid UTF-8),
                # widening to ValueError missed RecursionError (json.loads
                # recurses per nesting level, so a few thousand nested arrays
                # exhaust the stack), and each miss meant one corrupted file
                # aborting the server's entire startup, every start, forever.
                #
                # The reason the list kept being wrong is that the list was
                # the wrong idea: what matters is not which way this file is
                # broken but that a broken file costs only itself. This is
                # untrusted input, parsed in a loop, and every outcome here is
                # reported and quarantined -- so catch everything and say what
                # happened. (BaseException still passes: Ctrl-C must work.)
                job, reason = None, f"unexpected failure while reading: {exc!r}"
            if job is None:
                self._quarantine_job_file(path, reason or "unusable job record")
                continue
            self._jobs[job.id] = job

        # Anything that didn't reach a terminal state last time this process
        # ran gets re-queued: `running` means the server died mid-job,
        # `queued` means it never got picked up. A `running` job's subprocess
        # may have survived the old server (children aren't killed with their
        # parent) -- reap it via its pid sidecar first, or the re-queued run
        # and the orphan would separate the same song concurrently into the
        # same cache/package files.
        pending = [j for j in self._jobs.values() if j.status in ("running", "queued")]
        pending.sort(key=lambda j: j.created_at)
        for job in pending:
            try:
                self._recover_pending_job(job)
            except Exception as exc:
                # The load phase above establishes "one broken record costs
                # only itself"; recovery has to honour the same rule, or a
                # record that passed every admission check and then tripped
                # something unforeseen here would still abort startup -- and
                # this phase touches the filesystem through paths that came
                # out of those records. The job is left exactly as it is on
                # disk and not enqueued, which is the same conservative hold
                # a failed reap gets: the next start tries again.
                _warn(
                    f"[bunri-web] job {job.id}: could not be recovered ({exc!r}); "
                    "leaving it as it stands and continuing with the others"
                )

    def _recover_pending_job(self, job: Job) -> None:
        """Re-queue one job left unfinished by the previous server, having
        first made sure its old subprocess is gone. See _load_and_recover."""
        if job.kind == "separate" and job.status == "running" and job.log:
            outcome = terminate_pid_from_sidecar(
                self.out_dir / _log_relpath(job.id), expected_logs_dir=self._real_logs_dir()
            )
            if outcome is TerminationOutcome.FAILED:
                # We could not confirm the previous run's process tree is
                # gone (no permission to signal it, or it survived SIGKILL).
                # Re-queueing now is exactly the bug this guard exists for:
                # the surviving process keeps writing the same cache/package
                # files while a fresh run writes them too. So hold the job:
                # leave it "running" on disk, untouched, and don't enqueue
                # it. Next startup calls this same path again and retries the
                # reap -- and until then find_reusable() treating it as
                # in-flight is the behaviour we want, since a duplicate
                # upload must not start a competing run either.
                print(
                    f"[bunri-web] job {job.id}: previous run's process could not be "
                    f"confirmed stopped (pid sidecar kept); leaving it 'running' and "
                    f"NOT re-running it -- will retry on the next start",
                    file=sys.stderr,
                )
                return
        recovered_lock: SyncLock | None = None
        if job.kind in ("pocket_single", "pocket_all", "pocket_delete"):
            try:
                recovered_lock = SyncLock(self.out_dir).acquire()
            except SyncLockBusy:
                # An external sync was already active when the server started.
                # Keep this job queued; the worker retries at a bounded cadence
                # without blocking startup or spinning on the lock.
                pass
            else:
                # Match newly registered Pocket jobs: once admitted to the
                # queue, keep CLI/Web exclusion in force until this job ends.
                self._pocket_locks[job.id] = recovered_lock
        try:
            job.status = "queued"
            job.started_at = None
            self._write_job(job)
            self._queue.put(job.id)
        except Exception:
            if recovered_lock is not None:
                self._pocket_locks.pop(job.id, None)
                recovered_lock.release()
            raise

    def shutdown(self, *, join_timeout: float = 15.0, poll_interval: float = 0.2) -> None:
        """Graceful-shutdown hook (wired to the app's lifespan): stop the
        currently running separation subprocess, if any, so a normal server
        stop doesn't orphan it or mark its job an error just because the
        process serving it went away. A SIGKILLed server can't run this --
        that case is covered by the sidecar reaping in _load_and_recover on
        the next start.

        Order matters here:
          1. Under `self._lock`, set the stop flag *and* snapshot which
             job(s) are currently "running" in the same critical section.
             This is the TOCTOU fix: `_run_job` (see below) only ever
             transitions a job queued->running inside that same lock, after
             checking the stop flag. So whichever of "shutdown sets the flag
             and takes its snapshot" or "_run_job checks the flag and starts
             the job" gets the lock first, the other sees a fully consistent
             result of that decision -- either the job was already running
             when the flag was set (so it's in this snapshot and gets
             SIGTERM'd below), or the flag was already set when _run_job
             looked (so it refuses to start the job at all, leaving it
             "queued"). There is no window where a job starts running
             *after* this snapshot was taken, which is what used to let a
             job slip past shutdown() undetected and outlive join_timeout.
          2. Push the sentinel so a worker idle in `queue.get()` wakes up and
             exits immediately, instead of `join()` below blocking for
             `join_timeout` for no reason.
          3. Repeatedly SIGTERM (then SIGKILL if needed) the in-flight
             subprocess, if any, interleaved with short `join()` polls, until
             the worker exits or `join_timeout` is spent. Terminating the
             subprocess is what makes the worker's blocking
             `self._runner(...)` call in `_run_job` actually return; the
             *retrying* is what closes the remaining race described below.
          4. Joining the worker (in those same polls) is what keeps this
             method -- and therefore the ASGI lifespan's teardown -- from
             returning while a job's finishing touches to its record are
             still in flight.

        Why step 3 is a retry loop rather than one pass: `_run_job` releases
        `self._lock` after flipping a job to "running" and only *then* calls
        the runner, which spawns the subprocess and writes its pid sidecar.
        So a job can legitimately be in the snapshot above while its sidecar
        does not exist yet, and a single termination pass would find nothing
        to signal, leave the subprocess to be spawned a moment later, and
        then outlive `join_timeout` as an orphan -- the very failure the
        lock-based snapshot was meant to prevent. Retrying until the worker
        actually exits means the sidecar is picked up on a later iteration,
        however late it appears. (Re-snapshotting each round is safe and
        avoids poking at jobs that have already finished: no job can enter
        "running" after the stop flag is set -- see `_run_job`'s gate -- so
        the set of running jobs only ever shrinks from here.)
        """
        with self._lock:
            self._stopping.set()
            running = [j for j in self._jobs.values() if j.status == "running" and j.log]
        self._queue.put(None)

        deadline = time.monotonic() + join_timeout
        while True:
            for job in running:
                terminate_pid_from_sidecar(
                self.out_dir / _log_relpath(job.id), expected_logs_dir=self._real_logs_dir()
            )
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            self._worker.join(timeout=min(poll_interval, remaining))
            if not self._worker.is_alive():
                return
            with self._lock:
                running = [j for j in self._jobs.values() if j.status == "running" and j.log]

    # -- queries --------------------------------------------------------
    def list_jobs(self) -> list[Job]:
        with self._lock:
            return sorted(self._jobs.values(), key=lambda j: j.created_at, reverse=True)

    def list_songs(self) -> list[Song]:
        """Merge persisted jobs with validated packages by full source digest."""
        with self._lock:
            groups: dict[str, list[Job]] = {}
            for job in self._jobs.values():
                if job.kind != "separate":
                    continue
                groups.setdefault(job.digest, []).append(job)

        scan = scan_local_packages(self.out_dir)
        for entry in scan.entries:
            if entry.state == "ready" and entry.identity is not None:
                groups.setdefault(entry.identity.digest, [])

        registry_order = {target: index for index, target in enumerate(REGISTRY)}
        songs: list[Song] = []
        for digest, jobs in groups.items():
            package = _ready_package_for_digest(scan, digest)
            matching_entries = [
                entry for entry in scan.entries
                if entry.state == "ready"
                and entry.identity is not None
                and entry.identity.digest == digest
            ]
            display_package = package or (matching_entries[0] if matching_entries else None)
            metadata = display_package.metadata if display_package is not None else None
            artifact_package = scan.artifacts.get(digest)
            if jobs:
                latest = max(jobs, key=lambda job: (job.created_at, job.id))
                title = latest.title
                created_at = latest.created_at
            elif metadata is not None:
                title = metadata.title
                try:
                    modified = display_package.directory.stat().st_mtime
                except OSError:
                    modified = 0
                created_at = datetime.fromtimestamp(modified, timezone.utc).isoformat()
            else:
                continue
            latest_by_target: dict[str, Job] = {}
            for job in jobs:
                current = latest_by_target.get(job.target)
                if current is None or (job.created_at, job.id) > (current.created_at, current.id):
                    latest_by_target[job.target] = job
            artifact_by_target = {
                item.target: item
                for item in (artifact_package.targets if artifact_package is not None else ())
            }
            target_names = set(latest_by_target) | set(artifact_by_target)
            if metadata is not None:
                target_names.update(item.target for item in metadata.targets)
            target_views = []
            for target in target_names:
                job = latest_by_target.get(target)
                artifacts = artifact_by_target.get(target)
                if job is not None and job.status in ("queued", "running", "error"):
                    status = job.status
                elif digest in scan.conflicts:
                    # Pending and failed work stays actionable above, but a
                    # completed job must not make either conflicting package
                    # look safe to play or download.
                    status = "conflict"
                elif job is not None and artifact_package is None:
                    # Legacy Web packages have no identity file and therefore
                    # no artifact inspection to supersede the saved job state.
                    status = job.status
                elif job is not None:
                    status = (
                        "done"
                        if artifacts is not None and artifacts.complete_formats
                        else "missing"
                    )
                elif artifacts is not None and artifacts.complete_formats:
                    status = "done"
                else:
                    status = "missing"
                target_views.append(SongTarget(target, status, job, artifacts))
            targets = tuple(sorted(
                target_views,
                key=lambda item: (
                    0 if item.target in registry_order else 1,
                    registry_order.get(item.target, 0),
                    item.target if item.target not in registry_order else "",
                ),
            ))
            songs.append(Song(
                id=song_id(digest),
                digest=digest,
                title=title,
                created_at=created_at,
                package_name=package.name if package is not None else None,
                targets=targets,
                conflicts=scan.conflicts.get(digest, ()),
            ))
        return sorted(songs, key=lambda song: (song.created_at, song.id), reverse=True)

    def legacy_package_names(self) -> tuple[str, ...]:
        return scan_local_packages(self.out_dir, inspect_artifacts=False).legacy

    def get_job(self, job_id: str) -> Optional[Job]:
        with self._lock:
            return self._jobs.get(job_id)

    def _package_names_for_digest(self, digest: str, jobs: list[Job]) -> set[str]:
        """Resolve a web song to package names through its persisted sidecar.

        Batch progress is keyed by package name, while the web song list is
        keyed by source digest.  Reading only the small sidecar keeps this
        lookup suitable for the lightweight song poll and avoids treating
        display download URLs as synchronization identity.
        """
        scan = scan_local_packages(self.out_dir, inspect_artifacts=False)
        if digest in scan.conflicts:
            return set()
        return {
            package_name_key(entry.name)
            for entry in scan.entries
            if entry.state == "ready"
            and entry.identity is not None
            and entry.identity.digest == digest
        }

    @staticmethod
    def _batch_song_status(job: Job, package_names: set[str]) -> tuple[bool, Job | None]:
        progress = job.progress if isinstance(job.progress, dict) else {}

        def progress_names(name: str) -> set[str]:
            value = progress.get(name)
            if not isinstance(value, list):
                return set()
            return {
                package_name_key(item) for item in value if isinstance(item, str)
            }

        if package_names & progress_names("failed"):
            return True, replace(job, status="error")
        if package_names & progress_names("done"):
            return True, replace(job, status="done", error=None)
        if package_names & progress_names("pending"):
            # A batch failure says nothing about a package that was never
            # attempted.  Let its independently inspected remote state show.
            return True, None
        return False, None

    def latest_pocket_job(self, digest: str) -> Optional[Job]:
        with self._lock:
            jobs = list(self._jobs.values())
        package_names = self._package_names_for_digest(digest, jobs)
        candidates: list[tuple[Job, Job | None]] = []
        for job in jobs:
            if job.kind == "pocket_single" and job.pocket_digest == digest:
                candidates.append((job, job))
            elif job.kind == "pocket_delete" and job.pocket_digest == digest:
                candidates.append((job, job))
            elif job.kind == "pocket_all" and package_names:
                related, song_view = self._batch_song_status(job, package_names)
                if related:
                    candidates.append((job, song_view))
        if not candidates:
            return None
        return max(candidates, key=lambda item: (item[0].created_at, item[0].id))[1]

    def latest_finished_pocket_all_job(self) -> Optional[Job]:
        with self._lock:
            candidates = [
                job for job in self._jobs.values()
                if job.kind == "pocket_all" and job.status in ("done", "error")
            ]
        return max(candidates, key=lambda job: (job.created_at, job.id), default=None)

    def active_pocket_job(self) -> Optional[Job]:
        with self._lock:
            candidates = [
                job for job in self._jobs.values()
                if job.kind != "separate" and job.status in ("queued", "running")
            ]
        return min(candidates, key=lambda job: (job.created_at, job.id), default=None)

    def find_reusable(
        self,
        digest: str,
        target: str,
        *,
        title: str | None = None,
        upload: str | None = None,
    ) -> Optional[Job]:
        """Find or record completed work that can satisfy one target.

        A finished job wins outright; otherwise an already queued/running
        one wins so a duplicate upload cannot start competing work.  When
        ``title`` and ``upload`` are supplied by :meth:`create_jobs`, a
        conflict-free package produced by the CLI can also be adopted if its
        metadata names this target and at least one format has both target
        and backing artifacts.  Adoption persists a terminal job so the API
        keeps a stable job id and restart recovery never queues separation.
        """
        with self._lock:
            candidates = sorted(
                (
                    j for j in self._jobs.values()
                    if j.kind == "separate" and j.digest == digest and j.target == target
                ),
                key=lambda j: j.created_at,
                reverse=True,
            )
        for j in candidates:
            if j.status == "done":
                return j
        for j in candidates:
            if j.status in ("queued", "running"):
                return j
        if title is None or upload is None:
            return None

        scan = scan_local_packages(self.out_dir)
        if digest in scan.conflicts:
            return None
        package = _ready_package_for_digest(scan, digest)
        artifact_package = scan.artifacts.get(digest)
        if package is None or artifact_package is None:
            return None
        artifacts = next(
            (item for item in artifact_package.targets if item.target == target),
            None,
        )
        if artifacts is None or not artifacts.complete_formats:
            return None

        timestamp = _now_iso()
        job_id = new_job_id()
        job = Job(
            id=job_id,
            digest=digest,
            title=title,
            target=target,
            status="done",
            created_at=timestamp,
            started_at=timestamp,
            finished_at=timestamp,
            package=_derived_package(title, target),
            log=None,
            upload=upload,
        )
        problem = _validate_job_record(job.to_dict(), job.id)
        if problem is not None:
            raise UnsafeOutputPath(
                f"completed package job {job.id} is unsafe to save: {problem}"
            )
        self._jobs[job.id] = job
        try:
            if not self._write_job(job):
                raise UnsafeOutputPath(
                    f"completed package job {job.id} could not be saved safely"
                )
        except BaseException:
            self._jobs.pop(job.id, None)
            raise
        return job

    def delete_song(
        self,
        requested_song_id: str,
        *,
        exclude_pocket_job_id: str | None = None,
        saved_digest: str | None = None,
        saved_package_name: str | None = None,
    ) -> None:
        """Delete every loaded job and owned artifact for one song.

        Selection, conflict checks, filesystem changes, and the final
        in-memory removal share the worker's lock. Job records are removed
        last so a failed partial deletion remains visible and retryable.
        """
        with self._lock:
            scan = scan_local_packages(self.out_dir, inspect_artifacts=False)
            targets = [
                job for job in self._jobs.values()
                if job.kind == "separate" and song_id(job.digest) == requested_song_id
            ]
            package_entry = next(
                (
                    entry for entry in scan.entries
                    if entry.state == "ready"
                    and entry.identity is not None
                    and song_id(entry.identity.digest) == requested_song_id
                ),
                None,
            )
            target_digest = (
                targets[0].digest if targets
                else package_entry.identity.digest
                if package_entry is not None and package_entry.identity is not None
                else saved_digest
                if saved_digest is not None and song_id(saved_digest) == requested_song_id
                else None
            )
            if target_digest is None:
                raise SongNotFoundError(requested_song_id)
            if target_digest in scan.conflicts:
                names = ", ".join(scan.conflicts[target_digest])
                raise SongDeleteConflict(f"同じ音源のパッケージが複数あります: {names}")
            target_digests = {target_digest}
            if any(
                job.id != exclude_pocket_job_id
                and job.status in ("queued", "running")
                and (
                    job.kind == "pocket_all"
                    or (
                        job.kind in ("pocket_single", "pocket_delete")
                        and job.pocket_digest in target_digests
                    )
                )
                for job in self._jobs.values()
            ):
                raise SongDeleteConflict("Pocket sync is queued or running for this song")
            if any(job.status in ("queued", "running") for job in targets):
                raise SongDeleteConflict("song has queued or running jobs")

            target_ids = {job.id for job in targets}
            remaining = [
                job for job in self._jobs.values()
                if job.kind == "separate" and job.id not in target_ids
            ]
            for job in self._jobs.values():
                problem = _validate_job_record(job.to_dict(), job.id)
                if problem is not None:
                    raise UnsafeOutputPath(f"job {job.id} is unsafe to delete: {problem}")

            def referenced_package_dir(job: Job) -> Path:
                if job.package is not None:
                    return Path(job.package).parent
                return Path(safe_filename(job.title))

            package_dirs: set[Path] = {
                Path(job.package).parent
                for job in targets
                if job.package is not None
            }
            if package_entry is not None:
                package_dirs.add(Path(package_entry.name))
            elif saved_package_name is not None:
                issue = safe_package_name_issue(saved_package_name)
                saved_directory = self.out_dir / saved_package_name
                try:
                    safe_directory = (
                        issue is None
                        and not saved_directory.is_symlink()
                        and saved_directory.is_dir()
                        and saved_directory.resolve().parent == self.out_dir.resolve()
                    )
                except OSError:
                    safe_directory = False
                if saved_directory.exists() or saved_directory.is_symlink():
                    if not safe_directory:
                        raise SongDeleteConflict(
                            "saved package directory cannot be resolved safely"
                        )
                    package_dirs.add(Path(saved_package_name))
            remaining_package_keys = {
                referenced_package_dir(job).name.casefold() for job in remaining
            }
            if any(path.name.casefold() in remaining_package_keys for path in package_dirs):
                raise SongDeleteConflict("a package directory is shared by another song")

            remaining_uploads = {
                Path(job.upload) for job in remaining if job.upload is not None
            }
            uploads = {
                Path(job.upload) for job in targets
                if job.upload is not None and Path(job.upload) not in remaining_uploads
            }

            cache_dirs: set[Path] = set()
            for digest in target_digests:
                if _SHA1_DIGEST.fullmatch(digest) is None:
                    continue
                prefix = digest[:12]
                if any(
                    _SHA1_DIGEST.fullmatch(job.digest) is not None
                    and job.digest[:12] == prefix
                    for job in remaining
                ):
                    continue
                if any(
                    entry.identity is not None
                    and entry.identity.digest != digest
                    and entry.identity.cache_key == prefix
                    for entry in scan.entries
                ):
                    continue
                cache_dirs.add(Path(".cache") / prefix)

            package_candidates = [
                DeleteTarget(path, "directory", Path(".bunri-package.json"))
                for path in sorted(package_dirs)
            ]
            auxiliary_candidates: list[DeleteTarget] = []
            for job in sorted(targets, key=lambda item: item.id):
                log = Path(_log_relpath(job.id))
                auxiliary_candidates.append(DeleteTarget(log, "file"))
                auxiliary_candidates.append(DeleteTarget(log.with_suffix(".pid"), "file"))
            auxiliary_candidates.extend(
                DeleteTarget(path, "file") for path in sorted(uploads)
            )
            cache_candidates = [
                DeleteTarget(path, "directory") for path in sorted(cache_dirs)
            ]
            record_candidates = [
                DeleteTarget(Path("web") / "jobs" / f"{job.id}.json", "file")
                for job in sorted(targets, key=lambda item: item.id)
            ]

            # Unidentifying artifacts go first, followed by the package and
            # finally its job records.  In particular, a CLI-only song has no
            # job record to identify it after its package sidecar is gone, so
            # a cache failure must leave that package intact for a retry.
            candidates = (
                cache_candidates
                + auxiliary_candidates
                + package_candidates
                + record_candidates
            )

            validate_output_targets(self.out_dir, candidates)
            try:
                delete_output_targets(
                    self.out_dir, cache_candidates + auxiliary_candidates
                )
            except UnsafeOutputPath:
                raise
            except OSError:
                if targets:
                    # Existing Web deletion behavior permits the package to
                    # be removed after an earlier artifact fails. Its job
                    # record still carries the digest, so a retry remains
                    # possible.
                    try:
                        delete_output_targets(self.out_dir, package_candidates)
                    except OSError:
                        pass
                raise
            # Do not immediately retry a partially removed package: a
            # transient failure before its sidecar is unlinked must leave the
            # identity available to resolve the next deletion request.
            delete_output_targets(self.out_dir, package_candidates)
            delete_output_targets(self.out_dir, record_candidates)
            for job_id in target_ids:
                del self._jobs[job_id]

    def delete_unreferenced_upload(self, upload_path: Path) -> None:
        """Delete a newly stored upload only when no job record owns it."""
        with self._lock:
            try:
                upload = Path(upload_path.relative_to(self.out_dir))
            except ValueError:
                raise UnsafeOutputPath("upload is outside the output directory")
            if any(
                job.upload is not None and Path(job.upload) == upload
                for job in self._jobs.values()
            ):
                return
            delete_output_targets(self.out_dir, [DeleteTarget(upload, "file")])

    # -- title / folder collision handling -------------------------------
    def _resolve_title(self, requested_title: str, digest: str) -> str:
        """Same folder-naming rule as package.py's _safe_filename, plus a
        -2/-3/... suffix when a *different* digest already used that safe
        folder name (see the plan's "タイトル衝突" section). A digest that
        already owns the folder (e.g. a retried job after a previous error)
        is not a collision -- it reuses its own name.

        Every title returned is at most MAX_TITLE_CHARS, *including* the
        suffix: the base is shortened to make room for it rather than the
        suffix being appended on top. Appending it was the bug -- a title at
        exactly the cap that then collided came back one character over, so
        the app wrote a record its own loader rejected and the job vanished
        on the next start. Shortening can of course collide with something
        else, which is what the loop below is for; each n produces a distinct
        candidate (a longer suffix takes another character off the base), so
        it still terminates.
        """
        owners: dict[str, set[str]] = {}
        with self._lock:
            for j in self._jobs.values():
                if j.kind != "separate":
                    continue
                owners.setdefault(safe_filename(j.title), set()).add(j.digest)

        requested_title = requested_title[:MAX_TITLE_CHARS]
        candidate_title = requested_title
        n = 2
        while True:
            candidate_safe = safe_filename(candidate_title)
            existing_owners = owners.get(candidate_safe)
            if digest in (existing_owners or ()):
                return candidate_title  # this digest already owns the folder
            # A folder no job record owns (built by the CLI directly, or its
            # job JSON was lost/corrupted) must be treated as a collision too:
            # build_package writes into an existing folder without hesitation,
            # so reusing the name would overwrite someone else's package.
            folder_taken = existing_owners is not None or (self.out_dir / candidate_safe).exists()
            if not folder_taken:
                return candidate_title
            suffix = f"-{n}"
            candidate_title = requested_title[: max(0, MAX_TITLE_CHARS - len(suffix))] + suffix
            n += 1

    def _package_title_for_upload(
        self, digest: str, requested_title: str, existing: list[Job]
    ) -> str | None:
        """Return the title of an identity-matching package, or reject ambiguity."""
        scan = scan_local_packages(self.out_dir, inspect_artifacts=False)
        if digest in scan.conflicts:
            names = ", ".join(scan.conflicts[digest])
            raise SongDeleteConflict(f"同じ音源のパッケージが複数あります: {names}")
        requested_key = package_name_key(safe_filename(requested_title))
        same_requested_name = [
            entry for entry in scan.entries if package_name_key(entry.name) == requested_key
        ]
        if len(same_requested_name) > 1:
            names = ", ".join(sorted(entry.name for entry in same_requested_name))
            raise SongDeleteConflict(f"同じ音源のパッケージが複数あります: {names}")
        identity_matches = [
            entry
            for entry in scan.entries
            if entry.identity is not None and entry.identity.digest == digest
        ]
        if not identity_matches:
            return None
        if len(identity_matches) != 1 or identity_matches[0].state != "ready":
            raise SongDeleteConflict("同じ音源のパッケージの身元を安全に確認できません。")
        package = identity_matches[0]
        assert package.metadata is not None
        package_title = package.metadata.title
        if len(package_title) > MAX_TITLE_CHARS or _storable(package_title) != package_title:
            raise SongDeleteConflict(
                "パッケージの曲名をジョブ記録に安全に保存できないため再利用できません。"
            )
        if not package_names_equal(safe_filename(package_title), package.name):
            raise SongDeleteConflict(
                "パッケージ名とメタデータの曲名が一致しないため再利用できません。"
            )
        metadata_directory = self.out_dir / safe_filename(package_title)
        try:
            metadata_matches_directory = (
                metadata_directory.is_dir()
                and os.path.samefile(metadata_directory, package.directory)
            )
        except OSError:
            metadata_matches_directory = False
        if not metadata_matches_directory:
            raise SongDeleteConflict(
                "メタデータの曲名から同じパッケージフォルダを特定できないため再利用できません。"
            )
        for job in existing:
            if not package_names_equal(safe_filename(job.title), package.name):
                raise SongDeleteConflict(
                    "既存ジョブとパッケージの曲名が一致しないため再利用できません。"
                )
            job_directory = self.out_dir / safe_filename(job.title)
            try:
                job_matches_directory = (
                    job_directory.is_dir()
                    and os.path.samefile(job_directory, package.directory)
                )
            except OSError:
                job_matches_directory = False
            if not job_matches_directory:
                raise SongDeleteConflict(
                    "既存ジョブの曲名から同じパッケージフォルダを特定できないため再利用できません。"
                )
        return package_title

    # -- mutation ---------------------------------------------------------
    def create_job(
        self, upload_path: Path, digest: str, requested_title: str, target: str = "guitar"
    ) -> tuple[Job, bool]:
        """Returns (job, created). created is False when an existing
        done/queued/running job for this digest+target was reused instead of
        starting a new one."""
        return self.create_jobs(upload_path, digest, requested_title, [target])[0]

    def create_jobs(
        self,
        upload_path: Path,
        digest: str,
        requested_title: str,
        targets: list[str],
    ) -> list[tuple[Job, bool]]:
        """Create or reuse one job per target, in registry order."""
        if not targets:
            raise ValueError("at least one target is required")
        if len(set(targets)) != len(targets):
            raise ValueError("duplicate targets are not allowed")
        unknown = [target for target in targets if target not in REGISTRY]
        if unknown:
            raise ValueError(f"unknown target: {unknown[0]}")
        requested_targets = set(targets)
        ordered_targets = [target for target in REGISTRY if target in requested_targets]

        # Normalized before it reaches _resolve_title, for one reason with
        # two halves: a title is the only free-text field a caller controls,
        # and the record it lands in must always be *savable*. Bounded, so
        # neither it nor the "-2"/"-3" variants derived from it can grow the
        # record without limit (MAX_TITLE_CHARS); and forced through a UTF-8
        # round trip, so a lone surrogate arriving from an upstream decode
        # can't produce a job whose record won't encode -- the same defect
        # _validate_job_record rejects on the way in, closed here on the way
        # out rather than left to blow up at write time.
        requested_title = _storable(requested_title)[:MAX_TITLE_CHARS]
        with self._lock:
            if any(
                job.kind == "pocket_delete"
                and job.pocket_digest == digest
                and job.status in ("queued", "running")
                for job in self._jobs.values()
            ):
                raise SongDeleteConflict("a Pocket delete is queued or running for this song")
            existing = [
                job for job in self._jobs.values()
                if job.kind == "separate" and job.digest == digest
            ]
            package_title = self._package_title_for_upload(
                digest, requested_title, existing
            )
            title = (
                package_title
                if package_title is not None
                else max(existing, key=lambda job: (job.created_at, job.id)).title
                if existing
                else self._resolve_title(requested_title, digest)
            )
            try:
                upload_rel = str(upload_path.relative_to(self.out_dir))
            except ValueError:
                upload_rel = str(upload_path)

            results: list[tuple[Job, bool]] = []
            created_ids: list[str] = []
            for target in ordered_targets:
                reusable = self.find_reusable(
                    digest,
                    target,
                    title=title,
                    upload=upload_rel,
                )
                if reusable is not None:
                    results.append((reusable, False))
                    continue
                job_id = new_job_id()
                job = Job(
                    id=job_id,
                    digest=digest,
                    title=title,
                    target=target,
                    status="queued",
                    created_at=_now_iso(),
                    log=str(Path("web") / "logs" / f"{job_id}.log"),
                    upload=upload_rel,
                )
                self._jobs[job_id] = job
                self._write_job(job)
                results.append((job, True))
                created_ids.append(job_id)
            for job_id in created_ids:
                self._queue.put(job_id)
            return results

    def create_pocket_job(
        self,
        *,
        song_id: str | None,
        digest: str | None,
        safe_name: str | None,
        connection_fingerprint: str,
        sync_lock: SyncLock,
    ) -> Job:
        """Persist one direct Pocket job after its cross-process lock is held."""
        kind = "pocket_single" if song_id is not None else "pocket_all"
        with self._lock:
            # Only one Pocket synchronization may be pending at a time, whatever
            # its kind. Fresh jobs and normally recovered jobs hold the
            # cross-process lock while queued. A recovered job may exceptionally
            # be queued without it when an external sync already held the lock at
            # startup, so this in-memory check remains necessary as well.
            pending = next(
                (
                    job for job in self._jobs.values()
                    if job.kind in ("pocket_single", "pocket_all", "pocket_delete")
                    and job.status in ("queued", "running")
                ),
                None,
            )
            if pending is not None:
                sync_lock.release()
                raise SyncLockBusy("ほかの Pocket 同期がすでに登録されています。")
            job_id = new_job_id()
            job = Job(
                id=job_id,
                digest="",
                title="",
                target="",
                status="queued",
                created_at=_now_iso(),
                kind=kind,
                pocket_song_id=song_id,
                pocket_digest=digest,
                pocket_safe_name=safe_name,
                pocket_connection_fingerprint=connection_fingerprint,
                progress={
                    "total": 0,
                    "completed": 0,
                    "failed_count": 0,
                    "pending_count": 0,
                    "legacy_count": 0,
                    "current": None,
                    "legacy": [],
                    "done": [],
                    "failed": [],
                    "pending": [],
                },
            )
            self._jobs[job_id] = job
            self._pocket_locks[job_id] = sync_lock
            self._write_job(job)
            self._queue.put(job_id)
            return job

    def create_pocket_delete_job(
        self,
        *,
        song_id: str,
        digest: str,
        safe_name: str,
        connection_fingerprint: str,
        sync_lock: SyncLock,
    ) -> Job:
        """Persist a remote-first delete while its Pocket mutation lock is held."""
        with self._lock:
            pending = next(
                (
                    job for job in self._jobs.values()
                    if job.kind != "separate" and job.status in ("queued", "running")
                ),
                None,
            )
            if pending is not None:
                sync_lock.release()
                raise SyncLockBusy("ほかの Pocket 操作がすでに登録されています。")
            job_id = new_job_id()
            job = Job(
                id=job_id,
                digest="",
                title="",
                target="",
                status="queued",
                created_at=_now_iso(),
                kind="pocket_delete",
                pocket_song_id=song_id,
                pocket_digest=digest,
                pocket_safe_name=safe_name,
                pocket_connection_fingerprint=connection_fingerprint,
                result={"pocket_deleted": False, "local_deleted": False},
            )
            self._jobs[job_id] = job
            self._pocket_locks[job_id] = sync_lock
            try:
                if not self._write_job(job):
                    raise UnsafeOutputPath(
                        "Pocket delete job record could not be saved safely"
                    )
                self._queue.put(job_id)
            except BaseException:
                self._jobs.pop(job_id, None)
                self._pocket_locks.pop(job_id, None)
                sync_lock.release()
                raise
            return job

    # -- worker -------------------------------------------------------------
    def _worker_loop(self) -> None:
        while True:
            job_id = self._queue.get()
            if job_id is None:  # shutdown sentinel -- see shutdown()
                return
            if self._stopping.is_set():
                # Cheap fast path only (unlocked read) -- skips the log-dir
                # setup etc. below for the common case of jobs still waiting
                # in the queue ahead of the sentinel once a shutdown is
                # already well underway. Not load-bearing for correctness:
                # _run_job re-checks the flag under self._lock right before
                # it would mark the job "running", and *that* check is the
                # one that actually closes the TOCTOU against a racing
                # shutdown() (see shutdown()'s docstring). A job skipped
                # here stays "queued" on disk untouched, ready for the next
                # startup's recovery to pick up.
                continue
            job = self.get_job(job_id)
            if job is None:
                continue
            try:
                self._run_job(job)
            except Exception as exc:
                # The worker is a singleton: if it dies, no job ever runs
                # again and every later upload sits "queued" forever, with
                # nothing in the UI to say why. That is a far worse outcome
                # than any single job failing, so nothing a job can do is
                # allowed to end this loop. (_run_job handles its own
                # expected failures -- this catches the unexpected, e.g. a
                # hand-edited record whose paths the filesystem rejects.)
                _warn(f"[bunri-web] job {job_id}: worker raised {exc!r}; marking it failed")
                self._force_error(job, f"internal error: {exc!r}")

    def _force_error(self, job: Job, message: str) -> None:
        """Best-effort "this job is over and it failed", for the worker's
        last-resort handler. Best-effort because it runs after something
        already went wrong in a way we didn't anticipate, so it must not be
        able to throw a second time."""
        try:
            with self._lock:
                job.status = "error"
                job.error = _clamp_error(message)
                job.finished_at = _now_iso()
                self._write_job(job)
        except Exception as exc:
            _warn(f"[bunri-web] job {job.id}: could not even record its failure: {exc!r}")

    def _log_path_for(self, job: Job) -> Path:
        """The absolute path this job's log is written to: always
        `out_dir/web/logs/<id>.log`, derived from the id and never taken from
        the record (see `_log_relpath` for the overwrite bug that came of
        taking it). The record's `log` field is refreshed to match, so it
        stays a truthful cache of where the log really is.

        Raises UnsafeOutputPath if the directory that path lands in is not the
        logs directory -- `web/logs` having been replaced by a symlink. That
        is a fail-fast courtesy only: every actual write goes through
        `_open_in_logs_dir`, which re-checks this *and* refuses to follow a
        symlink standing at the log file itself. The caller turns either
        refusal into a failed job; the server carries on.
        """
        job.log = _log_relpath(job.id)
        # Creates web/logs if needed, verifying each component on the way --
        # never `mkdir(parents=True)` on a path that might run through a link.
        _verified_mkdir(self.out_dir, "web", "logs")
        path = self.out_dir / job.log
        if not _is_really(path.parent, self._real_logs_dir()):
            raise UnsafeOutputPath(
                f"refusing to write the log for {job.id}: {path.parent} is not really "
                f"{self._real_logs_dir()}"
            )
        # Neither the log nor its sidecar may already be a symlink. This is
        # checked *before* the runner is called, rather than left to the
        # runner's own O_NOFOLLOW, because the runner is injectable: the path
        # handed out here is a path something else will open, and it should
        # never be one that points somewhere else. lstat, so the check does
        # not follow what it is checking.
        for candidate in (path, _pid_sidecar(path)):
            if candidate.is_symlink():
                raise UnsafeOutputPath(
                    f"refusing to run {job.id}: {candidate} is a symlink, and writing "
                    f"through it would overwrite {os.readlink(candidate)!r}"
                )
        return path

    def _resolved_upload(self, job: Job) -> Optional[Path]:
        """The upload this job is allowed to read, or None if its record
        points anywhere else.

        Checked after `resolve()`, so a symlink planted in web/uploads can't
        be used to reach out of the tree, and required to be a regular file
        so a record can't aim the runner at a directory or a device. The
        shape was already checked at load (`_upload_problem`); this is the
        half that string inspection cannot do.
        """
        if not job.upload:
            return None
        candidate = self.out_dir / job.upload
        # `_real_subdir` for the same reason the log path uses it: comparing
        # against `self.uploads_dir.resolve()` passes by tautology when
        # web/uploads is itself the symlink.
        real_uploads = _real_subdir(self.out_dir, "web", "uploads")
        try:
            if not candidate.resolve().is_relative_to(real_uploads):
                return None
        except OSError:
            return None
        try:
            if not candidate.resolve().is_file():
                return None
        except OSError:
            return None
        return candidate

    def _run_job(self, job: Job) -> None:
        with self._lock:
            if self._stopping.is_set():
                # A shutdown raced us here, between the worker pulling this
                # job off the queue and this lock acquisition: refuse to
                # start it. This check runs inside the same lock shutdown()
                # holds while it sets the stop flag and snapshots which
                # job(s) are "running" (see shutdown()'s docstring) -- that
                # shared lock is what guarantees no job can ever flip to
                # "running" *after* shutdown() has already taken its
                # snapshot of what to SIGTERM, closing the race where such a
                # job would start anyway and still be running past
                # join_timeout. Left "queued" (its current, unmodified,
                # on-disk state) for the next startup's recovery.
                return
            job.status = "running"
            job.started_at = _now_iso()
            self._write_job(job)

        if job.kind != "separate":
            self._run_pocket_job(job)
            return

        # Both of these are refusals, not conveniences: the runner truncates
        # the log it opens and reads whatever upload it is handed, so a job
        # that cannot be given a safe pair of paths must not run at all.
        try:
            log_path = self._log_path_for(job)
        except Exception as exc:
            self._force_error(job, f"cannot write this job's log: {exc}")
            return
        upload_path = self._resolved_upload(job)

        try:
            if upload_path is None:
                raise RuntimeError(
                    f"upload file missing, or not a regular file under "
                    f"{self.uploads_dir.name}/: {job.upload}"
                )
            rc = self._runner(upload_path, self.out_dir, job.title, job.target, log_path)
        except Exception as exc:  # runner itself blew up (not the subprocess exit code)
            rc = 1
            try:
                with _open_in_logs_dir(
                    log_path, expected_logs_dir=self._real_logs_dir(), mode="ab"
                ) as f:
                    f.write(f"\n[bunri-web] runner raised: {exc!r}\n".encode())
            except (OSError, ValueError) as log_exc:
                # Reporting a failure must not itself become one: the job is
                # already failing, and the error tail below will just say the
                # log is unavailable.
                _warn(f"[bunri-web] job {job.id}: could not write to its log: {log_exc}")

        package_rel = _derived_package(job.title, job.target)
        succeeded = rc == 0 and (self.out_dir / package_rel).exists()

        with self._lock:
            if not succeeded and self._stopping.is_set():
                # A shutdown killed this job's subprocess mid-run (see
                # shutdown()): that's not a genuine failure, so don't record
                # one. Reset it to "queued" -- exactly the state
                # _load_and_recover() would put a `running` job into on the
                # next startup -- so it just re-runs then instead of showing
                # the user a permanent error for something the server itself
                # interrupted. (If it *did* succeed -- e.g. it finished right
                # as shutdown began -- fall through to the normal "done"
                # branch below instead: a completed job must stay done.)
                job.status = "queued"
                job.started_at = None
                self._write_job(job)
                return
            job.finished_at = _now_iso()
            if succeeded:
                job.status = "done"
                job.package = package_rel
                job.error = None
            else:
                job.status = "error"
                job.error = _tail(log_path, 8, expected_logs_dir=self._real_logs_dir())
            self._write_job(job)

    def _run_pocket_job(self, job: Job) -> None:
        sync_lock = self._pocket_locks.get(job.id)
        try:
            if sync_lock is None:
                try:
                    sync_lock = SyncLock(self.out_dir).acquire()
                except SyncLockBusy:
                    # A recovered job can reach the worker before the external
                    # operation that held the lock at startup has finished.
                    # Keep it recoverable and retry at a bounded cadence.
                    with self._lock:
                        job.status = "queued"
                        job.started_at = None
                        job.finished_at = None
                        self._write_job(job)
                    if not self._stopping.wait(0.2):
                        self._queue.put(job.id)
                    return
                self._pocket_locks[job.id] = sync_lock
            if job.kind == "pocket_delete":
                assert (
                    job.pocket_song_id is not None
                    and job.pocket_digest is not None
                    and job.pocket_connection_fingerprint is not None
                )
                safe_name = job.pocket_safe_name
                remote_delete_was_confirmed = (
                    isinstance(job.result, dict)
                    and job.result.get("pocket_deleted") is True
                )
                if remote_delete_was_confirmed and safe_name is not None:
                    package_dir = self.out_dir / safe_name
                    sidecar = package_dir / ".bunri-package.json"
                    if package_dir.is_symlink() or sidecar.is_symlink():
                        raise PocketServiceError(
                            "選択した曲の identity が変更されました。", kind="conflict"
                        )
                    if not package_dir.exists() or not sidecar.exists():
                        # The remote 204 was saved before local deletion began.
                        # A missing package or sidecar is therefore progress
                        # from that deletion, not evidence that an unverified
                        # target may be sent to Pocket.  Keep reissuing the
                        # idempotent DELETE, then let delete_song remove the
                        # remaining job records and artifacts.
                        safe_name = None
                    else:
                        try:
                            metadata = read_package_metadata_for_directory(sidecar, safe_name)
                        except (OSError, ValueError) as exc:
                            raise PocketServiceError(
                                "選択した曲の identity が変更されました。", kind="conflict"
                            ) from exc
                        source = metadata.source
                        if (
                            source.digest != job.pocket_digest
                            or source.cache_key != job.pocket_song_id
                        ):
                            raise PocketServiceError(
                                "選択した曲の identity が変更されました。", kind="conflict"
                            )
                        # Once the saved 204 and sidecar identity agree, asset
                        # completeness is no longer a precondition: missing
                        # audio can itself be progress from interrupted local
                        # cleanup. The idempotent remote DELETE is still sent.
                        safe_name = None
                target = DeleteTargetIdentity(
                    song_id=job.pocket_song_id,
                    digest=job.pocket_digest,
                    safe_name=safe_name,
                )
                delete_track(
                    self.out_dir,
                    target,
                    lock=sync_lock,
                    expected_connection_fingerprint=job.pocket_connection_fingerprint,
                )
                job.result = {"pocket_deleted": True, "local_deleted": False}
                with self._lock:
                    self._write_job(job)
                try:
                    self.delete_song(
                        song_id(job.pocket_digest),
                        exclude_pocket_job_id=job.id,
                        saved_digest=job.pocket_digest,
                        saved_package_name=job.pocket_safe_name,
                    )
                except SongNotFoundError:
                    # A crash after local deletion but before the completed
                    # result was saved is an idempotent success on recovery.
                    pass
                except Exception:
                    with self._lock:
                        job.status = "error"
                        job.error = "Bunri Pocket からは削除済みですが、ローカルデータを削除できませんでした。ローカル削除を再実行してください。"
                        job.finished_at = _now_iso()
                        self._write_job(job)
                    return
                job.result = {"pocket_deleted": True, "local_deleted": True}
                failed = False
            elif job.kind == "pocket_single":
                assert (
                    job.pocket_song_id is not None
                    and job.pocket_digest is not None
                    and job.pocket_connection_fingerprint is not None
                )
                result = sync_one(
                    self.out_dir,
                    job.pocket_song_id,
                    resolution="song_id",
                    expected_digest=job.pocket_digest,
                    include_original=True,
                    lock=sync_lock,
                    expected_connection_fingerprint=job.pocket_connection_fingerprint,
                )
                job.result = asdict(result)
                failed = False
            else:
                assert job.pocket_connection_fingerprint is not None
                def update_progress(batch, current: str | None) -> None:
                    with self._lock:
                        job.progress = _pocket_batch_progress(batch, current)
                        self._write_job(job)

                batch = sync_all(
                    self.out_dir,
                    include_original=True,
                    lock=sync_lock,
                    progress=update_progress,
                    expected_connection_fingerprint=job.pocket_connection_fingerprint,
                )
                update_progress(batch, None)
                job.result = _pocket_batch_result(batch)
                failed = batch.failed > 0
                if failed:
                    job.error = next(
                        (item.error for item in batch.items if item.status == "error"),
                        "Pocket の同期に失敗しました。",
                    )
            with self._lock:
                job.status = "error" if failed else "done"
                job.finished_at = _now_iso()
                if not failed:
                    job.error = None
                self._write_job(job)
        except Exception as exc:
            with self._lock:
                if (
                    job.kind == "pocket_all"
                    and isinstance(exc, PocketServiceError)
                    and exc.kind == "local"
                ):
                    legacy = _limited_pocket_names(exc.legacy)
                    legacy_count = len(exc.legacy)
                    job.progress = {
                        **(job.progress or {}),
                        "legacy_count": legacy_count,
                        "legacy": legacy,
                    }
                    job.result = {
                        "total": 0,
                        "completed": 0,
                        "failed": 0,
                        "pending": 0,
                        "legacy_count": legacy_count,
                        "legacy": legacy,
                    }
                if self._stopping.is_set():
                    job.status = "queued"
                    job.started_at = None
                else:
                    job.status = "error"
                    if job.kind == "pocket_delete":
                        uncertain = (
                            isinstance(exc, PocketHTTPError) and exc.status == 503
                        ) or (
                            isinstance(exc, PocketServiceError)
                            and exc.kind == "delete_unknown"
                        )
                        if uncertain:
                            job.error = (
                                "Bunri Pocket からの削除を確認できませんでした。ローカルデータは削除していません。"
                                "同じ操作を再実行できます。"
                            )
                        else:
                            job.error = safe_delete_error(exc)
                    else:
                        job.error = safe_error(exc)
                    job.finished_at = _now_iso()
                self._write_job(job)
        finally:
            held = self._pocket_locks.pop(job.id, None)
            if held is not None:
                held.release()


def _storable(text: str) -> str:
    """`text` reduced to something `_validate_job_record` will accept back.

    Two transformations, both for the same reason -- a value that can be
    held in memory but not read back off disk turns a job into one that
    quietly disappears on the next start:

    * Characters that won't survive a UTF-8 encode become "?" (the codec's
      substitute when *encoding*). Lone surrogates are the case in practice:
      they decode out of JSON, and out of some upstream byte handling, into
      a perfectly ordinary str that Python then refuses to encode.
    * NUL bytes are dropped. They're legal in a str and in JSON and nowhere
      else here -- a path containing one raises from every filesystem call,
      and a title containing one can't become a folder name.

    This is deliberately the exact inverse of what the validator rejects:
    normalizing on the way in is what lets "anything we write, we can read"
    be a property rather than a hope.
    """
    return text.encode("utf-8", errors="replace").decode("utf-8").replace("\x00", "")


def _clamp_error(text: str) -> str:
    """`text`, shortened from the front to at most MAX_ERROR_CHARS. The tail
    is what matters in a failure message (the error is at the end), so it is
    the beginning that gets dropped, with a note in its place."""
    if len(text) <= MAX_ERROR_CHARS:
        return text
    return _TRUNCATION_NOTE + text[-(MAX_ERROR_CHARS - len(_TRUNCATION_NOTE)):]


def _tail(log_path: Path, n: int, *, expected_logs_dir: Path) -> str:
    """Last `n` lines of a log, for a failed job's error message.

    Only the final LOG_TAIL_READ_BYTES are read, and the result is clamped to
    MAX_ERROR_CHARS. Both bounds matter: without them a runner emitting one
    enormous line pulled its entire log into memory here and from there into
    `job.error`, producing a job record too big for the loader to accept --
    see the constants at the top of this module.
    """
    try:
        with _open_in_logs_dir(log_path, expected_logs_dir=expected_logs_dir, mode="rb") as f:
            size = f.seek(0, os.SEEK_END)
            start = max(0, size - LOG_TAIL_READ_BYTES)
            f.seek(start)
            raw = f.read()
    except OSError:
        return "(log file unavailable)"

    # errors="replace" as before, and doubly needed now: starting from a byte
    # offset can land in the middle of a multi-byte character.
    text = raw.decode("utf-8", errors="replace")
    if start > 0:
        first_break = text.find("\n")
        if first_break != -1:
            # Whatever precedes it is a fragment of a line we never saw the
            # start of, so it isn't one of the last `n` lines.
            text = text[first_break + 1:]
        # else: the window holds no line break at all -- one gigantic line,
        # exactly the case the byte cap exists for. Keep the fragment; it's
        # the only content there is, and the clamp below still bounds it.

    lines = text.splitlines()
    if not lines:
        return "(empty log)"
    return _clamp_error("\n".join(lines[-n:]))
