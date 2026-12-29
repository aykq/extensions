const msg = (key) => browser.i18n.getMessage(key);

const SUSPEND_PAGE                = browser.runtime.getURL("suspend/suspend.html");
const BACKUP_ALARM                = "tab-backup";
const AUTO_SUSPEND_ALARM          = "auto-suspend-check";
const ORPHAN_STARTUP_ALARM        = "orphan-startup-check";
// A tab that is still navigating can look orphaned, so young records are skipped.
const ORPHAN_MIN_AGE_MS           = 10 * 60 * 1000;
// Zen lists only the active workspace's tabs, so a record is orphaned only after its tab has been unseen for this long.
const ORPHAN_UNSEEN_MS            = 30 * 24 * 60 * 60 * 1000;
const LAST_SEEN_REFRESH_MS        = 24 * 60 * 60 * 1000;
const DEFAULT_BACKUP_INTERVAL_MINUTES = 15;
const MIN_BACKUP_INTERVAL_MINUTES     = 1;
const MAX_BACKUP_INTERVAL_MINUTES     = 180;
const AUTO_SUSPEND_CHECK_INTERVAL = 1;
const MAX_BACKUPS                 = 20;
const MAX_DAILY_BACKUPS           = 7;
const FAVICON_TIMEOUT_MS          = 3000;
// Time for the browser to store the new tab icon before the tab is discarded.
const FAVICON_PERSIST_GRACE_MS    = 350;
const FAVICON_WAIT_MS             = 2000;
const FAVICON_POLL_MS             = 100;

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function generateUUID() {
  return crypto.randomUUID();
}

async function uuidInUseElsewhere(uuid, exceptTabId) {
  const tabs = await browser.tabs.query({});
  return tabs.some((t) => t.id !== exceptTabId && isSuspendPage(t.url) && extractUUIDFromUrl(t.url) === uuid);
}

function isSuspendPage(url) {
  if (!url) return false;
  return url.startsWith(SUSPEND_PAGE);
}

function extractUUIDFromUrl(url) {
  try {
    const u = new URL(url);
    return u.searchParams.get("id");
  } catch {
    return null;
  }
}

function urlParamOf(suspendUrl) {
  try {
    const raw = new URL(suspendUrl).searchParams.get("url");
    if (!raw) return "";
    if (isSuspendPage(raw) || isBlockedUrl(raw)) return "";
    return raw;
  } catch {
    return "";
  }
}

function buildSuspendUrl(uuid, originalUrl, title, favIconUrl) {
  const u  = encodeURIComponent(originalUrl || "");
  // encodeURIComponent throws on half an emoji, which slice() can leave behind.
  const t  = encodeURIComponent((title || "").slice(0, 400).replace(/\p{Surrogate}/gu, ""));
  const ts = encodeURIComponent(new Date().toISOString());
  const favOk = favIconUrl
    && !favIconUrl.startsWith("data:")
    && favIconUrl.length < 512;
  const fav = favOk ? `&fav=${encodeURIComponent(favIconUrl)}` : "";
  return `${SUSPEND_PAGE}?id=${uuid}&url=${u}&t=${t}&ts=${ts}${fav}`;
}

function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(""), ms)),
  ]);
}

// Allowlist: only http(s) can be suspended or restored. Always test isSuspendPage() before isBlockedUrl(),
// the suspend page is a moz-extension: URL as well.
function isBlockedUrl(url) {
  if (!url) return true;
  try {
    const protocol = new URL(url).protocol;
    return protocol !== "http:" && protocol !== "https:";
  } catch {
    return true;
  }
}

