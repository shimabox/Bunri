import { ApiClient, ApiError } from "./api.js";
import { formatTiming, loginWithPassword, passwordAction, timingDebugEnabled } from "./auth.js";
import { clearMediaErrorMessage, errorMessage, MEDIA_ERROR_MESSAGE } from "./errors.js";
import { buildTrackOptions, isLibrary, isManifest, PAN_SPLIT_TRACK_LABELS, panSplitStatus } from "./library.js";
import { changePasswordWithPasswords, passwordChangeErrorMessage, passwordChangeFocusField } from "./password-change.js";
import { AudioElementAdapter, enablePitchPreservation, PlayerController } from "./player.js";
import { RequestGeneration } from "./request-generation.js";
import { completeSetupWithPassword, SetupInputError } from "./setup.js";
import { noMatchText, searchSongTitles, songCountText } from "./song-search.js";

/** @template {HTMLElement} T @param {string} id @returns {T} */
function element(id) {
  const found = document.getElementById(id);
  if (found === null) throw new Error(`Missing application element: ${id}`);
  return /** @type {T} */ (found);
}

const status = element("status");
const setupView = element("setup-view");
const loginView = element("login-view");
const libraryView = element("library-view");
const playerView = element("player-view");
const errorView = element("error-view");
const settingsView = element("settings-view");
const loginForm = /** @type {HTMLFormElement} */ (element("login-form"));
const passwordInput = /** @type {HTMLInputElement} */ (element("password"));
const loginButton = /** @type {HTMLButtonElement} */ (element("login-button"));
const loginProgress = element("login-progress");
const slowLoginNote = element("slow-login-note");
const timing = element("timing");
const logoutButton = /** @type {HTMLButtonElement} */ (element("logout-button"));
const settingsButton = /** @type {HTMLButtonElement} */ (element("settings-button"));
const settingsBackButton = /** @type {HTMLButtonElement} */ (element("settings-back-button"));
const logoutAllButton = /** @type {HTMLButtonElement} */ (element("logout-all-button"));
const rotateTokenButton = /** @type {HTMLButtonElement} */ (element("rotate-token-button"));
const settingsMessage = element("settings-message");
const appVersion = element("app-version");
const tokenResult = element("token-result");
const uploadToken = /** @type {HTMLTextAreaElement} */ (element("upload-token"));
const copyTokenButton = /** @type {HTMLButtonElement} */ (element("copy-token-button"));
const copyMessage = element("copy-message");
const logoutAllDialog = /** @type {HTMLDialogElement} */ (element("logout-all-dialog"));
const logoutAllConfirm = /** @type {HTMLButtonElement} */ (element("logout-all-confirm"));
const logoutAllCancel = /** @type {HTMLButtonElement} */ (element("logout-all-cancel"));
const logoutAllError = element("logout-all-error");
const reauthDialog = /** @type {HTMLDialogElement} */ (element("reauth-dialog"));
const reauthForm = /** @type {HTMLFormElement} */ (element("reauth-form"));
const reauthPassword = /** @type {HTMLInputElement} */ (element("reauth-password"));
const reauthOperation = element("reauth-operation");
const reauthImpact = element("reauth-impact");
const reauthError = element("reauth-error");
const reauthProgress = element("reauth-progress");
const reauthSubmit = /** @type {HTMLButtonElement} */ (element("reauth-submit"));
const reauthCancel = /** @type {HTMLButtonElement} */ (element("reauth-cancel"));
const changePasswordButton = /** @type {HTMLButtonElement} */ (element("change-password-button"));
const passwordChangeDialog = /** @type {HTMLDialogElement} */ (element("password-change-dialog"));
const passwordChangeForm = /** @type {HTMLFormElement} */ (element("password-change-form"));
const currentPasswordInput = /** @type {HTMLInputElement} */ (element("current-password"));
const newPasswordInput = /** @type {HTMLInputElement} */ (element("new-password"));
const newPasswordConfirmation = /** @type {HTMLInputElement} */ (element("new-password-confirmation"));
const passwordChangeError = element("password-change-error");
const passwordChangeProgress = element("password-change-progress");
const passwordChangeSubmit = /** @type {HTMLButtonElement} */ (element("password-change-submit"));
const passwordChangeCancel = /** @type {HTMLButtonElement} */ (element("password-change-cancel"));
const songList = element("song-list");
const emptyLibrary = element("empty-library");
const reloadLibrary = /** @type {HTMLButtonElement} */ (element("reload-library"));
const songSearch = element("song-search");
const songSearchInput = /** @type {HTMLInputElement} */ (element("song-search-input"));
const songSearchClear = /** @type {HTMLButtonElement} */ (element("song-search-clear"));
const songCount = element("song-count");
const songSearchAnnouncer = element("song-search-announcer");
const noMatch = element("no-match");
const noMatchMessage = element("no-match-message");
const clearFilterButton = /** @type {HTMLButtonElement} */ (element("clear-filter"));
const playerTitle = element("player-title");
const trackOptionsList = element("track-options-list");
const noTracks = element("no-tracks");
const playerControls = element("player-controls");
const audio = /** @type {HTMLAudioElement} */ (element("audio"));
const playButton = /** @type {HTMLButtonElement} */ (element("play-button"));
const seek = /** @type {HTMLInputElement} */ (element("seek"));
const timeOutput = element("time-output");
const rate = /** @type {HTMLInputElement} */ (element("rate"));
const rateOutput = element("rate-output");
const pitchWarning = element("pitch-warning");
const loopOutput = element("loop-output");
const loopHint = element("loop-hint");
const playerHint = element("player-hint");
const retryMedia = element("retry-media");
const errorMessageElement = element("error-message");
const retryButton = element("retry-button");
const setupTokenPanel = element("setup-token-panel");
const setupPasswordPanel = element("setup-password-panel");
const setupResultPanel = element("setup-result-panel");
const setupTokenForm = /** @type {HTMLFormElement} */ (element("setup-token-form"));
const setupTokenInput = /** @type {HTMLInputElement} */ (element("setup-token"));
const setupTokenButton = /** @type {HTMLButtonElement} */ (element("setup-token-button"));
const setupTokenError = element("setup-token-error");
const setupPasswordForm = /** @type {HTMLFormElement} */ (element("setup-password-form"));
const setupPasswordInput = /** @type {HTMLInputElement} */ (element("setup-password"));
const setupPasswordConfirmation = /** @type {HTMLInputElement} */ (element("setup-password-confirmation"));
const setupPasswordButton = /** @type {HTMLButtonElement} */ (element("setup-password-button"));
const setupPasswordError = element("setup-password-error");
const setupProgress = element("setup-progress");
const setupUploadToken = /** @type {HTMLTextAreaElement} */ (element("setup-upload-token"));
const setupCopyTokenButton = /** @type {HTMLButtonElement} */ (element("setup-copy-token-button"));
const setupOpenLibraryButton = /** @type {HTMLButtonElement} */ (element("setup-open-library-button"));
const setupCopyMessage = element("setup-copy-message");
const setupSteps = [element("setup-step-token"), element("setup-step-password"), element("setup-step-save")];

