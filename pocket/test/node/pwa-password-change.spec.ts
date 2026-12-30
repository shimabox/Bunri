import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { ApiClient, ApiError } from "../../public/api.js";
import { decodeBase64Url } from "../../public/crypto.js";
import { errorMessage } from "../../public/errors.js";
import {
  changePasswordWithPasswords,
  passwordChangeErrorMessage,
  passwordChangeFocusField,
  PasswordChangeInputError,
} from "../../public/password-change.js";

const currentPassword = "bunri-pocket-test-passphrase";
const newPassword = "bunri-pocket-reset-passphrase";
const currentDerivedKey = "amWJtD1HdCn6v6NI81RE6WC_ysbPDCbdF5mMBCbC-Ts";
const newDerivedKey = "ZDdrEqwT6KETy2izxW2uK25FVChkKDdx38yVDdttiOI";
const newSalt = "EBESExQVFhcYGRobHB0eHw";
const kdf = { name: "PBKDF2-HMAC-SHA256" as const, iterations: 600000 as const, salt: "AAECAwQFBgcICQoLDA0ODw", dk_len: 32 as const };
const newSaltBytes = () => Uint8Array.from({ length: 16 }, (_, index) => 16 + index);

type Kdf = { name: string; iterations: number; salt: string; dk_len: number };
type Change = { currentDerivedKey: string; kdf: Kdf; derivedKey: string };

function fakeApi(served: Kdf = kdf) {
  const changes: Change[] = [];
  let paramsFetches = 0;
  return {
    changes,
    get paramsFetches() { return paramsFetches; },
    authParams: async () => { paramsFetches += 1; return { kdf: served }; },
    changePassword: async (change: Change) => { changes.push(change); },
  };
}