function formatTimestamp(isoString) {
  return new Date(isoString).toLocaleString("tr-TR", {
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

async function getSuspended() {
  const { suspended = {} } = await browser.storage.local.get("suspended");
  return Object.fromEntries(Object.entries(suspended).filter(([, entry]) => entry));
}

async function setSuspended(suspended) {
  await browser.storage.local.set({ suspended });
}

// The `suspended` blob is one storage key, so every change reads and rewrites all of it. All writes go through this chain,
// bare get/set pairs lose updates during a bulk suspend.
let suspendedChain = Promise.resolve();

function mutateSuspended(fn) {
  const run = suspendedChain.then(async () => {
    const suspended = await getSuspended();
    const result = await fn(suspended);
    await setSuspended(suspended);
    return result;
  });
  suspendedChain = run.then(() => {}, () => {});
  return run;
}

function deleteSuspendedEntry(uuid) {
  return mutateSuspended((suspended) => { delete suspended[uuid]; });
}

async function getBackups() {
  const { backups = [] } = await browser.storage.local.get("backups");
  return backups;
}

const BACKUP_ICONS_KEY = "backupIcons";

async function iconId(dataUrl) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(dataUrl));
  return Array.from(new Uint8Array(digest).slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}

const BACKUP_ICON_FIELDS = [["favIconUrl", "favIcon"], ["greyFavIconUrl", "greyIcon"]];

async function packTabIcons(tabs, icons, found) {
  for (const t of tabs || []) {
    for (const [field, ref] of BACKUP_ICON_FIELDS) {
      if (t[field] && t[field].startsWith("data:")) {
        t[ref] = await iconId(t[field]);
        found[t[ref]] = t[field];
        t[field] = "";
      } else if (t[ref] && icons[t[ref]]) {
        found[t[ref]] = icons[t[ref]];
      }
    }
  }
}

function trustedGreyIcon(url) {
  return typeof url === "string" && url.startsWith("data:image/") ? url : "";
}

async function restoreAsSuspended({ url, title, favIconUrl, greyFavIconUrl, pinned }, active) {
  const uuid = generateUUID();
  const grey = trustedGreyIcon(greyFavIconUrl);
  try {
    await mutateSuspended((suspended) => {
      suspended[uuid] = {
        originalUrl: url,
        title: title || url,
        favIconUrl: favIconUrl || "",
        greyFavIconUrl: grey,
        suspendedAt: new Date().toISOString(),
        windowId: null,
        lastSeen: Date.now(),
      };
    });
  } catch (err) {
    console.warn("[tab-suspender] could not write the suspended record:", err);
  }
  if (!grey) updateGreyFavicon(uuid, favIconUrl || "").catch(() => {});
  try {
    await browser.tabs.create({ url: buildSuspendUrl(uuid, url, title, favIconUrl || ""), active, pinned: Boolean(pinned) });
  } catch (err) {
    await deleteSuspendedEntry(uuid).catch(() => {});
    throw err;
  }
}

async function getBackupIcons() {
  const { [BACKUP_ICONS_KEY]: icons = {} } = await browser.storage.local.get(BACKUP_ICONS_KEY);
  return icons;
}

async function getResolvedBackups() {
  const [backups, icons] = await Promise.all([getBackups(), getBackupIcons()]);
  for (const b of backups) {
    for (const t of b.tabs || []) {
      for (const [field, ref] of BACKUP_ICON_FIELDS) {
        if (t[ref]) t[field] = icons[t[ref]] || "";
        delete t[ref];
      }
    }
  }
  return backups;
}

// The newest backups, plus the last one of each earlier day, so a loss noticed days later can still be undone.
function pruneBackups(backups) {
  const days = new Set();
  const daily = backups.slice(MAX_BACKUPS).filter((b) => {
    const day = new Date(b.timestamp).toDateString();
    if (days.has(day) || days.size >= MAX_DAILY_BACKUPS) return false;
    days.add(day);
    return true;
  });
  backups.splice(MAX_BACKUPS, Infinity, ...daily);
}

let backupsChain = Promise.resolve();

function mutateBackups(fn) {
  const run = backupsChain.then(async () => {
    const backups = await getBackups();
    const result = await fn(backups);
    if (result === false) return result;
    const saved = await getBackupIcons();
    const icons = { ...saved };
    for (;;) {
      const used = {};
      for (const b of backups) await packTabIcons(b.tabs, icons, used);
      Object.assign(icons, used);
      const usedIds = Object.keys(used);
      const iconsChanged = usedIds.length !== Object.keys(saved).length || usedIds.some((id) => !(id in saved));
      try {
        // One write for both keys, a backup must not point at an icon that was not saved.
        await browser.storage.local.set(iconsChanged ? { backups, [BACKUP_ICONS_KEY]: used } : { backups });
        return result;
      } catch (err) {
        // When storage is full, the oldest backups make room for the newest one.
        if (backups.length < 2 || !/quota/i.test(err?.message)) throw err;
        backups.pop();
      }
    }
  });
  backupsChain = run.then(() => {}, () => {});
  return run;
}

// Cap on the favicon download, a page controls this URL.
const FAVICON_MAX_BYTES = 256 * 1024;

async function toGreyscaleFavicon(favIconUrl) {
  if (!favIconUrl || (isBlockedUrl(favIconUrl) && !favIconUrl.startsWith("data:image/"))) return "";
  // withTimeout does not cancel the fetch, abort it so the download does not keep running.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FAVICON_TIMEOUT_MS);
  try {
    const response = await fetch(favIconUrl, { signal: controller.signal });
    if (!response.ok) return "";
    if (Number(response.headers.get("content-length") || 0) > FAVICON_MAX_BYTES) return "";
    const blob = await response.blob();
    if (blob.size > FAVICON_MAX_BYTES) return "";
    const image = await decodeImage(blob);

    const size = Math.min(image.width || 32, 64);
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext("2d");

    ctx.filter = "grayscale(100%) opacity(45%)";
    ctx.drawImage(image.source, 0, 0, size, size);
    image.close();
    ctx.filter = "none";

    drawPauseOverlay(ctx, size);

    const greyscaleBlob = await canvas.convertToBlob({ type: "image/png" });

    return await blobToDataUrl(greyscaleBlob);
  } catch (err) {
    console.warn("[tab-suspender] grey icon failed:", err?.name || err);
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function decodeImage(blob) {
  try {
    const bitmap = await createImageBitmap(blob);
    return { source: bitmap, width: bitmap.width, close: () => bitmap.close() };
  } catch (err) {
    // Firefox's createImageBitmap rejects SVG favicons with InvalidStateError; an <img> element decodes them.
    if (typeof Image !== "function") throw err;
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = new Image();
      img.src = objectUrl;
      await img.decode();
      return { source: img, width: img.naturalWidth || 32, close: () => {} };
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }
}

function blobToDataUrl(blob) {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => resolve("");
    reader.readAsDataURL(blob);
  });
}

// Zen re-encodes tab icons, so the blue pause icon is told apart from a grey icon by its pixels, not by its string.
async function isGreyIcon(url) {
  if (!url || !url.startsWith("data:image/")) return false;
  try {
    const image = await decodeImage(await (await fetch(url)).blob());
    const canvas = new OffscreenCanvas(16, 16);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image.source, 0, 0, 16, 16);
    image.close();
    const { data } = ctx.getImageData(0, 0, 16, 16);
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 64) continue;
      const hi = Math.max(data[i], data[i + 1], data[i + 2]);
      const lo = Math.min(data[i], data[i + 1], data[i + 2]);
      if (hi - lo > 48) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function drawPauseOverlay(ctx, canvasSize) {
  const r  = Math.round(canvasSize * 0.32);
  const cx = canvasSize - r - 1;
  const cy = canvasSize - r - 1;

  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fillStyle = "rgba(18, 18, 20, 0.88)";
  ctx.fill();

  const barW = Math.max(2, Math.round(r * 0.28));
  const barH = Math.round(r * 1.0);
  const gap  = Math.round(r * 0.22);
  const barX1 = cx - gap / 2 - barW;
  const barX2 = cx + gap / 2;
  const barY  = cy - barH / 2;

  ctx.fillStyle = "rgba(255, 255, 255, 0.92)";
  ctx.beginPath();
  ctx.roundRect(barX1, barY, barW, barH, 1);
  ctx.fill();
  ctx.beginPath();
  ctx.roundRect(barX2, barY, barW, barH, 1);
  ctx.fill();
}

const suspendingTabs      = new Set();
const discardingTabs      = new Set();

const restoringTabs = new Set();
// tabId to a timestamp before which the tab must not be discarded while a restore is navigating.
const restoringUntil   = new Map();
const RESTORE_GUARD_MS = 15_000;

function isDiscardable(t) {
  if (!t || t.discarded || t.active) return false;
  if (t.status === "loading") return false;
  if (!isSuspendPage(t.url)) return false;
  // A restore in flight still reports the suspend URL; discarding then would freeze the tab on the placeholder.
  if (t.pendingUrl && !isSuspendPage(t.pendingUrl)) return false;
  if ((restoringUntil.get(t.id) || 0) > Date.now()) return false;
  return true;
}

async function suspendTab(tab, stillWanted) {
  if (!tab || !tab.id) return { error: msg("errInvalidTab") };
  if (isSuspendPage(tab.url)) return { error: msg("errAlreadySuspended") };
  if (isBlockedUrl(tab.url)) return { error: msg("errNotSuspendable") };
  // A private tab's URL and title would be written to disk.
  if (tab.incognito) return { error: msg("errIncognito") };
  // A quick double Alt+Shift+S would create two records.
  if (suspendingTabs.has(tab.id)) return { error: msg("errSuspendInProgress") };
  suspendingTabs.add(tab.id);
  try {
    return await suspendTabUnguarded(tab, stillWanted);
  } finally {
    suspendingTabs.delete(tab.id);
  }
}

async function suspendTabUnguarded(oldTab, stillWanted) {
  const uuid        = generateUUID();
  const suspendedAt = new Date().toISOString();

  // Generate before navigating: the page reads the icon from the record on its first render, and a discarded page can no longer update it.
  let greyFavIconUrl = await withTimeout(toGreyscaleFavicon(oldTab.favIconUrl || ""), FAVICON_TIMEOUT_MS);

  // The tab may have navigated, closed or become unsuitable while the icon was prepared.
  const tab = await browser.tabs.get(oldTab.id).catch(() => null);
  if (!tab) return { error: msg("errInvalidTab") };
  if (isSuspendPage(tab.url)) return { error: msg("errAlreadySuspended") };
  if (isBlockedUrl(tab.url) || (stillWanted && !(await stillWanted(tab)))) return { error: msg("errNotSuspendable") };
  if (tab.url !== oldTab.url && tab.favIconUrl !== oldTab.favIconUrl) greyFavIconUrl = "";

  try {
    await mutateSuspended((suspended) => {
      suspended[uuid] = {
        originalUrl: tab.url,
        title: tab.title || tab.url,
        favIconUrl: tab.favIconUrl || "",
        greyFavIconUrl,
        suspendedAt,
        windowId: tab.windowId,
        lastSeen: Date.now(),
      };
    });
  } catch (err) {
    console.warn("[tab-suspender] could not write the suspended record:", err);
  }

  const suspendUrl = buildSuspendUrl(uuid, tab.url, tab.title || tab.url, tab.favIconUrl || "");
  try {
    await browser.tabs.update(tab.id, { url: suspendUrl });
  } catch (err) {
    await deleteSuspendedEntry(uuid).catch(() => {});
    throw err;
  }

  waitForTabToLoad(tab.id, suspendUrl, () => discardIfSuspended(tab.id));

  return { success: true, uuid };
}

// Discarding before the grey icon reaches the tab freezes the tab on the plain extension icon.
async function waitForTabFavicon(tab) {
  const uuid = extractUUIDFromUrl(tab.url);
  if (!uuid) return;
  const entry = (await getSuspended())[uuid];
  if (!entry?.greyFavIconUrl) return;
  const deadline = Date.now() + FAVICON_WAIT_MS;
  while (Date.now() < deadline) {
    const t = await browser.tabs.get(tab.id).catch(() => null);
    if (!t) return;
    if (await isGreyIcon(t.favIconUrl || "")) break;
    await sleep(FAVICON_POLL_MS);
  }
  await sleep(FAVICON_PERSIST_GRACE_MS);
}

async function updateGreyFavicon(uuid, favIconUrl) {
  const greyFavIconUrl = await withTimeout(toGreyscaleFavicon(favIconUrl), FAVICON_TIMEOUT_MS);
  if (!greyFavIconUrl) return;

  await mutateSuspended((suspended) => {
    if (!suspended[uuid]) return;
    suspended[uuid].greyFavIconUrl = greyFavIconUrl;
  });
}

function waitForTabToLoad(tabId, expectedUrl, callback) {
  function listener(updatedTabId, changeInfo, tab) {
    if (updatedTabId === tabId && changeInfo.status === "complete") {
      if (tab.url && tab.url.startsWith(SUSPEND_PAGE)) {
        browser.tabs.onUpdated.removeListener(listener);
        callback();
      } else {
        browser.tabs.onUpdated.removeListener(listener);
      }
    }
  }
  browser.tabs.onUpdated.addListener(listener);
}

async function discardIfSuspended(tabId) {
  if (tabId === undefined || tabId === null || discardingTabs.has(tabId)) return;
  discardingTabs.add(tabId);
  try {
    const tab = await browser.tabs.get(tabId).catch(() => null);
    if (!tab || tab.discarded || !isSuspendPage(tab.url)) return;

    await waitForTabFavicon(tab);

    const fresh = await browser.tabs.get(tabId).catch(() => null);
    if (!isDiscardable(fresh)) return;

    await browser.tabs.discard(tabId).catch(() => {});

    const after = await browser.tabs.get(tabId).catch(() => null);
    if (after && !after.discarded) {
      console.warn(`[tab-suspender] discard failed: tab ${tabId}`);
    }
  } finally {
    discardingTabs.delete(tabId);
  }
}

async function repairSuspendedRecords(tabs) {
  const now     = Date.now();
  const all     = tabs || await browser.tabs.query({});
  const visible = all.filter((t) => isSuspendPage(t.url) && extractUUIDFromUrl(t.url));
  const current = await getSuspended();
  const patches = new Map();

  for (const t of visible) {
    const uuid  = extractUUIDFromUrl(t.url);
    const entry = current[uuid];
    if (entry?.greyFavIconUrl) continue;

    const tabIcon = t.favIconUrl || "";
    let grey = (await isGreyIcon(tabIcon)) ? tabIcon : "";
    if (!grey) {
      const source = entry?.favIconUrl || new URL(t.url).searchParams.get("fav") || "";
      if (source) grey = await withTimeout(toGreyscaleFavicon(source), FAVICON_TIMEOUT_MS);
    }

    if (entry) {
      if (grey) patches.set(uuid, { greyFavIconUrl: grey });
      continue;
    }
    const originalUrl = urlParamOf(t.url);
    if (!originalUrl) continue;
    const params = new URL(t.url).searchParams;
    const ts     = params.get("ts") || "";
    patches.set(uuid, {
      originalUrl,
      title: params.get("t") || t.title || originalUrl,
      favIconUrl: params.get("fav") || "",
      greyFavIconUrl: grey,
      suspendedAt: Number.isNaN(Date.parse(ts)) ? new Date().toISOString() : ts,
      windowId: t.windowId,
    });
  }

  const stale = (e) => !e.lastSeen || now - e.lastSeen >= LAST_SEEN_REFRESH_MS;
  const needsTouch = visible.some((t) => current[extractUUIDFromUrl(t.url)] && stale(current[extractUUIDFromUrl(t.url)]))
    || Object.values(current).some((e) => !e.lastSeen);
  if (!patches.size && !needsTouch) return;

  // Making the icons takes time; a record must not come back for a tab that was restored or closed meanwhile.
  const open = (await browser.tabs.query({})).filter((t) => isSuspendPage(t.url));
  const stillSuspended = (uuid) => open.some((t) =>
    extractUUIDFromUrl(t.url) === uuid && (restoringUntil.get(t.id) || 0) <= Date.now());

  await mutateSuspended((suspended) => {
    for (const [uuid, patch] of patches) {
      if (suspended[uuid]?.greyFavIconUrl || !stillSuspended(uuid)) continue;
      suspended[uuid] = { ...(suspended[uuid] || {}), ...patch };
    }
    for (const t of visible) {
      const e = suspended[extractUUIDFromUrl(t.url)];
      if (e && stale(e)) e.lastSeen = now;
    }
    for (const e of Object.values(suspended)) if (!e.lastSeen) e.lastSeen = now;
  });
}

function runRepair() {
  return repairSuspendedRecords().catch((err) => {
    console.warn("[tab-suspender] record repair failed:", err);
  });
}

let repairTimer = null;

function scheduleRepair() {
  clearTimeout(repairTimer);
  repairTimer = setTimeout(runRepair, 1500);
}

const PLACEHOLDER_LOAD_WAIT_MS = 3000;
const GO_BACK_ANSWER_MS = 500;
const GO_BACK_POLL_MS = 50;

async function waitForTab(tabId, ms, test) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const t = await browser.tabs.get(tabId).catch(() => null);
    if (!t || await test(t)) return t;
    await sleep(GO_BACK_POLL_MS);
  }
  return null;
}