let booting = true;
/** @type {import("./library.js").LibraryDocument | null} */
let library = null;
/** @type {import("./library.js").LibrarySong | null} */
let selectedSong = null;
/** @type {import("./library.js").TrackOption | null} */
let selectedTrack = null;
/** @type {AbortController | null} */
let manifestRequest = null;
/** @type {AbortController | null} */
let libraryRequest = null;
let mediaProbeDone = false;
/** @type {() => Promise<void>} */
let retryAction = async () => loadLibrary();
let animationFrame = 0;
let libraryScrollY = 0;
/** @type {HTMLLIElement[]} */
let songItems = [];
let announceTimer = 0;
let compositionEndedAt = Number.NEGATIVE_INFINITY;
const COMPOSITION_SETTLE_MS = 100;
let securityBusy = false;
let setupBusy = false;
let setupCooldownGeneration = 0;
let setupFlowGeneration = 0;
/** @type {import("./crypto.js").KdfParameters | null} */
let setupKdf = null;
/** @type {null | {action: (derivedKey: string) => Promise<unknown>, success: (value: unknown) => Promise<void> | void, operation: string, impact: string, submitLabel: string, busyLabel: string, danger: boolean, successNotice: string}} */
let pendingReauthentication = null;
let reauthenticationCooldownGeneration = 0;
let passwordChangeCooldownGeneration = 0;
const libraryGeneration = new RequestGeneration();
const trackGeneration = new RequestGeneration();
const versionGeneration = new RequestGeneration();

const player = new PlayerController(new AudioElementAdapter(audio), {
  onChange: updatePlayer,
  onError: () => void handleMediaError(),
  onLoadedMetadata: () => setPlayerHint(clearMediaErrorMessage(playerHint.textContent ?? "")),
  onPlayRejected: () => setPlayerHint("再生を開始できませんでした。もう一度「再生」を押してください。"),
});

const api = new ApiClient({ onUnauthorized: () => {
  clearPrivateState();
  showLogin(booting ? "ログインしてください。" : "セッションの有効期限が切れました。もう一度ログインしてください。");
} });

const pitchSupported = enablePitchPreservation(audio);
rate.disabled = !pitchSupported;
pitchWarning.hidden = pitchSupported;

loginForm.addEventListener("submit", (event) => { event.preventDefault(); void submitLogin(); });
setupTokenForm.addEventListener("submit", (event) => { event.preventDefault(); void submitSetupToken(); });
setupPasswordForm.addEventListener("submit", (event) => { event.preventDefault(); void submitSetupPassword(); });
setupCopyTokenButton.addEventListener("click", () => void copySetupToken());
setupOpenLibraryButton.addEventListener("click", () => void openConfiguredLibrary());
logoutButton.addEventListener("click", () => void logout());
settingsButton.addEventListener("click", showSettings);
settingsBackButton.addEventListener("click", showLibrary);
logoutAllButton.addEventListener("click", () => { clearSettingsMessage(); logoutAllError.hidden = true; logoutAllDialog.showModal(); });
logoutAllConfirm.addEventListener("click", (event) => { event.preventDefault(); void logoutAll(); });
logoutAllCancel.addEventListener("click", () => { logoutAllError.hidden = true; });
logoutAllDialog.addEventListener("cancel", (event) => { if (securityBusy) event.preventDefault(); });
rotateTokenButton.addEventListener("click", beginTokenRotation);
copyTokenButton.addEventListener("click", () => void copyToken());
reauthForm.addEventListener("submit", (event) => { event.preventDefault(); void submitReauthentication(); });
reauthCancel.addEventListener("click", () => cancelReauthentication());
reauthDialog.addEventListener("cancel", (event) => { if (securityBusy) event.preventDefault(); else cancelReauthentication(); });
changePasswordButton.addEventListener("click", beginPasswordChange);
passwordChangeForm.addEventListener("submit", (event) => { event.preventDefault(); void submitPasswordChange(); });
passwordChangeCancel.addEventListener("click", () => cancelPasswordChange());
passwordChangeDialog.addEventListener("cancel", (event) => { if (securityBusy) event.preventDefault(); else cancelPasswordChange(); });
reloadLibrary.addEventListener("click", () => void loadLibrary());
songSearchInput.addEventListener("input", applySongFilter);
songSearchInput.addEventListener("compositionend", (event) => { compositionEndedAt = event.timeStamp; applySongFilter(); });
songSearchInput.addEventListener("keydown", (event) => {
  // Some browsers send compositionend before the keydown of the Enter that confirmed the conversion, so isComposing alone cannot tell that Enter apart.
  if (event.isComposing || event.keyCode === 229 || event.timeStamp - compositionEndedAt < COMPOSITION_SETTLE_MS) return;
  if (event.key === "Enter") { event.preventDefault(); songSearchInput.blur(); return; }
  if (event.key === "Escape" && songSearchInput.value !== "") { event.preventDefault(); clearSongSearch(); songSearchInput.focus(); }
});
songSearchClear.addEventListener("click", () => { clearSongSearch(); songSearchInput.focus(); });
clearFilterButton.addEventListener("click", () => { clearSongSearch(); songList.querySelector("button")?.focus(); });
element("back-button").addEventListener("click", () => { showLibrary(); window.scrollTo(0, libraryScrollY); });
retryButton.addEventListener("click", () => void retryAction());
retryMedia.addEventListener("click", () => { if (selectedTrack && selectedSong) selectTrack(selectedTrack, selectedSong.song_id); });
playButton.addEventListener("click", () => player.playingIntent ? player.pause() : void player.play());
seek.addEventListener("input", () => player.seek(Number(seek.value)));
rate.addEventListener("input", () => player.setRate(Number(rate.value)));
element("mark-a").addEventListener("click", () => setLoopHint(player.markA() ? "" : "再生時間が確定してからAを設定してください。"));
element("mark-b").addEventListener("click", () => setLoopHint(player.markB() ? "" : "Aより後の位置でBを設定してください。"));
element("clear-loop").addEventListener("click", () => { player.clearLoop(); setLoopHint(""); });
audio.addEventListener("timeupdate", () => { player.tick(); updatePlayer(); });
audio.addEventListener("durationchange", () => player.handleDurationChange());
audio.addEventListener("play", () => { setPlayerHint(""); updatePlayer(); startLoopMonitor(); });
audio.addEventListener("pause", updatePlayer);
audio.addEventListener("ended", () => player.handleEnded());
document.addEventListener("visibilitychange", () => { if (!document.hidden && !audio.paused) startLoopMonitor(); });
window.addEventListener("pagehide", () => {
  clearSetupSecrets();
  clearTokenResult();
});
window.addEventListener("pagehide", clearPasswordChangeInputs);
window.addEventListener("pageshow", (event) => {
  if (event.persisted && !setupView.hidden) {
    resetSetupAuthorization("画面を復元しました。セットアップトークンをもう一度入力してください。");
  }
});