describe("PWA password change", () => {
  it("posts exactly the three keys to the change endpoint with same-origin credentials", async () => {
    const requests: Array<{ path: string; init: RequestInit }> = [];
    const api = new ApiClient({ fetch: async (path, init) => {
      requests.push({ path: String(path), init: init ?? {} });
      return new Response(null, { status: 204 });
    } });
    const sent = { ...kdf, salt: newSalt };
    await expect(api.changePassword({ currentDerivedKey, kdf: sent, derivedKey: newDerivedKey })).resolves.toBeUndefined();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ path: "/api/v1/password/change", init: { method: "POST", credentials: "same-origin" } });
    expect(requests[0]!.init.headers).toMatchObject({ "Content-Type": "application/json" });
    const body = JSON.parse(String(requests[0]!.init.body));
    expect(Object.keys(body).sort()).toEqual(["current_derived_key", "derived_key", "kdf"]);
    expect(body).toEqual({ current_derived_key: currentDerivedKey, kdf: sent, derived_key: newDerivedKey });
  });

  it("keeps a wrong current password apart from session expiration", async () => {
    let unauthorized = 0;
    const respond = (code: string) => new ApiClient({
      onUnauthorized: () => { unauthorized += 1; },
      fetch: async () => new Response(JSON.stringify({ error: { code } }), { status: 401, headers: { "Content-Type": "application/json" } }),
    });
    const change = { currentDerivedKey, kdf: { ...kdf, salt: newSalt }, derivedKey: newDerivedKey };
    await expect(respond("INVALID_CREDENTIALS").changePassword(change)).rejects.toMatchObject({ status: 401, code: "INVALID_CREDENTIALS" });
    expect(unauthorized).toBe(0);
    await expect(respond("UNAUTHENTICATED").changePassword(change)).rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    expect(unauthorized).toBe(1);
  });

  it("checks the four inputs in order before fetching parameters or deriving", async () => {
    const cases: Array<[string, string, string, string]> = [
      ["CURRENT_PASSWORD_REQUIRED", "", "short", "different"],
      ["PASSWORD_TOO_SHORT", currentPassword, "eleven-char", "different"],
      ["PASSWORD_TOO_SHORT", currentPassword, "😀😀😀😀😀😀", "😀😀😀😀😀😀"],
      ["PASSWORD_MISMATCH", currentPassword, currentPassword, `${currentPassword}x`],
      ["PASSWORD_UNCHANGED", currentPassword, currentPassword, currentPassword],
    ];
    for (const [code, current, next, confirmation] of cases) {
      const api = fakeApi();
      let derived = false;
      await expect(changePasswordWithPasswords({
        currentPassword: current,
        newPassword: next,
        confirmation,
        api,
        derive: async () => { derived = true; return { derivedKey: newDerivedKey, elapsedMs: 0 }; },
      })).rejects.toEqual(new PasswordChangeInputError(code as PasswordChangeInputError["code"]));
      expect(derived, code).toBe(false);
      expect(api.paramsFetches, code).toBe(0);
      expect(api.changes, code).toEqual([]);
    }
  });

  it("accepts a new password of twelve Unicode code points", async () => {
    const api = fakeApi();
    const emoji = "😀".repeat(12);
    await changePasswordWithPasswords({
      currentPassword,
      newPassword: emoji,
      confirmation: emoji,
      api,
      derive: async () => ({ derivedKey: newDerivedKey, elapsedMs: 0 }),
    });
    expect(api.changes).toHaveLength(1);
  });

  it("derives the current password with the salt in effect and the new password with a fresh 16-byte salt", async () => {
    const api = fakeApi({ ...kdf, future_kdf_field: "ignored" } as typeof kdf);
    const derivations: Array<{ password: string; salt: string }> = [];
    await changePasswordWithPasswords({
      currentPassword,
      newPassword,
      confirmation: newPassword,
      api,
      derive: async (password, parameters) => {
        derivations.push({ password, salt: parameters.salt });
        return { derivedKey: password === currentPassword ? currentDerivedKey : newDerivedKey, elapsedMs: 1 };
      },
    });
    expect(api.paramsFetches).toBe(1);
    expect(api.changes).toHaveLength(1);
    const change = api.changes[0]!;
    expect(derivations).toEqual([
      { password: currentPassword, salt: kdf.salt },
      { password: newPassword, salt: change.kdf.salt },
    ]);
    expect(change.kdf.salt).not.toBe(kdf.salt);
    expect(decodeBase64Url(change.kdf.salt).byteLength).toBe(16);
    expect(change).toEqual({
      currentDerivedKey,
      kdf: { name: "PBKDF2-HMAC-SHA256", iterations: 600000, salt: change.kdf.salt, dk_len: 32 },
      derivedKey: newDerivedKey,
    });

    const second = fakeApi();
    await changePasswordWithPasswords({
      currentPassword,
      newPassword,
      confirmation: newPassword,
      api: second,
      derive: async () => ({ derivedKey: newDerivedKey, elapsedMs: 1 }),
    });
    expect(second.changes[0]!.kdf.salt).not.toBe(change.kdf.salt);
  });

  it("produces the public test vectors with the browser KDF and an injected salt", async () => {
    const api = fakeApi();
    await changePasswordWithPasswords({ currentPassword, newPassword, confirmation: newPassword, api, randomBytes: newSaltBytes });
    expect(api.changes).toEqual([{ currentDerivedKey, kdf: { ...kdf, salt: newSalt }, derivedKey: newDerivedKey }]);
  });

  it("sends no plaintext password and leaves nothing in the console after a failure", async () => {
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const originals = methods.map((method) => console[method]);
    const logs: unknown[][] = [];
    for (const method of methods) console[method] = (...values: unknown[]) => { logs.push(values); };
    let received = "";
    try {
      await expect(changePasswordWithPasswords({
        currentPassword,
        newPassword,
        confirmation: newPassword,
        api: {
          authParams: async () => ({ kdf }),
          changePassword: async (change) => { received = JSON.stringify(change); throw new ApiError(401, "INVALID_CREDENTIALS"); },
        },
        derive: async (password) => ({ derivedKey: password === currentPassword ? currentDerivedKey : newDerivedKey, elapsedMs: 12 }),
        randomBytes: newSaltBytes,
      })).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    } finally {
      methods.forEach((method, index) => { console[method] = originals[index]!; });
    }
    expect(received).toContain(currentDerivedKey);
    expect(received).toContain(newDerivedKey);
    expect(received).not.toContain(currentPassword);
    expect(received).not.toContain(newPassword);
    for (const secret of [currentPassword, newPassword, currentDerivedKey, newDerivedKey]) expect(JSON.stringify(logs)).not.toContain(secret);
  });

  it("refuses KDF parameters other than the fixed ones without deriving", async () => {
    for (const served of [{ ...kdf, iterations: 600001 }, { ...kdf, name: "PBKDF2-HMAC-SHA512" }, { ...kdf, dk_len: 16 }, { ...kdf, salt: "AAECAwQFBgcICQoLDA0O" }]) {
      const api = fakeApi(served);
      let derived = false;
      await expect(changePasswordWithPasswords({
        currentPassword,
        newPassword,
        confirmation: newPassword,
        api,
        derive: async () => { derived = true; return { derivedKey: newDerivedKey, elapsedMs: 0 }; },
      })).rejects.toThrow("UNSUPPORTED_KDF");
      expect(derived).toBe(false);
      expect(api.changes).toEqual([]);
    }
  });

  it("maps each failure to its message and the field to focus", () => {
    const cases: Array<[unknown, string, "current" | "new"]> = [
      [new PasswordChangeInputError("CURRENT_PASSWORD_REQUIRED"), "今のパスワードを入力してください。", "current"],
      [new PasswordChangeInputError("PASSWORD_TOO_SHORT"), "新しいパスワードは12文字以上にしてください。", "new"],
      [new PasswordChangeInputError("PASSWORD_MISMATCH"), "確認用のパスワードが一致しません。", "new"],
      [new PasswordChangeInputError("PASSWORD_UNCHANGED"), "新しいパスワードが今のパスワードと同じです。", "new"],
      [new ApiError(401, "INVALID_CREDENTIALS"), "今のパスワードが違います。もう一度入力してください。", "current"],
      [new ApiError(429, "LOGIN_THROTTLED", 4), "試行が続いたため一時停止しています。表示された時間の後にもう一度お試しください。", "current"],
      [new ApiError(429, "RATE_LIMITED", 10), "試行が続いたため一時停止しています。表示された時間の後にもう一度お試しください。", "current"],
      [new ApiError(422, "UNSUPPORTED_KDF"), "アプリが古いため変更できません。ページを再読み込みしてください。", "current"],
      [new ApiError(503, "STORAGE_UNAVAILABLE"), "通信できませんでした。接続を確認して再試行してください。", "current"],
      [new ApiError(0, "NETWORK_ERROR"), "通信できませんでした。接続を確認して再試行してください。", "current"],
      [new ApiError(400, "BAD_REQUEST"), "問題が発生しました。時間をおいてもう一度お試しください。", "current"],
      [new Error("private internal detail"), "問題が発生しました。時間をおいてもう一度お試しください。", "current"],
    ];
    for (const [error, message, field] of cases) {
      expect(passwordChangeErrorMessage(error)).toBe(message);
      expect(passwordChangeFocusField(error)).toBe(field);
    }
  });

  it("gives UNSUPPORTED_KDF its own message without changing the other messages", () => {
    expect(errorMessage(new ApiError(422, "UNSUPPORTED_KDF"))).toBe("アプリが古いため変更できません。ページを再読み込みしてください。");
    expect(errorMessage(new ApiError(422, "INVALID_DOCUMENT"))).toBe("Bunri Pocket の文書が破損しているため読み込めません。");
    expect(errorMessage(new ApiError(422, "CONTENT_MISMATCH"))).toBe("Bunri Pocket の文書が破損しているため読み込めません。");
    expect(errorMessage(new ApiError(401, "INVALID_CREDENTIALS"))).toBe("パスワードが違います。もう一度入力してください。");
    expect(errorMessage(new ApiError(409, "UNSUPPORTED_SCHEMA_MAJOR"))).toBe("このデータ形式には対応していません。アプリを更新してください。");
  });

  it("defines the settings card and a dedicated dialog that password managers read as a change", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const actions = html.slice(html.indexOf('class="settings-actions"'), html.indexOf('id="token-result"'));
    expect(actions).toMatch(/id="logout-all-button"[\s\S]*?<h3>閲覧パスワードを変更<\/h3>[\s\S]*?<button id="change-password-button" type="button">パスワードを変更<\/button>[\s\S]*?id="rotate-token-button"/);
    expect(actions).toContain("今のパスワードを確認してから新しいパスワードに置き換えます。ほかの端末はログアウトされます。");

    const dialog = html.slice(html.indexOf('<dialog id="password-change-dialog"'));
    expect(dialog).toContain('<dialog id="password-change-dialog" aria-labelledby="password-change-title">');
    expect(dialog).toContain('<form id="password-change-form" novalidate>');
    expect(dialog).toContain('<input id="current-password" name="current-password" type="password" autocomplete="current-password" required>');
    expect(dialog).toContain('<input id="new-password" name="new-password" type="password" autocomplete="new-password" minlength="12" aria-describedby="password-change-hint" required>');
    expect(dialog).toContain('<input id="new-password-confirmation" name="new-password-confirmation" type="password" autocomplete="new-password" minlength="12" required>');
    expect(dialog).toContain('<p id="password-change-hint">12文字以上が必須です。16文字以上、または長いパスフレーズを推奨します。</p>');
    expect(dialog).toContain('<p id="password-change-error" class="warning" role="alert" hidden></p>');
    expect(dialog).toContain('<div id="password-change-progress" class="progress" role="status" aria-live="polite" hidden>');
    expect(dialog).toContain('<button id="password-change-cancel" class="secondary" type="button">キャンセル</button>');
    expect(dialog).toContain('<button id="password-change-submit" type="submit">確認して変更</button>');
    expect(html.match(/<dialog /g)).toHaveLength(3);
  });

  it("clears the three fields before the one operation lock and rejects a second submission", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const submit = app.slice(app.indexOf("async function submitPasswordChange"), app.indexOf("async function passwordChangeMayHaveCompleted"));
    expect(submit).toMatch(/^async function submitPasswordChange\(\) \{\s*if \(securityBusy \|\| passwordChangeSubmit\.dataset\.cooldown\) return;/);
    expect(submit).toMatch(/currentPasswordInput\.value = "";\s*newPasswordInput\.value = "";\s*newPasswordConfirmation\.value = "";\s*setSecurityBusy\(true\);[\s\S]*?await changePasswordWithPasswords\(/);
    expect(submit).toMatch(/finally \{[\s\S]*?setSecurityBusy\(false\);/);
    expect(submit).not.toContain("clearPrivateState");
    expect(app).toMatch(/function setSecurityBusy[\s\S]*?changePasswordButton[\s\S]*?passwordChangeSubmit, passwordChangeCancel, currentPasswordInput, newPasswordInput, newPasswordConfirmation/);
    expect(app).toMatch(/function setSecurityBusy[\s\S]*?passwordChangeProgress\.hidden = !busy;[\s\S]*?busy \? "変更中…" : "確認して変更"/);
    expect(app).toMatch(/passwordChangeDialog\.addEventListener\("cancel", \(event\) => \{ if \(securityBusy\) event\.preventDefault\(\); else cancelPasswordChange\(\); \}\)/);
    expect(app).toMatch(/function beginPasswordChange\(\) \{\s*if \(securityBusy\) return;\s*clearTokenResult\(\);\s*clearSettingsMessage\(\);[\s\S]*?passwordChangeDialog\.showModal\(\);\s*currentPasswordInput\.focus\(\);/);
  });

  it("stays in settings on success and keeps failures retryable inside the dialog", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const submit = app.slice(app.indexOf("async function submitPasswordChange"), app.indexOf("async function passwordChangeMayHaveCompleted"));
    expect(submit).toContain('setSettingsMessage("閲覧パスワードを変更しました。ほかの端末はログアウトされました。")');
    expect(submit).not.toContain("showLogin");
    expect(submit).toMatch(/status === 401 && error\.code !== "INVALID_CREDENTIALS"\) return/);
    expect(submit).toContain("passwordChangeError.textContent = passwordChangeErrorMessage(error)");
    expect(submit).toContain("passwordChangeError.hidden = false");
    expect(submit).toContain("startPasswordChangeCooldown(error.retryAfter ?? 10)");
    expect(submit).toMatch(/passwordChangeFocusField\(error\) === "new" \? newPasswordInput : currentPasswordInput/);
    expect(app).toMatch(/function startPasswordChangeCooldown[\s\S]*?passwordChangeSubmit\.dataset\.cooldown = "true";[\s\S]*?setPasswordChangeEntryDisabled\(true\);\s*passwordChangeSubmit\.textContent = `\$\{remaining\}秒後に再試行`/);
    expect(app).toMatch(/function setPasswordChangeEntryDisabled[\s\S]*?\[passwordChangeSubmit, currentPasswordInput, newPasswordInput, newPasswordConfirmation\]/);
    expect(app).toMatch(/if \(!busy && passwordChangeSubmit\.dataset\.cooldown\) setPasswordChangeEntryDisabled\(true\)/);
  });

  it("brings the failure message into the visible part of the dialog after moving focus", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const submit = app.slice(app.indexOf("async function submitPasswordChange"), app.indexOf("async function passwordChangeMayHaveCompleted"));
    expect(submit).toMatch(/passwordChangeError\.hidden = false;[\s\S]*?setSecurityBusy\(false\);[\s\S]*?if \(focusTarget !== null\) \{\s*focusPasswordChangeField\(focusTarget\);\s*return;/);
    expect(submit).not.toMatch(/\.focus\(/);
    expect(app).toMatch(/function focusPasswordChangeField\(field\) \{[\s\S]*?field\.focus\(\{ preventScroll: true \}\);\s*field\.scrollIntoView\(\{ block: "nearest" \}\);\s*if \(!passwordChangeError\.hidden\) passwordChangeError\.scrollIntoView\(\{ block: "nearest" \}\);\s*\}/);
    expect(app).toMatch(/function startPasswordChangeCooldown[\s\S]*?if \(passwordChangeDialog\.open\) focusPasswordChangeField\(currentPasswordInput\);/);
  });

  it("treats a 401 probe after a lost response as a possible completion", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const probe = app.slice(app.indexOf("async function passwordChangeMayHaveCompleted"), app.indexOf("function cancelPasswordChange"));
    expect(probe).toMatch(/error\.code !== "NETWORK_ERROR" && error\.status !== 503\)\) return false;[\s\S]*?await api\.library\(\);[\s\S]*?probeError\.status === 401/);
    expect(probe).toContain('showLogin("パスワードを変更できた可能性があります。新しいパスワードでログインしてください。入れない場合は今のパスワードでログインしてください。")');
    const submit = app.slice(app.indexOf("async function submitPasswordChange"), app.indexOf("async function passwordChangeMayHaveCompleted"));
    expect(submit).toContain("if (await passwordChangeMayHaveCompleted(error)) return;");
  });

  it("clears typed passwords on cancel, on every private-state boundary, and before BFCache", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const module = await readFile(new URL("../../public/password-change.js", import.meta.url), "utf8");
    expect(app).toMatch(/function clearPasswordChangeInputs\(\) \{\s*currentPasswordInput\.value = "";\s*newPasswordInput\.value = "";\s*newPasswordConfirmation\.value = "";\s*\}/);
    expect(app).toMatch(/function cancelPasswordChange\(force = false\) \{\s*if \(securityBusy && !force\) return;\s*clearPasswordChangeInputs\(\);\s*resetPasswordChangeDialog\(\);\s*if \(passwordChangeDialog\.open\) passwordChangeDialog\.close\(\);/);
    expect(app).toMatch(/function resetPasswordChangeDialog\(\) \{[\s\S]*?passwordChangeCooldownGeneration \+= 1;[\s\S]*?delete passwordChangeSubmit\.dataset\.cooldown;[\s\S]*?passwordChangeError\.hidden = true;/);
    expect(app).toContain('passwordChangeCancel.addEventListener("click", () => cancelPasswordChange())');
    expect(app).toMatch(/function clearPrivateState\(\) \{[\s\S]*?cancelPasswordChange\(true\);/);
    expect(app).toContain('window.addEventListener("pagehide", clearPasswordChangeInputs)');
    expect(`${app}\n${html}\n${module}`).not.toMatch(/localStorage|sessionStorage|indexedDB/i);
    expect(module).not.toMatch(/console\./);
  });
});
