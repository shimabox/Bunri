"""Commands for connecting and managing a Bunri Pocket."""

from __future__ import annotations

import contextlib
import re
import shlex
import sys
from pathlib import Path
from typing import Iterable, Iterator, Literal, Optional

import typer
from rich.console import Console
from rich.text import Text

from bunri.pocket.config import PocketConfig, connection_fingerprint, read_config, save_config, validate_base_url, validate_capabilities, validate_token
from bunri.pocket.deploy import flow, messages
from bunri.pocket.deploy.bundle import is_valid_name
from bunri.pocket.deploy.messages import DeployError
from bunri.pocket.deploy.setup_client import KdfParameters
from bunri.pocket.deploy.wrangler import ACCOUNT_ID, LoginGuidance
from bunri.pocket.http import PocketHTTPClient
from bunri.pocket.lock import SyncLock, SyncLockBusy
from bunri.pocket.password import (
    PasswordResetError,
    check_password_reset_support,
    derive_key,
    outcome_messages,
    reset_with_password,
    safe_probe_error,
    validate_new_password,
)
from bunri.pocket.service import (
    DeleteTargetIdentity,
    PocketServiceError,
    delete_track,
    list_library_tracks,
    resolve_delete_target,
    safe_delete_error,
    safe_error,
    sync_all,
    sync_one,
)

app = typer.Typer(
    add_completion=False,
    rich_markup_mode="rich",
    pretty_exceptions_show_locals=False,
)
console = Console()
err_console = Console(stderr=True)

PAN_SPLIT_UNSUPPORTED_NOTICE = "この Bunri Pocket は L のみ / R のみに未対応です。Bunri Pocket を更新して再同期すると送られます"


def _safe_display(value: str) -> str:
    return re.sub(r"[\x00-\x1f\x7f]", "\ufffd", value)


def _fail(message: str) -> None:
    # The message can quote text from the other side: it is neither read as
    # markup nor allowed to control the terminal. Its own line breaks stay.
    shown = re.sub(r"[\x00-\x09\x0b-\x1f\x7f]", "\ufffd", message)
    console.print(Text.assemble(("error:", "red"), f" {shown}"), markup=False, highlight=False, soft_wrap=True)
    raise typer.Exit(1)


@app.command()
def connect(
    url: str = typer.Argument(..., metavar="URL"),
    output: Path = typer.Option(Path("out"), "--output", "-o", help="Output directory"),
) -> None:
    # The token is only ever typed at a terminal, never piped in.
    if not _stdin_is_tty():
        _fail("upload token の入力には TTY が必要です。端末から実行するか、Web UI から接続してください。")
    try:
        base_url = validate_base_url(url)
        raw = typer.prompt("Pocket upload token", hide_input=True)
        token = validate_token(raw)
        client = PocketHTTPClient(base_url, token)
        validate_capabilities(client.capabilities())
        # Taken only while saving, so that an installation in progress never
        # has its connection changed underneath it.
        output.mkdir(parents=True, exist_ok=True)
        with SyncLock(output):
            warnings = save_config(output, PocketConfig(base_url, token))
    except SyncLockBusy: _fail(messages.BUSY)
    except (OSError, RuntimeError, ValueError) as exc: _fail(str(exc))
    for warning in warnings: err_console.print(warning, markup=False, highlight=False)
    config_path = output / ".pocket" / "config.json"
    console.print(f"Pocket に接続しました: {base_url}")
    console.print(f"設定: {config_path}")
    console.print("注意: upload token はこのファイルに平文で保存されています。設定は -o ごとに分かれます。")
    console.print(f"接続情報を削除するには {config_path} を削除してください。")