void boot().finally(() => { booting = false; });

async function boot() {
  setStatus("セットアップ状態を確認しています…");
  try {
    const result = await api.setupStatus();
    if (result.schema_version !== 1 || result.state !== "required") throw new ApiError(422, "INVALID_DOCUMENT");
    showSetupPanel("token");
    setStatus("");
    setupTokenInput.focus();
  } catch (error) {
    if (error instanceof ApiError && error.status === 404) {
      await loadLibrary();
      return;
    }
    showError(error, boot);
  }
}

async function submitSetupToken() {
  if (setupBusy || setupTokenButton.dataset.cooldown) return;
  const generation = setupFlowGeneration;
  let token = setupTokenInput.value;
  if (token.length === 0) return;
  setSetupTokenBusy(true);
  setupTokenError.hidden = true;
  try {
    const result = await api.authorizeSetup(token);
    setupTokenInput.value = "";
    token = "";
    if (generation !== setupFlowGeneration) return;
    if (result.schema_version !== 1 || typeof result.kdf !== "object" || result.kdf === null) throw new ApiError(422, "INVALID_DOCUMENT");
    setupKdf = result.kdf;
    showSetupPanel("password");
    setupPasswordInput.focus();
  } catch (error) {
    token = "";
    if (generation !== setupFlowGeneration) return;
    if (error instanceof ApiError && error.status === 404) {
      clearSetupSecrets();
      showLogin("セットアップは完了しています。閲覧パスワードでログインしてください。");
      return;
    }
    setupTokenError.textContent = error instanceof ApiError && error.code === "INVALID_CREDENTIALS"
      ? "セットアップトークンを確認してください。"
      : errorMessage(error);
    setupTokenError.hidden = false;
    if (error instanceof ApiError && (error.code === "LOGIN_THROTTLED" || error.code === "RATE_LIMITED")) {
      startSetupCooldown(error.retryAfter ?? 10);
    }
    setupTokenInput.focus();
  } finally {
    if (!setupTokenButton.dataset.cooldown) setSetupTokenBusy(false);
  }
}

async function submitSetupPassword() {
  if (setupBusy || setupKdf === null) return;
  const generation = setupFlowGeneration;
  let password = setupPasswordInput.value;
  let confirmation = setupPasswordConfirmation.value;
  setupPasswordInput.value = "";
  setupPasswordConfirmation.value = "";
  setSetupPasswordBusy(true);
  setupPasswordError.hidden = true;
  try {
    const value = await completeSetupWithPassword({
      password,
      confirmation,
      kdf: setupKdf,
      complete: (derivedKey) => api.completeSetup(derivedKey),
    });
    password = "";
    confirmation = "";
    if (generation !== setupFlowGeneration) return;
    const result = /** @type {{schema_version?: unknown, upload_token?: unknown}} */ (value);
    if (result.schema_version !== 1 || typeof result.upload_token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(result.upload_token)) {
      throw new ApiError(422, "INVALID_DOCUMENT");
    }
    setupUploadToken.value = result.upload_token;
    setupKdf = null;
    showSetupPanel("result");
    setupUploadToken.focus();
  } catch (error) {
    password = "";
    confirmation = "";
    if (generation !== setupFlowGeneration) return;
    if (error instanceof SetupInputError) {
      setupPasswordError.textContent = error.code === "PASSWORD_TOO_SHORT"
        ? "パスワードは12文字以上にしてください。"
        : "確認用のパスワードが一致しません。";
      setupPasswordError.hidden = false;
      setupPasswordInput.focus();
      return;
    }
    if (error instanceof ApiError && error.status === 401) {
      resetSetupAuthorization("セットアップ認可の有効期限が切れました。もう一度トークンを入力してください。");
      return;
    }
    if (await setupMayHaveCompleted(error)) return;
    setupPasswordError.textContent = errorMessage(error);
    setupPasswordError.hidden = false;
    setupPasswordInput.focus();
  } finally {
    setSetupPasswordBusy(false);
  }
}

/** @param {unknown} error */
async function setupMayHaveCompleted(error) {
  if (!(error instanceof ApiError) || (error.code !== "NETWORK_ERROR" && error.status !== 404)) return false;
  try {
    await api.setupStatus();
    return false;
  } catch (probeError) {
    if (!(probeError instanceof ApiError && probeError.status === 404)) return false;
  }
  clearSetupSecrets();
  showLogin("セットアップは完了しています。応答を受け取れなかった場合は、設定したパスワードでログインし、設定からアップロードトークンを再発行してください。");
  return true;
}

