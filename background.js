console.log("Background script loaded");

const DEFAULT_API_BASE = "https://bulk-delete-chatgpt-worker.qcrao.com";
// Developers can point the extension at `wrangler dev` with:
//   chrome.storage.local.set({ BulkDeleteChatGPT_apiBase: "http://localhost:8787" })
const API_BASE_KEY = "BulkDeleteChatGPT_apiBase";
const SESSION_TOKEN_KEY = "BulkDeleteChatGPT_sessionToken";
const ACCOUNT_CACHE_KEY = "BulkDeleteChatGPT_account";
const LEGACY_UPGRADE_KEY = "BulkDeleteChatGPT_legacyUpgraded";
const FALLBACK_USER_INFO_KEY = "BulkDeleteChatGPT_fallbackUserInfo";
const UI_CONFIG_CACHE_KEY = "BulkDeleteChatGPT_uiConfig";
const ROLLOUT_BUCKET_KEY = "BulkDeleteChatGPT_rolloutBucket";
const UI_CONFIG_MAX_AGE_MS = 15 * 60 * 1000;

function storageGet(keys) {
  return chrome.storage.local.get(keys);
}

function storageSet(items) {
  return chrome.storage.local.set(items);
}

function storageRemove(keys) {
  return chrome.storage.local.remove(keys);
}

async function getApiBase() {
  const result = await storageGet([API_BASE_KEY]);
  return result[API_BASE_KEY] || DEFAULT_API_BASE;
}

// ---------------------------------------------------------------------------
// Legacy identity (v6 and earlier). Only used so that $0.99 buyers can be
// matched and upgraded to Lifetime when they sign in.
// ---------------------------------------------------------------------------