@app.command()
def sync(
    safe_name: Optional[str] = typer.Argument(None, metavar="SAFE_NAME"),
    output: Path = typer.Option(Path("out"), "--output", "-o", help="Output directory"),
    original: bool = typer.Option(True, "--original/--no-original", help="Upload original MP3"),
    all_packages: bool = typer.Option(False, "--all", help="Synchronize every package"),
) -> None:
    out = output
    if (safe_name is None) == (not all_packages):
        _fail("SAFE_NAME と --all のどちらか一方だけを指定してください。")
    try: config = read_config(out)
    except (OSError, ValueError) as exc: _fail(str(exc))
    if config is None:
        _fail("Pocket の接続設定がありません。アップロードは開始していません。\n先に接続してください:\n  bunri pocket connect <Pocket URL> -o " + shlex.quote(str(output)))
    try:
        lock = SyncLock(out).acquire()
    except (OSError, SyncLockBusy) as exc:
        _fail(safe_error(exc))
    try:
        if all_packages:
            batch = sync_all(
                out,
                include_original=original,
                lock=lock,
                expected_connection_fingerprint=connection_fingerprint(config),
            )
            for name in batch.legacy:
                console.print(f"[yellow]再生成が必要:[/yellow] {name}")
            for item in batch.items:
                if item.status == "done":
                    console.print(f"[green]完了:[/green] {item.safe_name}")
                elif item.status == "error":
                    console.print(f"[red]失敗:[/red] {item.safe_name}: {item.error}")
                else:
                    console.print(f"未実行: {item.safe_name}")
            console.print(
                f"集計: 完了={batch.completed} 失敗={batch.failed} "
                f"未実行={batch.pending} 再生成が必要={len(batch.legacy)}"
            )
            if batch.legacy:
                console.print("旧パッケージは元の入力音源から再生成してください。キャッシュが残っていれば分離処理は省略されます。")
            if batch.pan_split_supported is False:
                console.print(PAN_SPLIT_UNSUPPORTED_NOTICE)
            if batch.failed:
                raise typer.Exit(1)
            return
        assert safe_name is not None
        result = sync_one(
            out,
            safe_name,
            resolution="safe_name",
            include_original=original,
            lock=lock,
            expected_connection_fingerprint=connection_fingerprint(config),
        )
    except typer.Exit:
        raise
    except PocketServiceError as exc:
        if all_packages and exc.legacy:
            for name in exc.legacy:
                console.print(f"[yellow]再生成が必要:[/yellow] {name}")
            console.print("旧パッケージは元の入力音源から再生成してください。キャッシュが残っていれば分離処理は省略されます。")
        if exc.kind == "legacy":
            _fail("Pocket 同期情報のない旧パッケージです。元の入力音源から再生成してください。キャッシュが残っていれば分離処理は省略されます。")
        _fail(str(exc))
    except (OSError, RuntimeError, ValueError) as exc:
        _fail(safe_error(exc))
    finally:
        lock.release()
    console.print(f"Pocket 同期が完了しました: {config.base_url}")
    console.print(f"media: uploaded={result.media_uploaded} skipped={result.media_skipped}")
    console.print(f"manifest: updated={result.manifest_updated} skipped={result.manifest_skipped}")
    console.print(f"library: updated={result.library_updated} skipped={result.library_skipped}")
    if not result.pan_split_supported:
        console.print(PAN_SPLIT_UNSUPPORTED_NOTICE)


def _stdin_is_tty() -> bool:
    return bool(getattr(sys.stdin, "isatty", lambda: False)())