async function copySetupToken() {
  if (setupUploadToken.value.length === 0) return;
  try {
    await navigator.clipboard.writeText(setupUploadToken.value);
    setupCopyMessage.textContent = "コピーしました。";
  } catch {
    setupUploadToken.focus();
    setupUploadToken.select();
    setupCopyMessage.textContent = "コピーできませんでした。選択済みの文字列を手動でコピーしてください。";
  }
}

async function openConfiguredLibrary() {
  if (setupBusy) return;
  clearSetupSecrets();
  await loadLibrary("セットアップが完了しました。");
}

async function submitLogin() {
  const password = passwordInput.value;
  if (password.length === 0) return;
  passwordInput.value = "";
  setLoginBusy(true);
  timing.hidden = true;
  setStatus("");
  const slowTimer = window.setTimeout(() => { slowLoginNote.hidden = false; }, 1000);
  await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
  try {
    await loginWithPassword({
      password,
      api,
      debug: timingDebugEnabled(location.search),
      onTiming: (elapsedMs) => { timing.textContent = formatTiming(elapsedMs); timing.hidden = false; },
    });
    await loadLibrary();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401 && error.code !== "INVALID_CREDENTIALS") return;
    showLogin(errorMessage(error));
    if (error instanceof ApiError && (error.code === "LOGIN_THROTTLED" || error.code === "RATE_LIMITED")) startCooldown(error.retryAfter ?? 10);
    passwordInput.focus();
  } finally {
    window.clearTimeout(slowTimer);
    slowLoginNote.hidden = true;
    if (!loginButton.dataset.cooldown) setLoginBusy(false);
  }
}

async function logout() {
  if (securityBusy) return;
  clearTokenResult();
  setSecurityBusy(true);
  try {
    await api.logout();
  } catch (error) {
    clearPrivateState();
    showError(error, logout);
    return;
  } finally {
    setSecurityBusy(false);
  }
  clearPrivateState();
  showLogin("この端末からログアウトしました。");
}

async function logoutAll() {
  if (securityBusy) return;
  clearTokenResult();
  setSecurityBusy(true);
  logoutAllError.hidden = true;
  logoutAllConfirm.textContent = "処理中…";
  try {
    await api.logoutAllSessions();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) return;
    if (error instanceof ApiError && error.code === "NETWORK_ERROR") {
      try { await api.library(); }
      catch (probeError) {
        if (probeError instanceof ApiError && probeError.status === 401) return;
      }
    }
    logoutAllError.textContent = errorMessage(error);
    logoutAllError.hidden = false;
    return;
  } finally {
    setSecurityBusy(false);
    logoutAllConfirm.textContent = "全端末からログアウト";
  }
  clearPrivateState();
  showLogin("全端末からログアウトしました。");
}

function beginTokenRotation() {
  if (securityBusy) return;
  clearTokenResult();
  clearSettingsMessage();
  beginReauthentication({
    action: (derivedKey) => api.rotateUploadToken(derivedKey),
    success: (value) => {
      const result = /** @type {{schema_version?: unknown, upload_token?: unknown}} */ (value);
      if (result.schema_version !== 1 || typeof result.upload_token !== "string") throw new ApiError(422, "INVALID_DOCUMENT");
      uploadToken.value = result.upload_token;
      tokenResult.hidden = false;
      copyMessage.textContent = "";
    },
    operation: "実行する操作: アップロードトークンの再発行",
    impact: "現在のトークンは直ちに無効になり、新しいトークンは一度だけ表示されます。",
    submitLabel: "確認して再発行",
    busyLabel: "再発行中…",
    danger: false,
    successNotice: "アップロードトークンを再発行しました。",
  });
}

/** @param {NonNullable<typeof pendingReauthentication>} operation */
function beginReauthentication(operation) {
  pendingReauthentication = operation;
  reauthOperation.textContent = operation.operation;
  reauthImpact.textContent = operation.impact;
  reauthSubmit.textContent = operation.submitLabel;
  reauthSubmit.classList.toggle("danger", operation.danger);
  reauthError.hidden = true;
  reauthPassword.value = "";
  reauthDialog.showModal();
  reauthPassword.focus();
}

async function submitReauthentication() {
  if (securityBusy || pendingReauthentication === null) return;
  const password = reauthPassword.value;
  if (password.length === 0) return;
  reauthPassword.value = "";
  const operation = pendingReauthentication;
  setSecurityBusy(true);
  reauthError.hidden = true;
  try {
    const value = await passwordAction({ password, api, action: operation.action });
    await operation.success(value);
    if (pendingReauthentication === operation) {
      pendingReauthentication = null;
      resetReauthenticationDialog();
      reauthDialog.close();
      setSettingsMessage(operation.successNotice);
    }
  } catch (error) {
    if (error instanceof ApiError && error.status === 401 && error.code !== "INVALID_CREDENTIALS") return;
    reauthError.textContent = errorMessage(error);
    reauthError.hidden = false;
    if (error instanceof ApiError && (error.code === "LOGIN_THROTTLED" || error.code === "RATE_LIMITED")) {
      startReauthenticationCooldown(error.retryAfter ?? 10);
    }
    reauthPassword.focus();
  } finally {
    setSecurityBusy(false);
  }
}

/** @param {boolean} [force] */
function cancelReauthentication(force = false) {
  if (securityBusy && !force) return;
  reauthPassword.value = "";
  reauthError.hidden = true;
  pendingReauthentication = null;
  resetReauthenticationDialog();
  if (reauthDialog.open) reauthDialog.close();
}

function resetReauthenticationDialog() {
  reauthenticationCooldownGeneration += 1;
  delete reauthSubmit.dataset.cooldown;
  reauthOperation.textContent = "";
  reauthImpact.textContent = "";
  reauthSubmit.classList.remove("danger");
  reauthSubmit.textContent = "確認して再発行";
  reauthSubmit.disabled = false;
  reauthPassword.disabled = false;
  reauthCancel.disabled = false;
}

