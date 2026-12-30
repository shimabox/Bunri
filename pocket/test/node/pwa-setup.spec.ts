import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { ApiClient } from "../../public/api.js";
import { completeSetupWithPassword, SetupInputError } from "../../public/setup.js";

const kdf = { name: "PBKDF2-HMAC-SHA256" as const, iterations: 600000 as const, salt: "AAECAwQFBgcICQoLDA0ODw", dk_len: 32 as const };
const derivedKey = "amWJtD1HdCn6v6NI81RE6WC_ysbPDCbdF5mMBCbC-Ts";

describe("PWA first-run setup", () => {
  it("uses the exact setup API paths and sends only each required credential", async () => {
    const requests: Array<{ path: string; init: RequestInit }> = [];
    const api = new ApiClient({ fetch: async (path, init) => {
      requests.push({ path: String(path), init: init ?? {} });
      return new Response(JSON.stringify({ schema_version: 1, state: "required", kdf, upload_token: "token" }), {
        headers: { "Content-Type": "application/json" },
      });
    } });
    await api.setupStatus();
    await api.authorizeSetup("setup-token");
    await api.completeSetup(derivedKey);
    expect(requests.map(({ path }) => path)).toEqual([
      "/api/v1/setup/status",
      "/api/v1/setup/authorize",
      "/api/v1/setup/complete",
    ]);
    expect(requests[1]?.init.body).toBe(JSON.stringify({ setup_token: "setup-token" }));
    expect(requests[2]?.init.body).toBe(JSON.stringify({ derived_key: derivedKey }));
    expect(requests.every(({ init }) => init.credentials === "same-origin")).toBe(true);
  });

  it("keeps setup 401 responses separate from normal session expiration", async () => {
    let unauthorized = 0;
    const api = new ApiClient({
      onUnauthorized: () => { unauthorized += 1; },
      fetch: async () => new Response(JSON.stringify({ error: { code: "UNAUTHENTICATED" } }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      }),
    });
    await expect(api.setupStatus()).rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    await expect(api.authorizeSetup("setup-token")).rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    await expect(api.completeSetup(derivedKey)).rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    expect(unauthorized).toBe(0);

    await expect(api.library()).rejects.toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
    expect(unauthorized).toBe(1);
  });

  it("validates Unicode code points and confirmation before deriving", async () => {
    let derived = false;
    await expect(completeSetupWithPassword({
      password: "😀😀😀😀😀😀",
      confirmation: "😀😀😀😀😀😀",
      kdf,
      derive: async () => { derived = true; return { derivedKey, elapsedMs: 0 }; },
      complete: async () => undefined,
    })).rejects.toEqual(new SetupInputError("PASSWORD_TOO_SHORT"));
    expect(derived).toBe(false);

    await expect(completeSetupWithPassword({
      password: "long-password-one",
      confirmation: "long-password-two",
      kdf,
      derive: async () => { derived = true; return { derivedKey, elapsedMs: 0 }; },
      complete: async () => undefined,
    })).rejects.toEqual(new SetupInputError("PASSWORD_MISMATCH"));
    expect(derived).toBe(false);
  });

  it("derives in the browser helper and sends no plaintext password to complete", async () => {
    let received = "";
    const result = await completeSetupWithPassword({
      password: "a sufficiently long passphrase",
      confirmation: "a sufficiently long passphrase",
      kdf,
      derive: async () => ({ derivedKey, elapsedMs: 1 }),
      complete: async (value) => { received = value; return { upload_token: "result" }; },
    });
    expect(received).toBe(derivedKey);
    expect(result).toEqual({ upload_token: "result" });
  });

  it("defines three explicit panels, manual copy, cleanup, cooldown, and lost-response recovery", async () => {
    const html = await readFile(new URL("../../public/index.html", import.meta.url), "utf8");
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    for (const id of ["setup-token-panel", "setup-password-panel", "setup-result-panel"]) expect(html).toContain(`id="${id}"`);
    expect(html).toContain("保存しました。Bunri Pocket を開く");
    expect(html).toContain("アップロードトークンを再発行できます");
    expect(app).toContain("setupTokenInput.value = \"\"");
    expect(app).toContain("setupPasswordInput.value = \"\"");
    expect(app).toContain("setupPasswordConfirmation.value = \"\"");
    expect(app).toContain("setupUploadToken.value = \"\"");
    expect(app).toContain("startSetupCooldown(error.retryAfter ?? 10)");
    expect(app).toMatch(/if \(setupBusy \|\| setupKdf === null\) return/);
    expect(app).toMatch(/setupMayHaveCompleted[\s\S]*?await api\.setupStatus\(\)[\s\S]*?probeError\.status === 404/);
    expect(app).toContain("navigator.clipboard.writeText(setupUploadToken.value)");
    expect(`${html}\n${app}`).not.toMatch(/localStorage|sessionStorage|indexedDB/i);
  });

  it("clears one-time setup and settings secrets before a page enters BFCache", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(app).toMatch(/window\.addEventListener\("pagehide", \(\) => \{\s*clearSetupSecrets\(\);\s*clearTokenResult\(\);\s*\}\)/);
    expect(app).toMatch(/function clearSetupSecrets\(\) \{[\s\S]*?setupTokenInput\.value = "";[\s\S]*?setupPasswordInput\.value = "";[\s\S]*?setupPasswordConfirmation\.value = "";[\s\S]*?setupUploadToken\.value = "";/);
    expect(app).toMatch(/function clearTokenResult\(\) \{\s*uploadToken\.value = "";[\s\S]*?tokenResult\.hidden = true;/);
  });

  it("restores a BFCache setup page to an operable token step", async () => {
    const app = await readFile(new URL("../../public/app.js", import.meta.url), "utf8");
    expect(app).toMatch(/window\.addEventListener\("pageshow", \(event\) => \{[\s\S]*?event\.persisted[\s\S]*?resetSetupAuthorization\(/);
    expect(app).toMatch(/function resetSetupAuthorization\(message\) \{[\s\S]*?delete setupTokenButton\.dataset\.cooldown;[\s\S]*?setSetupTokenBusy\(false\);[\s\S]*?setSetupPasswordBusy\(false\);[\s\S]*?showSetupPanel\("token"\);/);
    expect(app).toMatch(/error instanceof ApiError && error\.status === 401[\s\S]*?resetSetupAuthorization\("セットアップ認可の有効期限が切れました。もう一度トークンを入力してください。"\)/);
    expect(app).toMatch(/const generation = setupFlowGeneration;[\s\S]*?api\.completeSetup\(derivedKey\)[\s\S]*?generation !== setupFlowGeneration/);
  });
});