@app.command("delete")
def delete_command(
    safe_name: Optional[str] = typer.Argument(None, metavar="SAFE_NAME"),
    song_id: Optional[str] = typer.Option(None, "--song-id", help="Delete this Pocket song ID"),
    select: bool = typer.Option(False, "--select", help="Select from the Pocket library"),
    yes: bool = typer.Option(False, "--yes", "-y", help="Skip the final confirmation"),
    output: Path = typer.Option(Path("out"), "--output", "-o", help="Output directory"),
) -> None:
    """Delete one track from Bunri Pocket."""
    if sum((safe_name is not None, song_id is not None, select)) != 1:
        _fail("SAFE_NAME、--song-id、--select のいずれか1つだけを指定してください。")
    if yes and select:
        _fail("--yes と --select は同時に指定できません。自動化では SAFE_NAME または --song-id を指定してください。")
    try:
        config = read_config(output)
    except (OSError, ValueError):
        _fail("Pocket の接続設定を確認できません。")
    if config is None:
        _fail("Pocket の接続設定がありません。")
    expected_connection_fingerprint = connection_fingerprint(config)

    target: DeleteTargetIdentity
    try:
        if safe_name is not None:
            target = resolve_delete_target(output, safe_name)
        elif song_id is not None:
            if re.fullmatch(r"[0-9a-f]{12}", song_id) is None:
                _fail("song ID は小文字16進12桁で指定してください。")
            target = DeleteTargetIdentity(song_id=song_id)
        else:
            if not _stdin_is_tty():
                _fail("対話選択には TTY が必要です。--song-id または SAFE_NAME を指定してください。")
            # Use the same immutable connection identity captured before the
            # selection UI, then verify it again immediately before deletion.
            tracks = list_library_tracks(
                output,
                client=PocketHTTPClient(config.base_url, config.token),
            )
            if not tracks:
                console.print("Bunri Pocket に削除できる曲はありません。")
                return
            console.print("Bunri Pocket から削除する曲を選択してください。")
            for index, track in enumerate(tracks, 1):
                console.print(
                    f"  {index}. {_safe_display(track.title)} — {track.song_id}",
                    markup=False,
                    highlight=False,
                )
            choice = typer.prompt("番号", type=int)
            if choice < 1 or choice > len(tracks):
                _fail("選択した番号が範囲外です。")
            selected = tracks[choice - 1]
            target = DeleteTargetIdentity(song_id=selected.song_id, title=selected.title)
    except typer.Exit:
        raise
    except (PocketServiceError, OSError, RuntimeError, ValueError) as exc:
        message = safe_delete_error(exc)
        if safe_name is not None:
            message += " --song-id または --select で対象を指定できます。"
        _fail(message)

    console.print("Bunri Pocket から次の曲を削除します。")
    if target.title:
        console.print(
            f"  曲名: {_safe_display(target.title)}",
            markup=False,
            highlight=False,
        )
    if target.safe_name:
        console.print(
            f"  safe name: {_safe_display(target.safe_name)}",
            markup=False,
            highlight=False,
        )
    console.print(f"  song ID: {target.song_id}")
    if not yes:
        if not _stdin_is_tty():
            _fail("確認入力には TTY が必要です。自動化では --yes を指定してください。")
        if not typer.confirm("この操作を続けますか？", default=False):
            console.print("削除を取り消しました。")
            return

    try:
        mutation_lock = SyncLock(output).acquire()
    except (OSError, SyncLockBusy) as exc:
        _fail(safe_delete_error(exc))
    try:
        result = delete_track(
            output,
            target,
            lock=mutation_lock,
            expected_connection_fingerprint=expected_connection_fingerprint,
        )
    except (PocketServiceError, OSError, RuntimeError, ValueError) as exc:
        _fail(safe_delete_error(exc))
    finally:
        mutation_lock.release()
    console.print(f"Bunri Pocket から削除しました: {result.song_id}")


@app.command("reset-password")
def reset_password_command(
    yes: bool = typer.Option(False, "--yes", "-y", help="Skip the final confirmation"),
    output: Path = typer.Option(Path("out"), "--output", "-o", help="Output directory"),
) -> None:
    """Decide a new viewing password for Bunri Pocket."""
    try:
        config = read_config(output)
    except (OSError, ValueError):
        _fail("Pocket の接続設定を確認できません。")
    if config is None:
        _fail("Pocket の接続設定がありません。")
    # The password is only ever typed at a terminal; --yes skips the
    # confirmation, not this.
    if not _stdin_is_tty():
        _fail("閲覧パスワードの入力には TTY が必要です。端末から実行するか、Web UI から再設定してください。")

    # Asked first so an invalid token or an older Pocket is reported before
    # the password is typed.
    client = PocketHTTPClient(config.base_url, config.token)
    try:
        check_password_reset_support(client.capabilities())
    except (PasswordResetError, OSError, RuntimeError, ValueError) as exc:
        _fail(safe_probe_error(exc))

    console.print("Bunri Pocket の閲覧パスワードを決め直します。")
    console.print(
        f"  接続先: {_safe_display(config.base_url)}",
        markup=False,
        highlight=False,
    )
    console.print("  成功すると、Bunri Pocket にログインしていたすべての端末がログアウトされます。")
    console.print("  曲と upload token はそのままです。")
    # Confirmed before the password is typed, so declining leaves no secret
    # in memory.
    if not yes and not typer.confirm("この操作を続けますか？", default=False):
        console.print("閲覧パスワードの再設定を取り消しました。")
        return

    password = typer.prompt("新しい閲覧パスワード", hide_input=True)
    confirmation = typer.prompt("新しい閲覧パスワード(確認)", hide_input=True)
    matched = password == confirmation
    del confirmation
    if not matched:
        del password
        _fail("2 回の入力が一致しません。閲覧パスワードは変わっていません。")

    def announce_confirmation() -> None:
        console.print("Bunri Pocket からの応答を確認できませんでした。Bunri Pocket に結果を問い合わせています…")

    try:
        outcome = reset_with_password(client, password, on_confirm=announce_confirmation)
    except PasswordResetError as exc:
        _fail(str(exc))
    finally:
        del password
    for line in outcome_messages(outcome):
        console.print(line, markup=False, highlight=False)
    if outcome.state != "completed":
        raise typer.Exit(1)