function beginPasswordChange() {
  if (securityBusy) return;
  clearTokenResult();
  clearSettingsMessage();
  clearPasswordChangeInputs();
  resetPasswordChangeDialog();
  passwordChangeDialog.showModal();
  currentPasswordInput.focus();
}

async function submitPasswordChange() {
  if (securityBusy || passwordChangeSubmit.dataset.cooldown) return;
  let currentPassword = currentPasswordInput.value;
  let newPassword = newPasswordInput.value;
  let confirmation = newPasswordConfirmation.value;
  currentPasswordInput.value = "";
  newPasswordInput.value = "";
  newPasswordConfirmation.value = "";
  setSecurityBusy(true);
  passwordChangeError.hidden = true;
  /** @type {HTMLInputElement | null} */
  let focusTarget = null;
  try {
    await changePasswordWithPasswords({ currentPassword, newPassword, confirmation, api });
  } catch (error) {
    if (error instanceof ApiError && error.status === 401 && error.code !== "INVALID_CREDENTIALS") return;
    if (await passwordChangeMayHaveCompleted(error)) return;
    passwordChangeError.textContent = passwordChangeErrorMessage(error);
    passwordChangeError.hidden = false;
    if (error instanceof ApiError && (error.code === "LOGIN_THROTTLED" || error.code === "RATE_LIMITED")) {
      startPasswordChangeCooldown(error.retryAfter ?? 10);
    }
    focusTarget = passwordChangeFocusField(error) === "new" ? newPasswordInput : currentPasswordInput;
  } finally {
    currentPassword = "";
    newPassword = "";
    confirmation = "";
    setSecurityBusy(false);
  }
  // The controls are enabled again here, so focus can move to the field or return to the opening button.
  if (!passwordChangeDialog.open) return;
  if (focusTarget !== null) {
    focusPasswordChangeField(focusTarget);
    return;
  }
  cancelPasswordChange();
  setSettingsMessage("閲覧パスワードを変更しました。ほかの端末はログアウトされました。");
}

/** @param {unknown} error */
async function passwordChangeMayHaveCompleted(error) {
  if (!(error instanceof ApiError) || (error.code !== "NETWORK_ERROR" && error.status !== 503)) return false;
  try {
    await api.library();
    return false;
  } catch (probeError) {
    if (!(probeError instanceof ApiError && probeError.status === 401)) return false;
  }
  showLogin("パスワードを変更できた可能性があります。新しいパスワードでログインしてください。入れない場合は今のパスワードでログインしてください。");
  return true;
}

/** @param {boolean} [force] */
function cancelPasswordChange(force = false) {
  if (securityBusy && !force) return;
  clearPasswordChangeInputs();
  resetPasswordChangeDialog();
  if (passwordChangeDialog.open) passwordChangeDialog.close();
}

function clearPasswordChangeInputs() {
  currentPasswordInput.value = "";
  newPasswordInput.value = "";
  newPasswordConfirmation.value = "";
}

function resetPasswordChangeDialog() {
  passwordChangeCooldownGeneration += 1;
  delete passwordChangeSubmit.dataset.cooldown;
  passwordChangeError.hidden = true;
  passwordChangeSubmit.textContent = "確認して変更";
  setPasswordChangeEntryDisabled(false);
  passwordChangeCancel.disabled = false;
}

/** @param {HTMLInputElement} field */
function focusPasswordChangeField(field) {
  // Focusing alone scrolls a dialog taller than the screen toward the field and leaves the message below the visible part.
  field.focus({ preventScroll: true });
  field.scrollIntoView({ block: "nearest" });
  if (!passwordChangeError.hidden) passwordChangeError.scrollIntoView({ block: "nearest" });
}

/** @param {boolean} disabled */
function setPasswordChangeEntryDisabled(disabled) {
  for (const control of [passwordChangeSubmit, currentPasswordInput, newPasswordInput, newPasswordConfirmation]) {
    control.disabled = disabled;
  }
}

async function copyToken() {
  if (uploadToken.value.length === 0) return;
  try {
    await navigator.clipboard.writeText(uploadToken.value);
    copyMessage.textContent = "コピーしました。";
  } catch {
    uploadToken.focus();
    uploadToken.select();
    copyMessage.textContent = "コピーできませんでした。選択済みの文字列を手動でコピーしてください。";
  }
}

function clearTokenResult() {
  uploadToken.value = "";
  copyMessage.textContent = "";
  tokenResult.hidden = true;
}

/** @param {string} message */
function setSettingsMessage(message) {
  settingsMessage.textContent = message;
  settingsMessage.hidden = message === "";
}

function clearSettingsMessage() { setSettingsMessage(""); }

/** @param {string} [successMessage] */
async function loadLibrary(successMessage = "") {
  libraryRequest?.abort();
  const request = new AbortController();
  libraryRequest = request;
  const generation = libraryGeneration.begin();
  setStatus("Bunri Pocket を読み込んでいます…");
  reloadLibrary.disabled = true;
  try {
    const documentValue = await api.libraryOrEmpty(request.signal);
    if (!libraryGeneration.isCurrent(generation)) return;
    if (!isLibrary(documentValue)) throw new ApiError(422, "INVALID_DOCUMENT");
    library = documentValue;
    renderLibrary();
    showLibrary();
    setStatus(successMessage);
  } catch (error) {
    if (!libraryGeneration.isCurrent(generation)) return;
    if (error instanceof DOMException && error.name === "AbortError") return;
    if (error instanceof ApiError && error.status === 401) return;
    showError(error, async () => loadLibrary());
  } finally {
    if (libraryGeneration.isCurrent(generation)) reloadLibrary.disabled = false;
    if (libraryRequest === request) libraryRequest = null;
  }
}