// A discarded tab shows about:blank for a moment while the browser brings it back.
const hasLeft = (t) => !isSuspendPage(t.url) && t.url !== "about:blank";

// Going back to the page's own history entry keeps its scroll position; loading the address again loses it.
async function goBackToOriginal(tab, originalUrl) {
  if (tab.discarded) await browser.tabs.reload(tab.id);
  // Not tabs.goBack(): in a discarded tab with nothing to go back to it leaves an empty page and the address is gone.
  // Asked until it answers: a reloaded tab can report "complete" before its page listens.
  let answer = null;
  await waitForTab(tab.id, PLACEHOLDER_LOAD_WAIT_MS, async (t) => {
    if (hasLeft(t)) return true;
    if (t.discarded || t.status !== "complete") return false;
    // Without the time limit a page that never answers would block the restore for good.
    answer = await withTimeout(browser.runtime.sendMessage({ action: "go-back", tabId: tab.id }).catch(() => null), GO_BACK_ANSWER_MS);
    return typeof answer === "boolean";
  });
  if (answer === false) return false;
  // Firefox has no pendingUrl, on a slow site only the loading state shows that the tab is on its way.
  const left = await waitForTab(tab.id, RESTORE_LOAD_WAIT_MS, hasLeft);
  if (left) return left.url === originalUrl;
  return (await browser.tabs.get(tab.id).catch(() => null))?.status === "loading";
}

