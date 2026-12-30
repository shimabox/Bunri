import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { ApiClient, ApiError } from "../../public/api.js";
import { loginWithPassword, passwordAction } from "../../public/auth.js";

const derivedKey = "amWJtD1HdCn6v6NI81RE6WC_ysbPDCbdF5mMBCbC-Ts";
const password = "test-password";
const kdf = { name: "PBKDF2-HMAC-SHA256" as const, iterations: 600000 as const, salt: "AAECAwQFBgcICQoLDA0ODw", dk_len: 32 as const };

describe("PWA security operations", () => {
  it("uses the exact API methods, paths, and password-proof body", async () => {
    const requests: Array<{ path: string; init: RequestInit }> = [];
    const api = new ApiClient({ fetch: async (path, init) => {
      requests.push({ path: String(path), init: init ?? {} });
      return String(path).endsWith("rotate")
        ? new Response(JSON.stringify({ schema_version: 1, upload_token: "new-token" }), { headers: { "Content-Type": "application/json" } })
        : new Response(null, { status: 204 });
    } });
    await api.logoutAllSessions();
    await api.rotateUploadToken(derivedKey);
    expect(requests[0]).toMatchObject({ path: "/api/v1/sessions", init: { method: "DELETE", credentials: "same-origin" } });
    expect(requests[1]).toMatchObject({ path: "/api/v1/upload-token/rotate", init: { method: "POST", credentials: "same-origin", body: JSON.stringify({ derived_key: derivedKey }) } });
  });

  it("keeps the derived key local to the reusable password action and clears its reference after failure", async () => {
    const logs: unknown[][] = [];
    const original = console.log;
    console.log = (...values: unknown[]) => { logs.push(values); };
    let received = "";
    try {
      await expect(passwordAction({
        password,
        api: { authParams: async () => ({ kdf }) },
        derive: async () => ({ derivedKey, elapsedMs: 12 }),
        action: async (value) => { received = value; throw new ApiError(401, "INVALID_CREDENTIALS"); },
      })).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    } finally { console.log = original; }
    expect(received).toBe(derivedKey);
    expect(JSON.stringify(logs)).not.toContain(password);
    expect(JSON.stringify(logs)).not.toContain(derivedKey);
  });

  it("fetches the KDF parameters on every login and derives with the salt in effect after a password reset", async () => {
    const resetPassword = "bunri-pocket-reset-passphrase";
    const resetKdf = { ...kdf, salt: "EBESExQVFhcYGRobHB0eHw" };
    const served = [kdf, resetKdf, resetKdf];
    const received: string[] = [];
    let fetches = 0;
    const api = {
      authParams: async () => ({ kdf: served[fetches++]! }),
      login: async (value: string) => { received.push(value); },
    };
    await loginWithPassword({ password: "bunri-pocket-test-passphrase", api, debug: false });
    await loginWithPassword({ password: resetPassword, api, debug: false });
    await loginWithPassword({ password: resetPassword, api, debug: false });
    expect(fetches).toBe(3);
    expect(received).toEqual([
      derivedKey,
      "ZDdrEqwT6KETy2izxW2uK25FVChkKDdx38yVDdttiOI",
      "ZDdrEqwT6KETy2izxW2uK25FVChkKDdx38yVDdttiOI",
    ]);
  });

  it("describes the single-device logout as removing the cookie, not as ending the session", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const description = "この端末から Cookie を消すだけです。共用の端末では、下の「全端末からログアウト」で Cookie を無効にしてください。";
    expect(html).toMatch(new RegExp(`<h3>この端末からログアウト</h3>\\s*<p>${description}</p>\\s*<button id="logout-button"`));
    expect(html.split(description)).toHaveLength(2);
    expect(html).not.toContain("この端末のセッションだけを終了します。");
  });

  it("defines settings navigation, native dialogs, and recoverable operation controls", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(html).toContain('id="settings-view"');
    expect(html).toContain('id="settings-button"');
    expect(html).toContain('<dialog id="logout-all-dialog"');
    expect(html).toContain('<dialog id="reauth-dialog"');
    expect(html).toContain('type="password" autocomplete="current-password"');
    expect(html).toContain("この端末を含む、発行済みのすべての Cookie が無効になります。");
    expect(app).toContain('settingsBackButton.addEventListener("click", showLibrary)');
    expect(app).toContain("function showSettings()");
    expect(app).toContain('reauthDialog.addEventListener("cancel"');
    expect(app).toMatch(/logoutAllDialog\.addEventListener\("cancel", \(event\) => \{ if \(securityBusy\) event\.preventDefault\(\); \}\)/);
    expect(app).toContain("startReauthenticationCooldown(error.retryAfter ?? 10)");
    expect(app).toMatch(/function setSecurityBusy[\s\S]*?logoutAllButton[\s\S]*?rotateTokenButton[\s\S]*?reauthSubmit/);
  });

  it("clears password immediately and protects PBKDF2 and requests with one operation lock", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const submit = app.slice(app.indexOf("async function submitReauthentication"), app.indexOf("function cancelReauthentication"));
    expect(submit).toMatch(/const password = reauthPassword\.value;[\s\S]*?reauthPassword\.value = "";[\s\S]*?setSecurityBusy\(true\);[\s\S]*?await passwordAction/);
    expect(submit).toContain("if (securityBusy || pendingReauthentication === null) return");
    expect(app).toMatch(/function beginTokenRotation[\s\S]*?clearTokenResult\(\)/);
  });

  it("keeps the reusable reauthentication descriptor and resets its styling", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(app).toContain("function beginReauthentication(operation)");
    expect(app).toMatch(/function beginTokenRotation[\s\S]*?submitLabel: "確認して再発行"[\s\S]*?danger: false/);
    expect(app).toContain('reauthSubmit.classList.toggle("danger", operation.danger)');
    expect(app).toMatch(/function resetReauthenticationDialog[\s\S]*?classList\.remove\("danger"\)[\s\S]*?textContent = "確認して再発行"/);
    expect(app).toContain("pendingReauthentication?.submitLabel");
  });

  it("keeps failed reauthentication retryable and preserves private state for an incorrect password", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const submit = app.slice(app.indexOf("async function submitReauthentication"), app.indexOf("function cancelReauthentication"));
    expect(submit).toMatch(/status === 401 && error\.code !== "INVALID_CREDENTIALS"\) return/);
    expect(submit).not.toContain("clearPrivateState");
    expect(submit).toContain("reauthError.hidden = false");
    expect(submit).not.toMatch(/catch \(error\)[\s\S]*?pendingReauthentication = null/);
  });

  it("keeps a token only in the visible DOM and destroys it on every private-state boundary", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    expect(html).toContain("この画面を離れるかリロードすると再表示できません。");
    expect(app).toContain("uploadToken.value = result.upload_token");
    expect(app).toMatch(/function clearTokenResult\(\) \{\s*uploadToken\.value = "";/);
    expect(app).toMatch(/if \(!settingsView\.hidden && name !== "settings"\) clearTokenResult\(\)/);
    expect(app.match(/clearTokenResult\(\)/g)?.length).toBeGreaterThanOrEqual(3);
    expect(`${app}\n${html}`).not.toMatch(/localStorage|sessionStorage|indexedDB/i);
  });

  it("keeps settings and its one-time token visible when earlier view loads settle", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const settings = app.slice(app.indexOf("function showSettings()"), app.indexOf("function showLogin(message)"));
    expect(settings).toMatch(/libraryRequest\?\.abort\(\);\s*libraryRequest = null;\s*libraryGeneration\.invalidate\(\);\s*manifestRequest\?\.abort\(\);\s*manifestRequest = null;\s*trackGeneration\.invalidate\(\);[\s\S]*?show\("settings"\)/);
    expect(settings).not.toContain("clearTokenResult()");
    expect(app).toMatch(/if \(!settingsView\.hidden && name !== "settings"\) clearTokenResult\(\)/);
  });

  it("does not copy automatically and preserves manual selection when clipboard copying fails", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(app).toContain('copyTokenButton.addEventListener("click"');
    const copy = app.slice(app.indexOf("async function copyToken"), app.indexOf("function clearTokenResult"));
    expect(copy).toContain("navigator.clipboard.writeText(uploadToken.value)");
    expect(copy).toContain("uploadToken.select()");
    const rotation = app.slice(app.indexOf("function beginTokenRotation"), app.indexOf("async function submitReauthentication"));
    expect(rotation).not.toContain("clipboard");
  });

  it("treats 401 after a lost response as completion and leaves other failures retryable", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    const logout = app.slice(app.indexOf("async function logoutAll"), app.indexOf("function beginTokenRotation"));
    expect(logout).toMatch(/NETWORK_ERROR[\s\S]*?await api\.library\(\)[\s\S]*?probeError[\s\S]*?status === 401/);
    expect(logout).toContain("logoutAllError.hidden = false");
    expect(logout).toContain('showLogin("全端末からログアウトしました。")');
  });
});