# -- installing a Pocket ---------------------------------------------------


class _TerminalUI:
    """Shows an installation in the terminal and asks its questions there."""

    @property
    def interactive(self) -> bool:
        return _stdin_is_tty()

    def say(self, message: str) -> None:
        # soft_wrap keeps long URLs in one piece.
        console.print(message, markup=False, highlight=False, soft_wrap=True)

    def show_login(self, guidance: LoginGuidance) -> None:
        if guidance.url is None or guidance.code is None:
            for line in guidance.lines:
                self.say(line)
        else:
            self.say("ブラウザで次の URL を開き、コードを入力して、許可してください。")
            self.say(f"  URL: {guidance.url}")
            self.say(f"  コード: {guidance.code}")
        self.say("制限時間は 5 分です。許可されるまで待っています…")

    def confirm(self, question: str) -> bool:
        return typer.confirm(question, default=False)


class _PasswordCredential:
    """A viewing password typed at the terminal, kept until `discard`."""

    def __init__(self) -> None:
        self._password: str | None = None

    def prepare(self, purpose: Literal["new", "current"]) -> None:
        self._password = None
        if not _stdin_is_tty():
            raise DeployError("tty", messages.TTY_REQUIRED)
        if purpose == "current":
            password = typer.prompt("閲覧パスワード", hide_input=True)
        else:
            console.print("閲覧パスワードを決めてください(12 文字以上)。Bunri は保存しません。", markup=False, highlight=False)
            password = typer.prompt("閲覧パスワード", hide_input=True)
            if password != typer.prompt("閲覧パスワード(確認)", hide_input=True):
                raise DeployError("password", "2 回の入力が一致しません。何も変えていません。もう一度実行してください。")
        try:
            validate_new_password(password)
        except PasswordResetError as exc:
            raise DeployError("password", str(exc)) from None
        self._password = password

    def derive(self, parameters: KdfParameters) -> bytes:
        assert self._password is not None
        return derive_key(validate_new_password(self._password), parameters.salt)

    def secrets(self) -> Iterable[str]:
        return () if self._password is None else (self._password,)

    def discard(self) -> None:
        self._password = None


@contextlib.contextmanager
def _reporting_failures() -> Iterator[None]:
    """Turn every way of stopping into a fixed message and an exit code."""
    try:
        yield
    except flow.Interrupted as exc:
        with contextlib.suppress(OSError):
            console.print("中断しました。", markup=False, highlight=False)
        raise typer.Exit(exc.exit_code) from None
    except DeployError as exc:
        console.print("[red]error:[/red]", end=" ")
        console.print(str(exc), markup=False, highlight=False, soft_wrap=True)
        raise typer.Exit(1) from None
    except (OSError, ValueError, PasswordResetError) as exc:
        # Unforeseen: the exception's own text could name a host or a path.
        _fail(f"予期しない理由で止まりました({type(exc).__name__})。もう一度実行してください。")