const RESTORE_CONCURRENCY  = 5;
const RESTORE_LOAD_WAIT_MS = 5000;

async function unsuspendTabs(tabs) {
  const queue = [...tabs];
  const worker = async () => {
    for (let queued = queue.shift(); queued; queued = queue.shift()) {
      // Chromium gives a tab a new id when it is discarded, which can happen while it waits here.
      const tab = await browser.tabs.get(queued.id).catch(() => null)
        || (await browser.tabs.query({})).find((t) => t.url === queued.url);
      if (!tab || !isSuspendPage(tab.url)) continue;
      const res = await unsuspendTab(tab).catch(() => null);
      if (!res?.success) continue;
      await waitForTab(tab.id, RESTORE_LOAD_WAIT_MS, (t) => t.status === "complete" && hasLeft(t));
    }
  };
  await Promise.all(Array.from({ length: RESTORE_CONCURRENCY }, worker));
}

async function unsuspendTab(tab) {
  if (!tab || !tab.id) return { error: msg("errInvalidTab") };
  if (!isSuspendPage(tab.url)) return { error: msg("errNotSuspended") };
  // A double click must not start a second navigation, it would load the page again and lose its state.
  if (restoringTabs.has(tab.id)) return { success: true };
  restoringTabs.add(tab.id);
  try {
    return await unsuspendTabUnguarded(tab);
  } finally {
    restoringTabs.delete(tab.id);
  }
}