function renderLibrary() {
  const songs = library?.songs ?? [];
  const fragment = document.createDocumentFragment();
  songItems = songs.map((song) => {
    const button = document.createElement("button");
    button.type = "button";
    const title = document.createElement("span");
    title.className = "song-title";
    title.textContent = song.title;
    const detail = document.createElement("span");
    detail.className = "song-detail";
    detail.textContent = song.instruments.map((instrument) => instrument.label).join("・") || "音源情報なし";
    button.append(title, detail);
    button.addEventListener("click", () => void openSong(song));
    const item = document.createElement("li");
    item.append(button);
    fragment.append(item);
    return item;
  });
  songList.replaceChildren(fragment);
  emptyLibrary.hidden = songs.length !== 0;
  songSearch.hidden = songs.length === 0;
  if (songs.length === 0) songSearchInput.value = "";
  applySongFilter();
}

function applySongFilter() {
  const songs = library?.songs ?? [];
  const query = songSearchInput.value;
  const { active, matches } = searchSongTitles(songs.map((song) => song.title), query);
  let matched = 0;
  songItems.forEach((item, index) => {
    const visible = matches[index] ?? false;
    item.hidden = !visible;
    if (visible) matched += 1;
  });
  songSearchClear.hidden = query === "";
  const count = songs.length === 0 ? "" : songCountText(songs.length, matched, active);
  songCount.textContent = count;
  const showNoMatch = songs.length > 0 && active && matched === 0;
  noMatch.hidden = !showNoMatch;
  noMatchMessage.textContent = showNoMatch ? noMatchText(query) : "";
  scheduleSearchAnnouncement(showNoMatch ? `${count} ${noMatchText(query)}` : count);
}

function clearSongSearch() { songSearchInput.value = ""; applySongFilter(); }

function resetSongSearch() {
  window.clearTimeout(announceTimer);
  songItems = [];
  songSearchInput.value = "";
  songSearchClear.hidden = true;
  songSearch.hidden = true;
  songCount.textContent = "";
  songSearchAnnouncer.textContent = "";
  noMatch.hidden = true;
  noMatchMessage.textContent = "";
}

/** @param {string} text */
function scheduleSearchAnnouncement(text) {
  window.clearTimeout(announceTimer);
  // Waiting for typing to pause keeps screen readers from queuing every intermediate count.
  announceTimer = window.setTimeout(() => {
    // Assigning the same text still replaces the text node and can be read again.
    if (songSearchAnnouncer.textContent !== text) songSearchAnnouncer.textContent = text;
  }, 500);
}

/** @param {import("./library.js").LibrarySong} song */
async function openSong(song) {
  manifestRequest?.abort();
  manifestRequest = new AbortController();
  if (!libraryView.hidden) libraryScrollY = window.scrollY;
  selectedSong = song;
  selectedTrack = null;
  playerTitle.textContent = song.title;
  setStatus("曲の情報を読み込んでいます…");
  try {
    const manifest = await api.manifest(song.song_id, manifestRequest.signal);
    if (!isManifest(manifest) || manifest.song_id !== song.song_id) throw new ApiError(422, "INVALID_DOCUMENT");
    const tracks = buildTrackOptions(manifest);
    renderTracks(tracks, manifest);
    showPlayer();
    const firstTrack = tracks[0];
    if (firstTrack !== undefined) selectTrack(firstTrack, song.song_id);
    else {
      selectedTrack = null;
      trackGeneration.invalidate();
      player.clear();
      retryMedia.hidden = true;
      setLoopHint("");
      setPlayerHint("");
    }
    setStatus(tracks.length === 0 ? "再生できる音源がありません。" : "");
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    if (error instanceof ApiError && error.status === 401) return;
    player.clear();
    showError(error, async () => openSong(song));
  }
}

/** @param {import("./library.js").TrackOption[]} tracks @param {import("./library.js").ManifestDocument} manifest */
function renderTracks(tracks, manifest) {
  const contents = document.createDocumentFragment();
  /** @type {Map<string, HTMLDivElement>} */
  const instrumentRows = new Map();
  const instruments = new Map(manifest.instruments.map((instrument) => [instrument.target, instrument]));
  noTracks.hidden = tracks.length > 0;
  playerControls.querySelectorAll("button, input").forEach((control) => { /** @type {HTMLButtonElement | HTMLInputElement} */ (control).disabled = tracks.length === 0; });
  rate.disabled = tracks.length === 0 || !pitchSupported;
  tracks.forEach((track, index) => {
    const choice = trackChoice(track, index === 0);
    if (track.kind === "original") {
      contents.append(choice);
      return;
    }
    const target = /** @type {string} */ (track.instrumentTarget);
    let row = instrumentRows.get(target);
    if (row === undefined) {
      row = document.createElement("div");
      row.className = "track-instrument-row";
      row.setAttribute("role", "group");
      row.setAttribute("aria-label", instruments.get(target)?.label ?? target);
      instrumentRows.set(target, row);
      contents.append(row);
    }
    row.append(choice);
  });
  let noteIndex = 0;
  instrumentRows.forEach((row, target) => {
    const instrument = instruments.get(target);
    if (instrument !== undefined) appendUnavailablePanSplit(row, instrument, `track-pan-split-note-${noteIndex++}`);
  });
  trackOptionsList.replaceChildren(contents);
}

/**
 * Shows disabled "L のみ / R のみ" choices with the reason when the instrument
 * reports a pan split state but has no playable L/R stems.
 * @param {HTMLDivElement} row @param {import("./library.js").ManifestInstrument} instrument @param {string} noteId
 */
function appendUnavailablePanSplit(row, instrument, noteId) {
  const { state, reason } = panSplitStatus(instrument);
  if ((state !== "not_sent" && state !== "single") || reason === null) return;
  const note = document.createElement("p");
  note.id = noteId;
  note.className = "track-pan-split-note";
  note.textContent = reason;
  row.append(unavailableTrackChoice("left", noteId), unavailableTrackChoice("right", noteId), note);
}

/** @param {"left" | "right"} kind @param {string} noteId */
function unavailableTrackChoice(kind, noteId) {
  const label = document.createElement("label");
  label.className = `track-choice track-choice--${kind} track-choice--unavailable`;
  const input = document.createElement("input");
  input.type = "radio";
  // A separate name keeps disabled choices out of the playable "track" radio group.
  input.name = "track-unavailable";
  input.disabled = true;
  input.setAttribute("aria-describedby", noteId);
  label.append(input, document.createTextNode(PAN_SPLIT_TRACK_LABELS[kind]));
  return label;
}

