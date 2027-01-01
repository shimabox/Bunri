"""Fixed wording for setting up and updating a Bunri Pocket.

Everything a user reads is built here from fixed text plus values that are
safe to show (names, versions, the Pocket's URL, the output directory the
user chose). An exception's own text is
never repeated: it can name hosts, paths or, in the worst case, a secret.
"""

from __future__ import annotations

import re
import shlex


class DeployError(RuntimeError):
    """Stopped with a message that is safe to show as it is.

    `kind` is a short stable identifier, for callers that react to one
    particular reason.
    """

    def __init__(self, kind: str, message: str) -> None:
        super().__init__(message)
        self.kind = kind


def plain(value: object, limit: int = 200) -> str:
    """One displayable line out of a value that came from outside."""
    text = re.sub(r"[\x00-\x1f\x7f-\x9f\u2028\u2029\u202a-\u202e\u2066-\u2069]", "\ufffd", str(value))
    return text if len(text) <= limit else text[:limit] + "…"


def command(name: str, out: object) -> str:
    """A command to type, for the output directory in use.

    Typed without `-o`, it would look at the default directory instead.
    """
    return f"bunri pocket {name} -o {shlex.quote(str(out))}"


RETRY = "もう一度実行してください。"

NO_BUNDLE = "この Bunri には Bunri Pocket の一式が入っていません。"
BUSY = "Bunri Pocket への別の操作が実行中です。"
CHILD_RUNNING = "前回のログイン処理がまだ動いています。5 分ほど待ってから、もう一度実行してください。"
LEFTOVER_FOUND = "前回の作業が途中で終わり、ログイン情報が残っていました。許可の取り消しを試してから、消します。"
# wrangler does not say whether Cloudflare accepted the revocation, so the
# message claims no more than that it was asked for.
LOGIN_REMOVED = "Cloudflare に許可の取り消しを依頼し、このパソコンのログイン情報を消しました。"
NO_LOGIN_LEFT = "このパソコンに、Cloudflare のログイン情報は残っていません。"
LOGOUT_UNCONFIRMED = (
    "ログイン情報は、このパソコンからは消しましたが、Cloudflare 側の取り消しは確かめられませんでした。"
    "気になる場合は、Cloudflare の画面で Wrangler の許可を取り消してください。"
)
CONNECTION_NOT_REMOVED = (
    "接続設定の書きかけのファイル(upload token を含みます)を消せませんでした。"
    "次のディレクトリの下の、.config.tmp- で始まるファイルを削除してください: "
)
LOGIN_NOT_REMOVED = "ログイン情報を消せませんでした。次のディレクトリを削除してください: "
WORK_NOT_REMOVED = "作業用のファイルを消せませんでした。次のディレクトリを削除してください: "
# The work itself is done and recorded; what is left is named below these.
INSTALLED_NOT_CLEAN = "Bunri Pocket と連携できましたが、片付けが終わっていません。"
UPDATED_NOT_CLEAN = "Bunri Pocket の更新は終わりましたが、片付けが終わっていません。"


def after_removing(out: object) -> str:
    return f"削除した後に `{command('deploy-status', out)}` を実行すると、今の状態を確かめられます。"


def no_record(out: object) -> str:
    return (
        "この出力先には、Bunri から設定した Bunri Pocket の記録がありません。"
        f"Cloudflare に Bunri Pocket を設定するには `{command('deploy', out)}` を実行してください。"
    )


TTY_REQUIRED = "連携には端末が必要です(閲覧パスワードの入力のため)。"
UPDATE_TTY_REQUIRED = "確認入力には端末が必要です。自動化では --yes を指定してください。"
CONFIRM_TTY_REQUIRED = "確認が必要ですが、端末ではないため止めました。端末から、もう一度実行してください。"

INSTALL_QUESTION = "連携を始めますか？"
UPDATE_QUESTION = "更新を始めますか？"
INSTALL_DECLINED = "連携を取り消しました。何も変えていません。"
UPDATE_DECLINED = "更新を取り消しました。何も変えていません。"