async function unsuspendTabUnguarded(tab) {

  const uuid = extractUUIDFromUrl(tab.url);
  if (!uuid) return { error: msg("errNoId") };

  // Waits for queued writes but writes nothing itself, a full disk must not stop a restore.
  await suspendedChain;
  const entry = (await getSuspended().catch(() => ({})))[uuid];

  // The record is not the only source of truth: the suspend URL carries the original address, so a lost record does not lose the tab.
  const originalUrl = entry?.originalUrl || urlParamOf(tab.url);

  if (!originalUrl) {
    await browser.tabs.update(tab.id, { url: "about:newtab" });
    return { error: msg("errNoOriginalUrl") };
  }

  restoringUntil.set(tab.id, Date.now() + RESTORE_GUARD_MS);
  if (!(await goBackToOriginal(tab, originalUrl).catch(() => false))) await browser.tabs.update(tab.id, { url: originalUrl });

  try {
    if (!(await uuidInUseElsewhere(uuid, tab.id))) await deleteSuspendedEntry(uuid);
  } catch (err) {
    console.warn("[tab-suspender] could not remove the suspended record:", err);
  }

  return { success: true };
}

browser.commands.onCommand.addListener(async (command) => {
  if (command !== "toggle-suspend") return;

  const highlighted = await browser.tabs.query({ highlighted: true, currentWindow: true });
  if (!highlighted.length) return;

  if (highlighted.length > 1) {
    const allSuspended = highlighted.every((tab) => isSuspendPage(tab.url));

    if (allSuspended) await unsuspendTabs(highlighted);
    else await Promise.allSettled(highlighted.map((tab) => (isSuspendPage(tab.url) ? null : suspendTab(tab))));
  } else {
    const tab = highlighted[0];
    if (isSuspendPage(tab.url)) {
      await unsuspendTab(tab);
    } else {
      await suspendTab(tab);
    }
  }
});

browser.runtime.onMessage.addListener(async (message, sender) => {
  if (sender.id !== browser.runtime.id) return { error: msg("errUnknownSender") };
  const { action } = message;

  // The three actions of suspend/gestures.js. Reloading a suspended tab means restoring it.
  if (action === "closeTabFocusNext" || action === "newTabAfterCurrent" || action === "reload") {
    const { tab } = sender;
    if (!tab) return { error: msg("errNoSenderTab") };
    if (action === "reload") return await unsuspendTab(tab);
    if (action === "newTabAfterCurrent") {
      await browser.tabs.create({ windowId: tab.windowId, openerTabId: tab.id, index: tab.index + 1 });
      return { success: true };
    }
    const tabs = (await browser.tabs.query({ windowId: tab.windowId })).sort((a, b) => a.index - b.index);
    const at = tabs.findIndex((t) => t.id === tab.id);
    const next = tabs[at + 1] || tabs[at - 1];
    if (next) await browser.tabs.update(next.id, { active: true }).catch(() => {});
    await browser.tabs.remove(tab.id);
    return { success: true };
  }

  if (action === "unsuspend") {
    const tab = sender.tab;
    if (!tab) return { error: msg("errNoSenderTab") };
    return await unsuspendTab(tab);
  }

  if (action === "repair-record") {
    if (!sender.tab) return { error: msg("errNoSenderTab") };
    await repairSuspendedRecords([sender.tab]);
    return { success: true };
  }

  if (action === "suspend-active") {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab) return { error: msg("errNoActiveTab") };
    return await suspendTab(tab);
  }

  if (action === "get-suspended-list") {
    const suspended = await getSuspended();
    return { suspended };
  }

  if (action === "get-backups") {
    const backups = await getResolvedBackups();
    return { backups };
  }

  if (action === "create-backup-now") {
    await createBackup();
    return { success: true };
  }

  if (action === "restore-tab") {
    const { url, asSuspended } = message;
    if (isBlockedUrl(url)) return { error: msg("errCannotRestore") };
    if (asSuspended) {
      await restoreAsSuspended(message, true);
    } else {
      await browser.tabs.create({ url });
    }
    return { success: true };
  }

  if (action === "restore-all-backup") {
    const { tabs } = message;
    let failed = 0;
    for (const t of tabs) {
      if (isBlockedUrl(t.url)) continue;
      try {
        if (t.suspended) {
          await restoreAsSuspended(t, false);
        } else {
          await browser.tabs.create({ url: t.url, active: false, pinned: Boolean(t.pinned) });
        }
      } catch (err) {
        failed++;
        console.warn("[tab-suspender] could not open a tab from the backup:", err);
      }
    }
    return failed ? { error: msg("errCannotRestore") } : { success: true };
  }

  if (action === "delete-backup") {
    const { timestamp } = message;
    if (!timestamp) return { error: msg("errMissingTimestamp") };
    await mutateBackups((backups) => {
      const at = backups.findIndex((b) => b.timestamp === timestamp);
      if (at !== -1) backups.splice(at, 1);
    });
    return { success: true };
  }

  if (action === "unsuspend-all") {
    const allTabs      = await browser.tabs.query({});
    const suspendedTabs = allTabs.filter(t => isSuspendPage(t.url));
    await unsuspendTabs(suspendedTabs);
    return { success: true, count: suspendedTabs.length };
  }

  if (action === "get-stats") {
    const allTabs       = await browser.tabs.query({});
    const suspendedTabs = allTabs.filter(t => isSuspendPage(t.url));
    return {
      totalTabs:      allTabs.length,
      suspendedCount: suspendedTabs.length,
      activeTabs:     allTabs.length - suspendedTabs.length,
    };
  }

  if (action === "get-all-tabs-for-export") {
    const [allTabs, suspended] = await Promise.all([
      browser.tabs.query({}),
      getSuspended(),
    ]);

    const tabs = allTabs.filter(tab => !tab.incognito).map(tab => {
      if (isSuspendPage(tab.url)) {
        const uuid  = extractUUIDFromUrl(tab.url);
        const entry = uuid ? suspended[uuid] : null;
        let url   = entry?.originalUrl || "";
        let title = entry?.title       || "";

        if (!url) {
          try {
            const params = new URL(tab.url).searchParams;
            url   = params.get("url") || "";
            title = params.get("t") || "" || url;
          } catch {}
        }

        return {
          url:       url || tab.url,
          title:     title || tab.title,
          suspended: true,
          pinned:    tab.pinned,
          windowId:  tab.windowId,
        };
      }
      return {
        url:       tab.url,
        title:     tab.title,
        suspended: false,
        pinned:    tab.pinned,
        windowId:  tab.windowId,
      };
    }).filter(t => !isBlockedUrl(t.url));

    return { tabs };
  }

  if (action === "get-auto-suspend-settings") {
    const settings = await getAutoSuspendSettings();
    return { settings };
  }

  if (action === "set-auto-suspend-settings") {
    const { settings } = message;
    await browser.storage.local.set({ autoSuspend: settings });
    await ensureAutoSuspendAlarm(settings);
    return { success: true };
  }

  if (action === "get-backup-settings") {
    const backupIntervalMinutes = await getBackupIntervalMinutes();
    return { backupIntervalMinutes };
  }

  if (action === "set-backup-settings") {
    const requested = parseInt(message.backupIntervalMinutes, 10);
    const backupIntervalMinutes = Number.isFinite(requested)
      ? Math.min(MAX_BACKUP_INTERVAL_MINUTES, Math.max(MIN_BACKUP_INTERVAL_MINUTES, requested))
      : DEFAULT_BACKUP_INTERVAL_MINUTES;
    await browser.storage.local.set({ backupIntervalMinutes });
    await ensureBackupAlarm();
    return { success: true, backupIntervalMinutes };
  }
});