/** @param {import("./library.js").TrackOption} track @param {boolean} checked */
function trackChoice(track, checked) {
  const label = document.createElement("label");
  label.className = `track-choice track-choice--${track.kind}`;
  const input = document.createElement("input");
  input.type = "radio";
  input.name = "track";
  input.value = track.id;
  input.checked = checked;
  input.addEventListener("change", () => { if (selectedSong) selectTrack(track, selectedSong.song_id); });
  label.append(input, document.createTextNode(track.label));
  return label;
}

/** @param {import("./library.js").TrackOption} track @param {string} songId */
function selectTrack(track, songId) {
  selectedTrack = track;
  trackGeneration.begin();
  mediaProbeDone = false;
  retryMedia.hidden = true;
  setLoopHint("");
  setPlayerHint("");
  player.selectTrack(track, songId);
}

async function handleMediaError() {
  player.pause();
  const probeTrack = selectedTrack;
  const probeGeneration = trackGeneration.value;
  if (!mediaProbeDone) {
    mediaProbeDone = true;
    try { await api.library(); } catch (error) {
      if (error instanceof ApiError && error.status === 401) return;
    }
  }
  if (probeTrack !== selectedTrack || !trackGeneration.isCurrent(probeGeneration)) return;
  setPlayerHint(MEDIA_ERROR_MESSAGE);
  retryMedia.hidden = false;
}

function clearPrivateState() {
  libraryRequest?.abort();
  libraryRequest = null;
  libraryGeneration.invalidate();
  manifestRequest?.abort();
  manifestRequest = null;
  player.clear();
  library = null;
  selectedSong = null;
  selectedTrack = null;
  trackGeneration.invalidate();
  songList.replaceChildren();
  resetSongSearch();
  trackOptionsList.replaceChildren();
  setLoopHint("");
  setPlayerHint("");
  libraryScrollY = 0;
  clearTokenResult();
  cancelReauthentication(true);
  cancelPasswordChange(true);
  if (logoutAllDialog.open) logoutAllDialog.close();
}

/** @param {unknown} error @param {() => Promise<void>} retry */
function showError(error, retry) {
  retryAction = retry;
  show("error");
  window.scrollTo(0, 0);
  setStatus("");
  errorMessageElement.textContent = errorMessage(error);
}

function showLibrary() { show("library"); }
function showPlayer() { show("player"); window.scrollTo(0, 0); }
function showSettings() {
  libraryRequest?.abort();
  libraryRequest = null;
  libraryGeneration.invalidate();
  manifestRequest?.abort();
  manifestRequest = null;
  trackGeneration.invalidate();
  reloadLibrary.disabled = false;
  setStatus("");
  show("settings");
  clearSettingsMessage();
  void loadAppVersion();
  window.scrollTo(0, 0);
}

async function loadAppVersion() {
  const generation = versionGeneration.begin();
  appVersion.textContent = "バージョンを取得しています…";
  try {
    const result = await api.version();
    if (!versionGeneration.isCurrent(generation) || settingsView.hidden) return;
    appVersion.textContent = `Bunri Pocket v${result.version}`;
  } catch {
    if (!versionGeneration.isCurrent(generation) || settingsView.hidden) return;
    appVersion.textContent = "バージョンを取得できませんでした";
  }
}
/** @param {string} message */
function showLogin(message) { show("login"); setStatus(message); window.scrollTo(0, 0); }
/** @param {"token" | "password" | "result"} panel */
function showSetupPanel(panel) {
  show("setup");
  setupTokenPanel.hidden = panel !== "token";
  setupPasswordPanel.hidden = panel !== "password";
  setupResultPanel.hidden = panel !== "result";
  const current = panel === "token" ? 0 : panel === "password" ? 1 : 2;
  setupSteps.forEach((step, index) => {
    step.classList.toggle("is-complete", index < current);
    if (index === current) step.setAttribute("aria-current", "step");
    else step.removeAttribute("aria-current");
  });
  window.scrollTo(0, 0);
}

function clearSetupSecrets() {
  setupFlowGeneration += 1;
  setupCooldownGeneration += 1;
  setupTokenInput.value = "";
  setupPasswordInput.value = "";
  setupPasswordConfirmation.value = "";
  setupUploadToken.value = "";
  setupCopyMessage.textContent = "";
  setupKdf = null;
}

/** @param {string} message */
function resetSetupAuthorization(message) {
  clearSetupSecrets();
  delete setupTokenButton.dataset.cooldown;
  setSetupTokenBusy(false);
  setSetupPasswordBusy(false);
  setupTokenError.textContent = message;
  setupTokenError.hidden = false;
  setupPasswordError.hidden = true;
  showSetupPanel("token");
  setupTokenInput.focus();
}

/** @param {boolean} busy */
function setSetupTokenBusy(busy) {
  setupBusy = busy;
  setupTokenInput.disabled = busy;
  setupTokenButton.disabled = busy;
  setupTokenButton.textContent = busy ? "確認中…" : "所有者として続ける";
}

/** @param {boolean} busy */
function setSetupPasswordBusy(busy) {
  setupBusy = busy;
  setupPasswordInput.disabled = busy;
  setupPasswordConfirmation.disabled = busy;
  setupPasswordButton.disabled = busy;
  setupPasswordButton.textContent = busy ? "設定中…" : "パスワードを設定";
  setupProgress.hidden = !busy;
}

/** @param {number} seconds */
function startSetupCooldown(seconds) {
  const generation = ++setupCooldownGeneration;
  const until = Date.now() + Math.max(1, seconds) * 1000;
  setupTokenButton.dataset.cooldown = "true";
  const tick = () => {
    if (generation !== setupCooldownGeneration) return;
    const remaining = Math.ceil((until - Date.now()) / 1000);
    if (remaining <= 0) {
      delete setupTokenButton.dataset.cooldown;
      setSetupTokenBusy(false);
      return;
    }
    setupTokenInput.disabled = true;
    setupTokenButton.disabled = true;
    setupTokenButton.textContent = `${remaining}秒後に再試行`;
    window.setTimeout(tick, 250);
  };
  tick();
}