def _check_values(
    *, name: str | None = None, account_id: str | None = None, bundle: Path | None = None
) -> None:
    """Refuse a value that cannot be used, as a wrong argument (exit code 2).

    Called once whatever a killed run left behind has been removed. Checked
    by the options themselves, a wrong value would end the command before
    that, and the login would stay.
    """

    def refuse(option: str, message: str) -> None:
        raise typer.BadParameter(message, param_hint=f"'{option}'")

    if name is not None and not is_valid_name(name):
        refuse("--name", "小文字の英数字とハイフンで、3〜63 文字にしてください(先頭と末尾は英数字)。")
    if account_id is not None and ACCOUNT_ID.fullmatch(account_id) is None:
        refuse("--account-id", "Cloudflare のアカウント ID は、小文字の 16 進 32 桁です。")
    if bundle is not None and not bundle.is_dir():
        reason = "指定されたものは、ディレクトリではありません" if bundle.exists() else "指定されたディレクトリがありません"
        refuse("--bundle", f"{reason}: {_safe_display(str(bundle))}")


_BUNDLE_OPTION = typer.Option(None, "--bundle", hidden=True, metavar="DIR")


@app.command("deploy")
def deploy_command(
    output: Path = typer.Option(Path("out"), "--output", "-o", help="Output directory"),
    name: Optional[str] = typer.Option(
        None,
        "--name",
        show_default="bunri-pocket",
        help="Name of the Worker and the R2 bucket",
    ),
    account_id: Optional[str] = typer.Option(None, "--account-id", help="Cloudflare account to install into"),
    yes: bool = typer.Option(False, "--yes", help="Skip the first confirmation"),
    bundle: Optional[Path] = _BUNDLE_OPTION,
) -> None:
    """(試験的) Install Bunri Pocket into your own Cloudflare account."""
    ui = _TerminalUI()
    with _reporting_failures():
        # A login left by a killed run goes before anything here can refuse.
        flow.clean_up_first(output, ui)
        _check_values(name=name, account_id=account_id, bundle=bundle)
        # Then: without a bundle, a terminal would not help either.
        flow.require_bundle(bundle)
        if not _stdin_is_tty():
            raise DeployError("tty", messages.TTY_REQUIRED)
        result = flow.install(
            output,
            ui,
            _PasswordCredential(),
            name=name,
            account_id=account_id,
            assume_yes=yes,
            bundle_dir=bundle,
        )
    if result.already:
        ui.say(f"設置済みです: {result.url}")
        return
    ui.say(f"Bunri Pocket を設置しました: {result.url}")
    ui.say(f"設定: {output / '.pocket' / 'config.json'}(upload token は、このファイルに平文で保存されています)")
    sync = messages.command("sync --all", output)
    ui.say(f"次の操作: `{sync}` で曲を送れます。ブラウザで上の URL を開き、閲覧パスワードで入ってください。")
    ui.say(f"注意: {output / '.pocket'} を消すと設置の記録も消え、Bunri からは更新できなくなります。")


@app.command("update")
def update_command(
    output: Path = typer.Option(Path("out"), "--output", "-o", help="Output directory"),
    yes: bool = typer.Option(False, "--yes", help="Skip the first confirmation"),
    bundle: Optional[Path] = _BUNDLE_OPTION,
) -> None:
    """(試験的) Update the Bunri Pocket that Bunri installed."""
    ui = _TerminalUI()
    with _reporting_failures():
        # As for `deploy`: a leftover login goes before a value is refused.
        flow.clean_up_first(output, ui)
        _check_values(bundle=bundle)
        result = flow.update(output, ui, assume_yes=yes, bundle_dir=bundle)
    if result.already:
        ui.say(f"最新です: Bunri Pocket {result.version}")
    else:
        ui.say(f"Bunri Pocket を {result.version} に更新しました。")


@app.command("deploy-status")
def deploy_status_command(
    output: Path = typer.Option(Path("out"), "--output", "-o", help="Output directory"),
) -> None:
    """(試験的) Show the installed Bunri Pocket and clean up a leftover login."""
    with _reporting_failures():
        flow.show_status(output, _TerminalUI())