async function createBackup() {
  const [allTabs, suspended] = await Promise.all([
    browser.tabs.query({}),
    getSuspended(),
  ]);

  const tabSnapshots = allTabs.filter((tab) => !tab.incognito).map((tab) => {
    if (isSuspendPage(tab.url)) {
      const uuid  = extractUUIDFromUrl(tab.url);
      const entry = uuid ? suspended[uuid] : null;

      let originalUrl = entry?.originalUrl || "";
      let title       = entry?.title       || "";

      if (!originalUrl) {
        try {
          const params = new URL(tab.url).searchParams;
          originalUrl  = params.get("url") || "";
          title        = params.get("t") || "" || originalUrl;
        } catch {}
      }

      return {
        url:       originalUrl || tab.url,
        title:     title || tab.title || originalUrl,
        favIconUrl: entry?.favIconUrl || "",
        greyFavIconUrl: entry?.greyFavIconUrl || "",
        suspended: true,
        pinned:    tab.pinned,
        windowId:  tab.windowId,
      };
    }
    return {
      url:       tab.url,
      title:     tab.title || tab.url,
      favIconUrl: tab.favIconUrl || "",
      suspended: false,
      pinned:    tab.pinned,
      windowId:  tab.windowId,
    };
  });

  const filteredTabs = tabSnapshots.filter((t) => !isBlockedUrl(t.url));

  // Suspended tabs in other Zen workspaces are invisible to tabs.query; their records keep them in the backup.
  const visibleUUIDs = new Set(allTabs.filter((t) => isSuspendPage(t.url)).map((t) => extractUUIDFromUrl(t.url)));
  for (const [uuid, entry] of Object.entries(suspended)) {
    if (visibleUUIDs.has(uuid) || isBlockedUrl(entry.originalUrl)) continue;
    filteredTabs.push({
      url:       entry.originalUrl,
      title:     entry.title || entry.originalUrl,
      favIconUrl: entry.favIconUrl || "",
      greyFavIconUrl: entry.greyFavIconUrl || "",
      suspended: true,
      pinned:    false,
      windowId:  null,
    });
  }

  const snapshot = {
    timestamp: new Date().toISOString(),
    tabCount:  filteredTabs.length,
    tabs:      filteredTabs,
  };

  await mutateBackups(async (backups) => {
    const latest = backups[0];
    if (latest && !latest.isOrphanedSession) {
      const packed = structuredClone(snapshot.tabs);
      await packTabIcons(packed, {}, {});
      if (JSON.stringify(latest.tabs) === JSON.stringify(packed)) return false;
    }
    backups.unshift(snapshot);
    pruneBackups(backups);
  });
}

async function getBackupIntervalMinutes() {
  const { backupIntervalMinutes = DEFAULT_BACKUP_INTERVAL_MINUTES } =
    await browser.storage.local.get("backupIntervalMinutes");
  return backupIntervalMinutes;
}