/** @param {"setup" | "login" | "library" | "player" | "settings" | "error"} name */
function show(name) {
  if (!settingsView.hidden && name !== "settings") clearTokenResult();
  if (!settingsView.hidden && name !== "settings") versionGeneration.invalidate();
  if (!setupView.hidden && name !== "setup") clearSetupSecrets();
  setupView.hidden = name !== "setup";
  loginView.hidden = name !== "login";
  libraryView.hidden = name !== "library";
  playerView.hidden = name !== "player";
  settingsView.hidden = name !== "settings";
  errorView.hidden = name !== "error";
  settingsButton.hidden = name === "setup" || name === "login" || name === "error" || name === "settings";
}

function updatePlayer() {
  playButton.textContent = player.playingIntent ? "一時停止" : "再生";
  const duration = player.displayDuration;
  const current = Math.min(player.displayTime, duration);
  seek.max = String(duration);
  seek.value = String(current);
  timeOutput.textContent = `${formatTime(current)} / ${formatTime(duration)}`;
  rate.value = audio.playbackRate.toFixed(2);
  rateOutput.textContent = audio.playbackRate.toFixed(2);
  loopOutput.textContent = `A: ${point(player.loop.a)} / B: ${point(player.loop.b)}`;
}

function startLoopMonitor() {
  cancelAnimationFrame(animationFrame);
  const frame = () => {
    if (audio.paused || document.hidden) return;
    player.tick();
    animationFrame = requestAnimationFrame(frame);
  };
  animationFrame = requestAnimationFrame(frame);
}

/** @param {number} seconds */
function startCooldown(seconds) {
  const until = Date.now() + Math.max(1, seconds) * 1000;
  loginButton.dataset.cooldown = "true";
  const tick = () => {
    const remaining = Math.ceil((until - Date.now()) / 1000);
    if (remaining <= 0) {
      delete loginButton.dataset.cooldown;
      setLoginBusy(false);
      return;
    }
    loginButton.disabled = true;
    loginButton.textContent = `${remaining}秒後に再試行`;
    window.setTimeout(tick, 250);
  };
  tick();
}

/** @param {boolean} busy */
function setLoginBusy(busy) {
  loginButton.disabled = busy;
  passwordInput.disabled = busy;
  loginButton.textContent = busy ? "確認中…" : "ログイン";
  loginProgress.hidden = !busy;
}

/** @param {boolean} busy */
function setSecurityBusy(busy) {
  securityBusy = busy;
  for (const control of [
    logoutButton, logoutAllButton, changePasswordButton, rotateTokenButton, settingsBackButton, settingsButton,
    logoutAllConfirm, logoutAllCancel, reauthSubmit, reauthCancel, reauthPassword,
    passwordChangeSubmit, passwordChangeCancel, currentPasswordInput, newPasswordInput, newPasswordConfirmation,
  ]) {
    control.disabled = busy;
  }
  if (!busy && reauthSubmit.dataset.cooldown) {
    reauthSubmit.disabled = true;
    reauthPassword.disabled = true;
  }
  if (!busy && passwordChangeSubmit.dataset.cooldown) setPasswordChangeEntryDisabled(true);
  reauthProgress.hidden = !busy;
  if (!reauthSubmit.dataset.cooldown) reauthSubmit.textContent = busy
    ? pendingReauthentication?.busyLabel ?? "確認中…"
    : pendingReauthentication?.submitLabel ?? "確認して再発行";
  passwordChangeProgress.hidden = !busy;
  if (!passwordChangeSubmit.dataset.cooldown) passwordChangeSubmit.textContent = busy ? "変更中…" : "確認して変更";
}

/** @param {number} seconds */
function startPasswordChangeCooldown(seconds) {
  const generation = ++passwordChangeCooldownGeneration;
  const until = Date.now() + Math.max(1, seconds) * 1000;
  passwordChangeSubmit.dataset.cooldown = "true";
  const tick = () => {
    if (generation !== passwordChangeCooldownGeneration) return;
    const remaining = Math.ceil((until - Date.now()) / 1000);
    if (remaining <= 0) {
      delete passwordChangeSubmit.dataset.cooldown;
      setPasswordChangeEntryDisabled(false);
      passwordChangeSubmit.textContent = "確認して変更";
      if (passwordChangeDialog.open) focusPasswordChangeField(currentPasswordInput);
      return;
    }
    setPasswordChangeEntryDisabled(true);
    passwordChangeSubmit.textContent = `${remaining}秒後に再試行`;
    window.setTimeout(tick, 250);
  };
  tick();
}

/** @param {number} seconds */
function startReauthenticationCooldown(seconds) {
  const generation = ++reauthenticationCooldownGeneration;
  const until = Date.now() + Math.max(1, seconds) * 1000;
  reauthSubmit.dataset.cooldown = "true";
  const tick = () => {
    if (generation !== reauthenticationCooldownGeneration) return;
    const remaining = Math.ceil((until - Date.now()) / 1000);
    if (remaining <= 0) {
      delete reauthSubmit.dataset.cooldown;
      reauthSubmit.disabled = false;
      reauthPassword.disabled = false;
      reauthCancel.disabled = false;
      reauthSubmit.textContent = pendingReauthentication?.submitLabel ?? "確認して再発行";
      return;
    }
    reauthSubmit.disabled = true;
    reauthPassword.disabled = true;
    reauthSubmit.textContent = `${remaining}秒後に再試行`;
    window.setTimeout(tick, 250);
  };
  tick();
}

/** @param {string} message */
function setStatus(message) { status.textContent = message; }
/** @param {string} message */
function setLoopHint(message) { loopHint.textContent = message; loopHint.hidden = message === ""; }
/** @param {string} message */
function setPlayerHint(message) { playerHint.textContent = message; playerHint.hidden = message === ""; }
/** @param {number | null} value */
function point(value) { return value === null ? "—" : formatTime(value); }
/** @param {number} seconds */
function formatTime(seconds) {
  const whole = Math.max(0, Math.floor(seconds));
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