INSTALL_INTRO = """\
Bunri Pocket を、あなたの Cloudflare アカウントに設定して、連携します。

- 必要なもの: Cloudflare のアカウントと、R2(ファイルの保存場所)の有効化。R2 を有効にするには、支払い方法の登録が必要です。
- 料金: Cloudflare からあなたに請求されます。R2 は毎月 10 GB までの保存が無料で、Workers の無料プランは 1 日 10 万回までのアクセスが無料です。無料枠は、同じアカウントのほかの用途と共通です。
- 上限はありません: R2 には、使いすぎを自動で止める仕組みがありません。10 GB を超えた分は、保存した量に応じて料金がかかります。
- Bunri に許可する権限: アカウントとユーザーの情報の読み取りと、Workers の変更です。この権限は Bunri Pocket だけに限定できず、同じアカウントのほかの Workers や R2 も変更できます。Bunri が操作するのは Bunri Pocket の分だけです。
- ログイン情報: 連携や更新の処理中だけ、このパソコンの中に保存します。終わったら消すので、更新のたびに Cloudflare での許可が必要です。
- やめるとき: Bunri をやめても、Cloudflare に設定した Bunri Pocket と曲のデータは残ります。不要なら Cloudflare の画面で削除してください。"""

PRICING = """\
- 料金の詳細: R2 https://developers.cloudflare.com/r2/pricing/ と Workers https://developers.cloudflare.com/workers/platform/pricing/ を見てください。"""


def forced_stop(out: object) -> str:
    return f"- 強制終了した後: `{command('deploy-status', out)}` を実行すると、残ったログイン情報を消せます。"


def install_intro(name: str, node_minimum: str, out: object) -> str:
    return "\n".join(
        [
            INSTALL_INTRO,
            f"- 作るもの: Worker「{name}」と、R2 バケット「{name}」。",
            f"- Node.js {node_minimum} 以上が必要です。",
            "- 初回だけ、連携に使う wrangler を npm の registry(registry.npmjs.org)から取得します"
            "(ダウンロード 約 65 MB、展開後 約 240 MB)。",
            PRICING,
            forced_stop(out),
        ]
    )


def update_intro(name: str, current: str, target: str, out: object) -> str:
    return "\n".join(
        [
            f"Bunri Pocket「{name}」を {current} から {target} へ更新します。",
            "",
            "- 曲のデータ、閲覧パスワード、接続設定は変わりません。",
            "- Bunri に許可する権限は、アカウントとユーザーの情報の読み取りと、Workers の変更です。"
            "同じアカウントのほかの Workers や R2 も変更できる権限ですが、Bunri が操作するのは Bunri Pocket の分だけです。",
            "- ログイン情報は、更新の間だけ、このパソコンの中に保存し、終わったら消します。Cloudflare での許可が必要です。",
            "- 独自ドメインと workers.dev の設定を Cloudflare の画面で変えたかどうかは、バージョンの比較では分かりません。",
            forced_stop(out),
        ]
    )


TOOLS_DOWNLOAD = (
    "連携に使う wrangler を取得します(初回だけ。ダウンロード 約 65 MB、展開後 約 240 MB)。"
    "数分かかることがあります。"
)

CREATED_ELSEWHERE_QUESTION = (
    "前回の作業が途中で止まり、この名前の{resource}「{name}」を Bunri が作ったか確かめられません。"
    "ほかで作った覚えが無ければ続けられます。続けますか"
)
RECOVERY_B_QUESTION = (
    "閲覧パスワードなどの認証設定だけを消して、初回設定をやり直しますか"
    "(曲のデータは消しません。ほかで使っているログインと接続は使えなくなります)"
)
R2_HINT = "R2 と workers.dev が有効か確かめてから、もう一度実行してください。"


def connection_question(url: str, name: str) -> str:
    return f"接続先({plain(url)})が、Bunri から設定した Bunri Pocket の URL と違います。{name} に割り当てた独自ドメインですか"


def external_change(source: str | None, trigger: str | None, pending: bool) -> str:
    lines = ["Bunri の外で変更されています。更新すると上書きされます。"]
    details = [
        f"{label}: {value}" for label, value in (("変更元", source), ("操作の種類", trigger)) if value is not None
    ]
    if details:
        lines.append("(" + "、".join(details) + ")")
    if pending:
        lines.append("前回の更新が途中で終わったための違いかもしれません。")
    return "\n".join(lines)


EXTERNAL_CHANGE_QUESTION = "上書きして更新しますか？"