async function ensureBackupAlarm() {
  const minutes  = await getBackupIntervalMinutes();
  const existing = await browser.alarms.get(BACKUP_ALARM);
  // alarms.create with an existing name resets its countdown, so recreating it on every wake-up would stop periodic backups from ever firing.
  if (existing && existing.periodInMinutes === minutes) return;
  browser.alarms.create(BACKUP_ALARM, {
    periodInMinutes: minutes,
    delayInMinutes:  minutes,
  });
}

browser.alarms.onAlarm.addListener(async (alarm) => {
  await ensureInitialized();

  if (alarm.name === BACKUP_ALARM) {
    await runRepair();
    await createBackup();
    await detectOrphanedSuspended();
  }
  if (alarm.name === ORPHAN_STARTUP_ALARM) {
    await runRepair();
    await detectOrphanedSuspended();
  }
  if (alarm.name === AUTO_SUSPEND_ALARM) await autoSuspendCheck();
});

async function getAutoSuspendSettings() {
  const { autoSuspend = { enabled: false, thresholdMinutes: 30 } } =
    await browser.storage.local.get("autoSuspend");
  return autoSuspend;
}

async function ensureAutoSuspendAlarm(settings) {
  const existing = await browser.alarms.get(AUTO_SUSPEND_ALARM);
  if (settings.enabled && !existing) {
    browser.alarms.create(AUTO_SUSPEND_ALARM, {
      periodInMinutes: AUTO_SUSPEND_CHECK_INTERVAL,
      delayInMinutes:  AUTO_SUSPEND_CHECK_INTERVAL,
    });
  } else if (!settings.enabled && existing) {
    await browser.alarms.clear(AUTO_SUSPEND_ALARM);
  }
}

function isIdle(tab, state, threshold) {
  if (tab.pinned)              return false;
  // tab.active is live, so every window keeps its own active tab.
  if (tab.active)              return false;
  if (tab.audible)             return false;
  if (tab.discarded)           return false;
  if (tab.incognito)           return false;
  if (isSuspendPage(tab.url))  return false;
  if (isBlockedUrl(tab.url))   return false;

  const lastActive = state.lastActive[tab.id];
  return lastActive !== undefined && Date.now() - lastActive >= threshold;
}

async function autoSuspendCheck() {
  const settings = await getAutoSuspendSettings();
  if (!settings.enabled) return;

  const threshold = settings.thresholdMinutes * 60 * 1000;
  const allTabs   = await browser.tabs.query({});
  const state     = await readTabState();

  for (const tab of allTabs) {
    if (!isIdle(tab, state, threshold)) continue;
    // Suspending the tabs before this one takes time, so the tab is checked again right before it is replaced.
    await suspendTab(tab, async (fresh) => isIdle(fresh, await readTabState(), threshold))
      .catch((err) => console.warn("[tab-suspender] automatic suspension failed:", err));
  }
}

async function detectOrphanedSuspended() {
  const allTabs = await browser.tabs.query({});
  const suspended = await mutateSuspended((s) => s);

  const openUUIDs = new Set();
  for (const tab of allTabs) {
    if (isSuspendPage(tab.url)) {
      const uuid = extractUUIDFromUrl(tab.url);
      if (uuid) openUUIDs.add(uuid);
    }
  }

  const cutoff   = Date.now() - ORPHAN_MIN_AGE_MS;
  const now      = Date.now();
  const orphaned = Object.entries(suspended).filter(([uuid, entry]) =>
    !openUUIDs.has(uuid) && new Date(entry.suspendedAt).getTime() < cutoff
    && entry.lastSeen && now - entry.lastSeen >= ORPHAN_UNSEEN_MS);
  if (orphaned.length === 0) return;

  const orphanedTabs = orphaned.filter(([, entry]) => !isBlockedUrl(entry.originalUrl)).map(([, entry]) => ({
    url:       entry.originalUrl,
    title:     entry.title,
    favIconUrl: entry.favIconUrl || "",
    greyFavIconUrl: entry.greyFavIconUrl || "",
    suspended: true,
    pinned:    false,
    windowId:  null,
  }));

  const snapshot = {
    timestamp:         new Date().toISOString(),
    tabCount:          orphanedTabs.length,
    tabs:              orphanedTabs,
    isOrphanedSession: true,
  };

  await mutateBackups((backups) => {
    backups.unshift(snapshot);
    pruneBackups(backups);
  });

  await mutateSuspended((current) => {
    for (const [uuid] of orphaned) delete current[uuid];
  });
}

// Firefox unloads an idle background script and reruns it from the top later, but onInstalled and onStartup do not fire again.
// Module variables would be lost, so idle clocks live in storage.session (memory only, cleared when the browser closes).
const TAB_STATE_KEY = "tabState";

function emptyTabState() {
  return { urls: {}, lastActive: {}, activeTabId: null };
}

async function readTabState() {
  try {
    const got = await browser.storage.session.get(TAB_STATE_KEY);
    return { ...emptyTabState(), ...(got?.[TAB_STATE_KEY] || {}) };
  } catch {
    return emptyTabState();
  }
}

// Listeners fire concurrently; the chain keeps read-modify-write steps from overwriting each other.
let tabStateChain = Promise.resolve();

function mutateTabState(fn) {
  tabStateChain = tabStateChain.then(async () => {
    const state = await readTabState();
    fn(state);
    await browser.storage.session.set({ [TAB_STATE_KEY]: state });
    return state;
  }).catch(() => {});
  return tabStateChain;
}

function forgetTab(st, tabId) {
  delete st.urls[tabId];
  delete st.lastActive[tabId];
}