async function getFallbackUserInfo() {
  const result = await storageGet([FALLBACK_USER_INFO_KEY]);
  if (result[FALLBACK_USER_INFO_KEY]?.id) {
    return result[FALLBACK_USER_INFO_KEY];
  }

  const randomId =
    globalThis.crypto?.randomUUID?.() ||
    `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const userInfo = { id: `anonymous-${randomId}`, email: "" };
  await storageSet({ [FALLBACK_USER_INFO_KEY]: userInfo });
  return userInfo;
}

function getChromeProfileUserInfo() {
  return new Promise((resolve) => {
    const identityApi = chrome.identity;
    const getProfileUserInfo = identityApi?.["getProfileUserInfo"];

    if (!getProfileUserInfo) {
      resolve(null);
      return;
    }

    getProfileUserInfo.call(
      identityApi,
      { accountStatus: "ANY" },
      (userInfo) => {
        if (chrome.runtime.lastError) {
          console.warn(chrome.runtime.lastError);
          resolve(null);
          return;
        }

        resolve(userInfo?.id ? userInfo : null);
      }
    );
  });
}

async function getUserInfo() {
  return (await getChromeProfileUserInfo()) || getFallbackUserInfo();
}

// ---------------------------------------------------------------------------
// Account API
// ---------------------------------------------------------------------------

class ApiError extends Error {
  constructor(status, body) {
    super(body?.error || body?.reason || `HTTP ${status}`);
    this.status = status;
    this.body = body;
  }
}

async function apiFetch(path, { method = "GET", body, auth = true } = {}) {
  const base = await getApiBase();
  const headers = {};
  if (body !== undefined) headers["Content-Type"] = "application/json";

  if (auth) {
    const { [SESSION_TOKEN_KEY]: token } = await storageGet([SESSION_TOKEN_KEY]);
    if (!token) throw new ApiError(401, { error: "unauthorized" });
    headers.Authorization = `Bearer ${token}`;
  }

  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  const data = await response.json().catch(() => ({}));

  if (response.status === 401 && auth) {
    await storageRemove([SESSION_TOKEN_KEY, ACCOUNT_CACHE_KEY]);
  }
  if (!response.ok) throw new ApiError(response.status, data);
  return data;
}

const AUTH_WINDOW_SIZE = { width: 520, height: 760 };

// launchWebAuthFlow has no size option, and some browsers open the sign-in
// window tiny (or full screen). Resize the first popup that opens right after
// the call and center it on the browser window the user was in.
async function resizeNextAuthWindow() {
  if (!chrome.windows?.onCreated) return;
  const anchor = await chrome.windows.getLastFocused().catch(() => null);

  const onCreated = (win) => {
    if (win.type === "normal") return;
    stop();
    const width = Math.min(AUTH_WINDOW_SIZE.width, anchor?.width || AUTH_WINDOW_SIZE.width);
    const height = Math.min(AUTH_WINDOW_SIZE.height, anchor?.height || AUTH_WINDOW_SIZE.height);
    const update = { width, height };
    if (anchor?.left !== undefined && anchor?.width) {
      update.left = Math.round(anchor.left + (anchor.width - width) / 2);
      update.top = Math.round(anchor.top + (anchor.height - height) / 2);
    }
    chrome.windows.update(win.id, update).catch((error) => {
      console.warn("Could not resize the sign-in window:", error);
    });
  };
  const stop = () => {
    clearTimeout(timer);
    chrome.windows.onCreated.removeListener(onCreated);
  };
  const timer = setTimeout(stop, 10000);
  chrome.windows.onCreated.addListener(onCreated);
}

async function launchWebAuthFlow(url) {
  await resizeNextAuthWindow();
  return new Promise((resolve, reject) => {
    chrome.identity.launchWebAuthFlow({ url, interactive: true }, (redirectUrl) => {
      if (chrome.runtime.lastError || !redirectUrl) {
        reject(new Error(chrome.runtime.lastError?.message || "Sign-in was canceled"));
        return;
      }
      resolve(redirectUrl);
    });
  });
}

function randomState() {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function signIn() {
  const base = await getApiBase();
  const state = randomState();
  const legacyUser = await getUserInfo().catch(() => null);

  const startUrl = new URL(`${base}/auth/google/start`);
  startUrl.searchParams.set("redirect_uri", chrome.identity.getRedirectURL());
  startUrl.searchParams.set("state", state);
  if (legacyUser?.id) startUrl.searchParams.set("legacy_uid", legacyUser.id);

  const redirectUrl = new URL(await launchWebAuthFlow(startUrl.toString()));
  if (redirectUrl.searchParams.get("state") !== state) {
    throw new Error("Sign-in failed. Please try again.");
  }
  const error = redirectUrl.searchParams.get("error");
  if (error) {
    // The popup shows a translated message with this code.
    const failure = new Error(`Sign-in failed (${error}).`);
    failure.detail = error;
    throw failure;
  }

  const { token, legacyUpgraded } = await apiFetch("/auth/exchange", {
    method: "POST",
    body: { code: redirectUrl.searchParams.get("code") },
    auth: false
  });
  await storageSet({
    [SESSION_TOKEN_KEY]: token,
    [LEGACY_UPGRADE_KEY]: Boolean(legacyUpgraded)
  });
  return refreshAccount();
}

async function signOut() {
  try {
    await apiFetch("/auth/logout", { method: "POST" });
  } catch (error) {
    console.warn("Logout request failed:", error);
  }
  await storageRemove([SESSION_TOKEN_KEY, ACCOUNT_CACHE_KEY, LEGACY_UPGRADE_KEY]);
}

async function refreshAccount() {
  const account = await apiFetch("/me");
  await storageSet({
    [ACCOUNT_CACHE_KEY]: { ...account, fetchedAt: Date.now() },
    ...(account.legacyUpgraded ? { [LEGACY_UPGRADE_KEY]: true } : {})
  });
  return account;
}

// Reasons the server refuses a run; the tab then stops the run already going.
const RUN_REFUSALS = new Set(["auth", "daily_limit", "pro_only"]);

// A free run the popup started from the cached account, without waiting for
// the server. Claimed here so it still counts if the popup closes. The run is
// taken off the cached count first, so the next click (or a reopened popup)
// waits for the server even when the claim below cannot reach it.
async function claimUsageForRun({ operation, tabId, runId }) {
  await takeCachedRun(operation);
  try {
    return await apiFetch("/usage/claim", { method: "POST", body: { action: operation } });
  } catch (error) {
    const reason = error.status === 401 ? "auth" : error.body?.reason;
    if (RUN_REFUSALS.has(reason) && tabId && runId) {
      await chrome.scripting
        .executeScript({
          target: { tabId },
          func: (id, why) => {
            window.ChatGPTBulkDeleteAbort = { runId: id, reason: why };
          },
          args: [runId, reason]
        })
        .catch((abortError) => console.warn("Could not stop the refused run:", abortError));
    }
    throw error;
  }
}

async function takeCachedRun(operation) {
  const usageKey = { delete: "deleteRunsLeftToday", export: "exportRunsLeftToday" }[operation];
  if (!usageKey) return;
  const { [ACCOUNT_CACHE_KEY]: account } = await storageGet([ACCOUNT_CACHE_KEY]);
  const left = account?.usage?.[usageKey];
  if (!(left > 0)) return;
  await storageSet({
    [ACCOUNT_CACHE_KEY]: { ...account, usage: { ...account.usage, [usageKey]: left - 1 } }
  });
}

async function getCachedAccount() {
  const result = await storageGet([SESSION_TOKEN_KEY, ACCOUNT_CACHE_KEY, LEGACY_UPGRADE_KEY]);
  if (!result[SESSION_TOKEN_KEY]) return { signedIn: false };
  return {
    signedIn: true,
    account: result[ACCOUNT_CACHE_KEY] || null,
    legacyUpgraded: Boolean(result[LEGACY_UPGRADE_KEY])
  };
}

// ---------------------------------------------------------------------------
// Remote UI config: selector/label overrides served by the worker, applied by
// remoteConfig.js. Never throws; null means "keep what you have".
// ---------------------------------------------------------------------------

async function getRolloutBucket() {
  const { [ROLLOUT_BUCKET_KEY]: stored } = await storageGet([ROLLOUT_BUCKET_KEY]);
  if (Number.isInteger(stored)) return stored;
  const bucket = Math.floor(Math.random() * 100);
  await storageSet({ [ROLLOUT_BUCKET_KEY]: bucket });
  return bucket;
}

// The /ui-config response, cached; null only when it was never fetched.
// `fresh` skips the cache (used right before a bulk run) but still falls back
// to it when the server can't be reached.
async function loadUiConfigEntry({ fresh = false } = {}) {
  const { [UI_CONFIG_CACHE_KEY]: cached } = await storageGet([UI_CONFIG_CACHE_KEY]);
  let entry = cached;
  if (fresh || !entry || Date.now() - entry.fetchedAt > UI_CONFIG_MAX_AGE_MS) {
    try {
      const version = encodeURIComponent(chrome.runtime.getManifest().version);
      const data = await apiFetch(`/ui-config?v=${version}`, { auth: false });
      entry = { ...data, fetchedAt: Date.now() };
      await storageSet({ [UI_CONFIG_CACHE_KEY]: entry });
    } catch (error) {
      console.warn("Could not fetch remote UI config:", error);
    }
  }
  return entry || null;
}

async function getUiConfig({ fresh = false } = {}) {
  const entry = await loadUiConfigEntry({ fresh });
  if (!entry) return null;

  // Staged rollout: installs outside the percentage stay on bundled defaults.
  if (!entry.version || (await getRolloutBucket()) >= (entry.rolloutPercent ?? 100)) {
    return { version: null };
  }
  return { version: entry.version, config: entry.config };
}

const handlers = {
  getUserInfo: async () => ({ userInfo: await getUserInfo() }),
  getCachedAccount: () => getCachedAccount(),
  refreshAccount: async () => ({ account: await refreshAccount() }),
  signIn: async () => ({ account: await signIn() }),
  signOut: async () => {
    await signOut();
    return { success: true };
  },
  dismissLegacyUpgrade: async () => {
    await storageSet({ [LEGACY_UPGRADE_KEY]: false });
    return { success: true };
  },
  getUiConfig: ({ fresh }) => getUiConfig({ fresh: Boolean(fresh) }),
  // Popup banner; shown to every install, independent of the config rollout.
  // Fetched fresh on every popup open so a removed notice disappears at once.
  getNotice: async () => ({ notice: (await loadUiConfigEntry({ fresh: true }))?.notice || null }),
  reportFailure: async ({ report }) =>
    apiFetch("/reports/failure", {
      method: "POST",
      body: { ...report, extVersion: chrome.runtime.getManifest().version }
    }),
  claimUsage: async ({ operation }) =>
    apiFetch("/usage/claim", { method: "POST", body: { action: operation } }),
  claimUsageForRun: (request) => claimUsageForRun(request),
  // From the export's "saved" message on the ChatGPT page: the browser's
  // download list shows the file and can open its folder (no downloads
  // permission needed).
  openDownloads: async () => {
    await chrome.tabs.create({ url: "chrome://downloads/" });
    return { success: true };
  },
  lifetimeQuote: () => apiFetch("/billing/lifetime-quote"),
  checkout: async ({ plan }) => {
    const { url } = await apiFetch("/billing/checkout", { method: "POST", body: { plan } });
    await chrome.tabs.create({ url });
    return { success: true };
  },
  openPortal: async () => {
    const { url } = await apiFetch("/billing/portal", { method: "POST" });
    await chrome.tabs.create({ url });
    return { success: true };
  }
};

// "What's new" sheet shown once in the popup after an update that adds a
// feature. Fresh installs and reloads of the same version don't trigger it.
const WHATS_NEW_KEY = "BulkDeleteChatGPT_whatsNew";
const WHATS_NEW = { id: "conversation-preview", sinceVersion: "7.9" };

function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff;
  }
  return 0;
}

chrome.runtime.onInstalled.addListener(({ reason, previousVersion }) => {
  console.log("Extension installed:", reason, previousVersion || "");
  const currentVersion = chrome.runtime.getManifest().version;
  if (
    reason === "update" &&
    previousVersion &&
    compareVersions(previousVersion, WHATS_NEW.sinceVersion) < 0 &&
    compareVersions(currentVersion, WHATS_NEW.sinceVersion) >= 0
  ) {
    chrome.storage.local.set({ [WHATS_NEW_KEY]: WHATS_NEW.id });
  }
});

// "Upgrade to delete all" on the ChatGPT page: open the popup on its pricing
// view (same signed-in account); fall back to the website's account page
// where openPopup isn't available or fails.
const OPEN_PRICING_KEY = "BulkDeleteChatGPT_openPricing";
const UPGRADE_FALLBACK_URL = "https://chatgpt-bulk-delete.qcrao.com/en/account";

async function openUpgrade(sender) {
  await chrome.storage.local.set({ [OPEN_PRICING_KEY]: true });
  try {
    if (!chrome.action.openPopup) throw new Error("openPopup unavailable");
    await chrome.action.openPopup(sender?.tab?.windowId ? { windowId: sender.tab.windowId } : undefined);
    return { opened: "popup" };
  } catch (error) {
    await chrome.storage.local.remove(OPEN_PRICING_KEY);
    await chrome.tabs.create({ url: UPGRADE_FALLBACK_URL });
    return { opened: "website" };
  }
}

// Content scripts can't fetch extension files without exposing them to the
// page, so they get UI translations (locales/*.json) from here.
const LOCALE_CODE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;
const localeCatalogs = new Map();

async function getLocaleCatalog(locale) {
  if (typeof locale !== "string" || !LOCALE_CODE.test(locale)) throw new Error("Bad locale");
  if (!localeCatalogs.has(locale)) {
    const request = fetch(chrome.runtime.getURL(`locales/${locale}.json`)).then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    });
    localeCatalogs.set(locale, request);
    request.catch(() => localeCatalogs.delete(locale));
  }
  return { catalog: await localeCatalogs.get(locale) };
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "getLocaleCatalog") {
    getLocaleCatalog(request.locale)
      .then(sendResponse)
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }

  if (request.action === "openUpgrade") {
    openUpgrade(sender)
      .then(sendResponse)
      .catch((error) => sendResponse({ error: error.message }));
    return true;
  }

  const handler = handlers[request.action];
  if (!handler) return false;

  Promise.resolve()
    .then(() => handler(request))
    .then((result) => sendResponse(result))
    .catch((error) => {
      console.error(`${request.action} failed:`, error);
      sendResponse({
        error: error.message,
        detail: error.detail || null,
        status: error.status || 0,
        body: error.body || null
      });
    });
  return true; // Will respond asynchronously
});

console.log("Background script setup complete");