browser.tabs.onActivated.addListener(async ({ tabId, previousTabId = null }) => {
  await ensureInitialized();

  await mutateTabState((st) => {
    // Firefox names the tab left in this window; activeTabId may belong to another window.
    previousTabId ??= st.activeTabId;
    st.activeTabId = tabId;
    st.lastActive[tabId] = Date.now();
    if (previousTabId !== null && previousTabId !== tabId) st.lastActive[previousTabId] = Date.now();
  });

  if (previousTabId !== null && previousTabId !== tabId) {
    discardIfSuspended(previousTabId);
  }
  // A workspace switch activates a tab and is the first time the extension can see that workspace's tabs.
  scheduleRepair();
});

browser.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  const urlChanged = Boolean(changeInfo.url || changeInfo.status === "complete");
  if (!urlChanged) return;

  let previousUrl;
  await mutateTabState((st) => {
    previousUrl = st.urls[tabId];
    if (tab.url) st.urls[tabId] = tab.url;
  });

  // The user went back from the placeholder with the browser's own button or a gesture.
  if (isSuspendPage(previousUrl) && tab.url && tab.url === urlParamOf(previousUrl)) {
    const uuid = extractUUIDFromUrl(previousUrl);
    if (uuid && !(await uuidInUseElsewhere(uuid, tabId))) await deleteSuspendedEntry(uuid).catch(() => {});
  }
});

browser.tabs.onCreated.addListener(async (tab) => {
  await mutateTabState((st) => {
    if (tab.url) st.urls[tab.id] = tab.url;
    st.lastActive[tab.id] = Date.now();
  });
});

browser.tabs.onRemoved.addListener(async (tabId, removeInfo) => {
  await ensureInitialized();

  if (removeInfo.isWindowClosing) {
    await mutateTabState((st) => forgetTab(st, tabId));
    return;
  }

  // Read and delete in one step, a separate read can miss a queued write.
  let cachedUrl;
  await mutateTabState((st) => {
    cachedUrl = st.urls[tabId];
    forgetTab(st, tabId);
  });

  if (cachedUrl && isSuspendPage(cachedUrl)) {
    const uuid = extractUUIDFromUrl(cachedUrl);
    if (uuid && !(await uuidInUseElsewhere(uuid, tabId))) {
      await mutateSuspended((suspended) => { delete suspended[uuid]; });
    }
  }
});

async function initialize() {
  await ensureBackupAlarm();

  const autoSuspendSettings = await getAutoSuspendSettings();
  await ensureAutoSuspendAlarm(autoSuspendSettings);

  const allTabs = await browser.tabs.query({});
  const now = Date.now();

  await mutateTabState((st) => {
    for (const tab of allTabs) {
      if (tab.url) st.urls[tab.id] = tab.url;
      // Never overwrite: this reruns on every wake-up, and resetting idle clocks would keep automatic suspension from ever firing.
      if (st.lastActive[tab.id] === undefined) st.lastActive[tab.id] = now;
      if (tab.active && st.activeTabId === null) st.activeTabId = tab.id;
    }
  });
}

// Only on install and startup: on every wake-up it would drop the record of a tab that closed while the script was unloaded.
async function pruneDeadTabState() {
  const allTabs = await browser.tabs.query({});
  await mutateTabState((st) => {
    const live = new Set(allTabs.map((t) => String(t.id)));
    for (const key of Object.keys(st.lastActive)) {
      if (!live.has(key)) {
        delete st.lastActive[key];
        delete st.urls[key];
      }
    }
  });
}

// Every listener that touches tab state awaits this first. Safe to call repeatedly.
let initPromise = null;

function ensureInitialized() {
  if (!initPromise) {
    initPromise = initialize().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

browser.runtime.onInstalled.addListener(async () => {
  // Runs before any click: loading a suspended page replaces the session icon that a lost record is rebuilt from.
  runRepair();
  await ensureInitialized();
  await pruneDeadTabState();
  await setupContextMenus();
});

browser.runtime.onStartup.addListener(async () => {
  runRepair();
  await ensureInitialized();
  await pruneDeadTabState();
  await setupContextMenus();
  // Session restore may still be adding tabs; scanning now could delete valid records, so the scan runs from an alarm.
  browser.alarms.create(ORPHAN_STARTUP_ALARM, { delayInMinutes: 1 });
});

async function setupContextMenus() {
  await browser.menus.removeAll();

  browser.menus.create({
    id: "root",
    title: "Tab Suspender",
    contexts: ["page", "tab"],
  });

  browser.menus.create({
    id: "toggle-suspend",
    parentId: "root",
    title: msg("menuSuspend"),
    contexts: ["page", "tab"],
  });

  browser.menus.create({
    id: "sep-1",
    parentId: "root",
    type: "separator",
    contexts: ["page", "tab"],
  });

  browser.menus.create({
    id: "backup-now",
    parentId: "root",
    title: msg("menuBackupNow"),
    contexts: ["page", "tab"],
  });

  browser.menus.create({
    id: "open-popup",
    parentId: "root",
    title: msg("menuShowBackups"),
    contexts: ["page", "tab"],
  });
}

browser.menus.onShown.addListener(async (info, tab) => {
  if (!tab) return;

  const suspended = isSuspendPage(tab.url);

  await browser.menus.update("toggle-suspend", {
    title: suspended ? msg("menuRestore") : msg("menuSuspend"),
  });

  browser.menus.refresh();
});

browser.menus.onClicked.addListener(async (info, tab) => {
  const { menuItemId } = info;

  if (menuItemId === "toggle-suspend") {
    if (!tab) return;
    if (isSuspendPage(tab.url)) {
      await unsuspendTab(tab);
    } else {
      await suspendTab(tab);
    }
    return;
  }

  if (menuItemId === "backup-now") {
    await createBackup();
    return;
  }

  if (menuItemId === "open-popup") {
    browser.action.openPopup().catch(() => {});
    return;
  }
});
