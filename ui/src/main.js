import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
// The addon's "module" entry points at a file the beta package doesn't ship;
// import the actual bundle path instead.
import { CanvasAddon } from "@xterm/addon-canvas/lib/xterm-addon-canvas.mjs";
import { SerializeAddon } from "@xterm/addon-serialize";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import "@xterm/xterm/css/xterm.css";
import "./styles.css";
import "./chrome.css";
import "./extensions.css";
import { createExtensionsUi } from "./extensions-ui.js";
import { icon, mountIcons } from "./icons.js";
import { THEMES, getTheme } from "./themes.js";
import { getPlainSelection } from "./selection.js";
import { createPasteController } from "./paste-confirmation.js";
import { createCloseConfirmation } from "./close-confirmation.js";
import { createTerminalSearch, isSearchShortcut, SEARCH_HIGHLIGHT_LIMIT } from "./terminal-search.js";
import { createSessionOptions, sessionMetadata, sessionGroups, SESSION_COLORS, insertAfter } from "./session-management.js";
import { createNotifications, createNotificationOutput } from "./notifications.js";
import { createSessionPersistence, serializeSessionBuffer } from "./session-persistence.js";
import { createLaunchProfiles, PROFILE_SHELLS } from "./launch-profiles.js";
import { createLaunchMenu } from "./launch-menu.js";
import { normalizeLayouts, layoutFor, leafIds, splitSession, detachSession, movePane, paneDropTarget, canSplitSession, layoutGeometry,
  neighborPane, paneShortcut, MAX_PANES, MIN_PANE_WIDTH, MIN_PANE_HEIGHT, isSplitChild, isSplitParent, splitIndentLevel } from "./pane-layout.js";
import { createPaneView } from "./pane-view.js";
import { syncTerminalViewport, claimLiveScreenInput } from "./terminal-viewport.js";
import { attachScrollToBottom, updateScrollToBottom } from "./scroll-to-bottom.js";
import { attachTuiMouse, preserveSelectionOnMouseReports } from "./tui-mouse.js";
import { attachMirrorPan, layoutMirrorViewport, setMirrorSize, syncWheelMode } from "./mirror-viewport.js";
import { SynchronizedOutputAddon } from "./synchronized-output.js";
import { createShortcuts } from "./shortcuts.js";
import { createMobileKeys, MOBILE_KEY_SEQUENCES } from "./mobile-keys.js";
import { WRITE_CHUNK, chunkText } from "./write-chunk.js";
import { shouldStoreAsFile, PASTE_FILE_STORE_TIMEOUT_MS, pasteTextForClipboard, formatPastedPath } from "./paste-file.js";
import { normalizeGatewaySettings, gatewayStatusText, gatewayConnectHint, generateGatewayToken, normalizeMirrorUrl, mirrorStatusText } from "./gateway-settings.js";
import { updateProgressView } from "./update-progress.js";
import { init as initI18n, t } from "./i18n.js";

mountIcons(document);

const tabsEl = document.getElementById("tabs");
const panesEl = document.getElementById("panes");
const emptyEl = document.getElementById("empty");
const newTabBtn = document.getElementById("new-tab");
const newTabArrowBtn = document.getElementById("new-tab-arrow");
const emptyNewBtn = document.getElementById("empty-new");
const updateBar = document.getElementById("update-bar");
const updateText = document.getElementById("update-text");
const updateProgress = document.getElementById("update-progress");
const updateProgressFill = document.getElementById("update-progress-fill");
const updateApply = document.getElementById("update-apply");
const updateClose = document.getElementById("update-close");
let updateHideTimer = 0;
const versionBtn = document.getElementById("app-version");
const appEl = document.getElementById("app");
const settingsEl = document.getElementById("settings");
const settingsBtn = document.getElementById("settings-btn");
const searchBtn = document.getElementById("search-btn");
const settingsClose = document.getElementById("settings-close");
const collapseBtn = document.getElementById("collapse-btn");
const themeGrid = document.getElementById("theme-grid");
const fontFamilyEl = document.getElementById("font-family");
const fontSizeEl = document.getElementById("font-size");
const fontSizeValue = document.getElementById("font-size-value");
const zoomValue = document.getElementById("zoom-value");
const sessionDensityEl = document.getElementById("session-density");
const hardwareRenderingEl = document.getElementById("hardware-rendering");
const mobileFitModeEl = document.getElementById("mobile-fit-mode");
const languageEl = document.getElementById("language");
const gatewayEnabledEl = document.getElementById("gateway-enabled");
const gatewayPortEl = document.getElementById("gateway-port");
const gatewayTokenEl = document.getElementById("gateway-token");
const gatewayStatusEl = document.getElementById("gateway-status");
const gatewayHintEl = document.getElementById("gateway-hint");
const gatewayCopyBtn = document.getElementById("gateway-copy");
const gatewayRegenBtn = document.getElementById("gateway-regen");
const mirrorUrlEl = document.getElementById("mirror-url");
const mirrorTokenEl = document.getElementById("mirror-token");
const mirrorConnectBtn = document.getElementById("mirror-connect");
const mirrorDiscoverBtn = document.getElementById("mirror-discover");
const mirrorPeersEl = document.getElementById("mirror-peers");
const mirrorRefreshBtn = document.getElementById("mirror-refresh");
const mirrorDisconnectBtn = document.getElementById("mirror-disconnect");
const mirrorStatusEl = document.getElementById("mirror-status");
const mirrorBarEl = document.getElementById("mirror-bar");
const mirrorBarLabelEl = document.getElementById("mirror-bar-label");
const mirrorBarNewBtn = document.getElementById("mirror-bar-new");
const mirrorBarRefreshBtn = document.getElementById("mirror-bar-refresh");
const mirrorBarDisconnectBtn = document.getElementById("mirror-bar-disconnect");
const bgPick = document.getElementById("bg-pick");
const bgClear = document.getElementById("bg-clear");
const bgOpacityEl = document.getElementById("bg-opacity");
const bgOpacityValue = document.getElementById("bg-opacity-value");
const shortcuts = createShortcuts({ root: document.getElementById("shortcut-settings"), post });
const extensions = createExtensionsUi({ post });
window.addEventListener("pagehide", () => { void extensions.dispose(); }, { once: true });
const sessionFilter = document.getElementById("session-filter");
const hiddenSessionsBtn = document.getElementById("hidden-sessions");
const notificationStatus = document.getElementById("notification-status");
let showHiddenSessions = false;

const tabs = [];
// Dev/automation only: CDP tests reach tab.term to inject terminal output.
// Vite replaces import.meta.env.DEV with false in production builds and the
// minifier dead-code-eliminates this block. Optional chaining keeps the raw
// test harness (no import.meta.env) from throwing.
if (import.meta.env?.DEV) window.__tvTabs = tabs;
let activeId = null;
let layouts = [];
let shellName = "PowerShell";
let buildNumber = 22621;
let nextIndex = 1;
let appVersion = "";
let updateSupported = false;
let fitTimer = 0;
let fitRaf = 0;
let ignoreFitUntil = 0;
let readyForPersist = false;
const pendingRemoteSessions = new Map();
const clipboardWaiters = new Map();
const pasteFileWaiters = new Map();
const mobileUploads = new Map();
let lastClipboardWasEmpty = false;
let lastPasteStoreError = "";
let pendingDomPasteText = null;
let draggedTabId = null;
let draggedSource = null;
let activePaneDrop = null;

const settings = {
  themeId: "midnight",
  fontFamily: "Cascadia Code, Cascadia Mono, Roboto Mono, Droid Sans Mono, Noto Sans Mono, Consolas, Courier New, monospace",
  fontSize: 14,
  zoom: 0,
  sidebarCollapsed: false,
  sessionDensity: "standard",
  hardwareRendering: true,
  mobileFitMode: true,
  backgroundPath: null,
  backgroundOpacity: 0.25,
  gatewayEnabled: true,
  gatewayPort: 5454,
  gatewayToken: "",
  mirrorUrl: "",
  mirrorToken: "",
  mirrorTailnet: false,
  language: "ru"
};
initI18n(settings.language);
let gatewayState = null;
let mirrorState = { status: "disconnected", sessions: [] };
let mirrorPeersState = { loading: false, peers: [], error: "" };

const pasteController = createPasteController({
  dialog: document.getElementById("paste-confirmation"),
  readClipboard: readClipboardForPaste,
  canPaste: (tab) => tabs.includes(tab) && tab.id === activeId && !tab.exited && !closeController.isOpen && !sessionOptions.isOpen && !launchProfiles.isOpen && !launchMenu.isOpen,
  beforePaste: (tab) => {
    reclaimMobileFit(tab);
    claimLiveScreenInput(tab.term, tab.host, { swallow: false });
  },
  restoreFocus: () => focusTerminal()
});

const searchController = createTerminalSearch({
  panel: document.getElementById("terminal-search"),
  onVisibilityChange: (tab) => scheduleFit(tab, true)
});

const closeController = createCloseConfirmation({
  dialog: document.getElementById("close-confirmation"),
  canClose: (tab) => tabs.includes(tab),
  onConfirm: removeTab,
  // A clipboard request started just before closing must not open a second dialog.
  onShow: () => pasteController.cancel(currentTab()),
  restoreFocus: (previous) => {
    if (searchController.isOpen && previous?.isConnected && searchController.contains(previous)) {
      previous.focus({ preventScroll: true });
    } else {
      focusTerminal();
    }
  }
});

const notifications = createNotifications({
  isKnown: (tab) => tabs.includes(tab),
  isActive: (tab) => tab.id === activeId && !tab.hidden,
  sound: (tab) => post({ type: "bell", id: tab.id }),
  changed: (tab) => {
    patchTabRow(tab);
    updateSessionSwitcher();
    notificationStatus.textContent = tab.attention
      ? t("SignalFromSession", { title: (tab.customTitle || tab.title).slice(0, 160) }) : "";
  }
});

const sessionOptions = createSessionOptions({
  dialog: document.getElementById("session-options"),
  getSessions: () => tabs,
  onSave: (tab, values, action) => {
    Object.assign(tab, values);
    if (action !== "hide") { renderTabs(); persistSessions(); }
  },
  onHide: hideTab,
  onRefreshEnv: refreshEnvironment,
  restoreFocus: () => {
    const tab = currentTab();
    if (tab) focusTerminal(tab);
    else (tabsEl.querySelector(".tab") || emptyNewBtn).focus();
  }
});

const launchProfiles = createLaunchProfiles({
  dialog: document.getElementById("launch-profiles"), post,
  onLaunch: (options) => newTab(options),
  onChanged: () => launchMenu.refreshProfiles(),
  restoreFocus: () => {
    const tab = currentTab();
    if (tab) focusTerminal(tab);
    else document.getElementById("launch-profiles-btn").focus();
  }
});

const launchMenu = createLaunchMenu({
  dialog: document.getElementById("launch-menu"), trigger: document.getElementById("launch-profiles-btn"), post,
  getProfiles: () => launchProfiles.profiles,
  onLaunch: options => newTab(options), onEdit: id => launchProfiles.open(id)
});

// Mobile-only key bar (Esc/Tab/arrows/modifiers). Hidden on desktop via data-mobile-only.
const mobileKeys = createMobileKeys({
  root: document.getElementById("mobile-keys"),
  handle: document.getElementById("mobile-keys-handle"),
  send: (key) => {
    if (isModalOpen()) return;
    const tab = currentTab();
    const data = MOBILE_KEY_SEQUENCES[key];
    if (!tab || tab.exited || !data) return;
    reclaimMobileFit(tab);
    post({ type: "write", id: tab.id, data });
  }
});

const mobileUploadDialog = document.getElementById("mobile-upload-menu");
const mobileUploadBtn = document.getElementById("mobile-upload-btn");
const paneUploadBtn = document.getElementById("pane-upload-btn");
const keysUploadBtn = document.getElementById("keys-upload-btn");
const mobileUploadButtons = [mobileUploadBtn, paneUploadBtn, keysUploadBtn].filter(Boolean);
let mobileUploadTrigger = null;

function isModalOpen() {
  return pasteController.isOpen || closeController.isOpen || sessionOptions.isOpen || launchProfiles.isOpen || launchMenu.isOpen || Boolean(mobileUploadDialog?.open);
}

function syncMobileUploadLabels() {
  const titleEl = document.getElementById("mobile-upload-title");
  if (titleEl) titleEl.textContent = t("Upload_MenuTitle");
  const items = {
    gallery: [t("Upload_Gallery"), t("Upload_GalleryHint")],
    camera: [t("Upload_Camera"), t("Upload_CameraHint")],
    file: [t("Upload_File"), t("Upload_FileHint")],
    clipboard: [t("Upload_Clipboard"), t("Upload_ClipboardHint")]
  };
  for (const [key, [label, hint]] of Object.entries(items)) {
    const labelEl = mobileUploadDialog?.querySelector(`[data-upload-label="${key}"]`);
    const hintEl = mobileUploadDialog?.querySelector(`[data-upload-hint="${key}"]`);
    if (labelEl) labelEl.textContent = label;
    if (hintEl) hintEl.textContent = hint;
  }
  updateUploadButtons();
}

function updateUploadButtons() {
  const tab = currentTab();
  const busy = mobileUploads.size > 0;
  const disabled = !tab || Boolean(tab.exited) || busy;
  const label = busy ? t("Upload_UploadingGeneric") : t("Upload_Button");
  const aria = busy ? t("Upload_UploadingGeneric") : t("Upload_ButtonAria");
  for (const btn of mobileUploadButtons) {
    btn.disabled = disabled;
    btn.dataset.uploading = String(busy);
    btn.title = aria;
    btn.setAttribute("aria-label", aria);
    const textEl = btn.querySelector(".mobile-upload-label, .action-label");
    if (textEl) textEl.textContent = label;
  }
}

function openMobileUploadMenu(trigger) {
  if (!mobileUploadDialog || isModalOpen() || !settingsEl.classList.contains("hidden")) return;
  const tab = currentTab();
  if (!tab || tab.exited || mobileUploads.size > 0) return;
  pasteController.cancel(tab);
  searchController.close({ focus: false });
  mobileUploadTrigger = trigger || null;
  for (const btn of mobileUploadButtons) btn.setAttribute("aria-expanded", "true");
  mobileUploadDialog.showModal();
  mobileUploadDialog.querySelector(".launch-item")?.focus({ preventScroll: true });
}

function closeMobileUploadMenu({ focus = true } = {}) {
  if (mobileUploadDialog?.open) mobileUploadDialog.close();
  for (const btn of mobileUploadButtons) btn.setAttribute("aria-expanded", "false");
  const trigger = mobileUploadTrigger;
  mobileUploadTrigger = null;
  if (focus) {
    if (!isMobileUi() && currentTab()) focusTerminal();
    else if (trigger?.isConnected && trigger.getClientRects().length > 0 && !trigger.disabled) trigger.focus({ preventScroll: true });
  }
}

if (mobileUploadDialog) {
  for (const btn of mobileUploadButtons) {
    btn.addEventListener("click", (event) => {
      event.stopPropagation();
      openMobileUploadMenu(btn);
    });
  }
  mobileUploadDialog.querySelector("[data-upload-close]")?.addEventListener("click", () => closeMobileUploadMenu());
  mobileUploadDialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    closeMobileUploadMenu();
  });
  mobileUploadDialog.addEventListener("click", (event) => {
    if (event.target === mobileUploadDialog) closeMobileUploadMenu();
  });
  mobileUploadDialog.addEventListener("keydown", (event) => event.stopPropagation());
  for (const item of mobileUploadDialog.querySelectorAll("[data-upload-source]")) {
    item.addEventListener("click", async () => {
      const source = item.dataset.uploadSource;
      closeMobileUploadMenu({ focus: false });
      const tab = currentTab();
      if (!tab || tab.exited) return;
      if (source === "clipboard") {
        reclaimMobileFit(tab);
        lastClipboardWasEmpty = false;
        lastPasteStoreError = "";
        await pasteController.request(tab);
        if (lastClipboardWasEmpty && !lastPasteStoreError) {
          tab.cwdNotice = t("Upload_ClipboardEmpty");
          renderCwdNotice();
        }
        return;
      }
      const requestId = uuid();
      mobileUploads.set(requestId, { tabId: tab.id, fileName: "" });
      updateUploadButtons();
      post({ type: "mobile-upload-file", requestId, id: tab.id, source });
    });
  }
}

const paneToolbar = document.getElementById("pane-toolbar");
const splitRightBtn = document.getElementById("split-right");
const splitDownBtn = document.getElementById("split-down");
const detachPaneBtn = document.getElementById("detach-pane");
const paneView = createPaneView({
  container: panesEl, getRoot: () => layoutFor(layouts, activeId), getTabs: () => tabs,
  canResize: () => !isModalOpen() && settingsEl.classList.contains("hidden"),
  onResize: () => { scheduleFit(); schedulePersist(); updatePaneToolbar(); }
});

function visibleTabs() {
  const ids = leafIds(layoutFor(layouts, activeId));
  return ids.map((id) => tabs.find((tab) => tab.id === id)).filter(Boolean);
}

function isPaneVisible(tab) {
  return Boolean(tab && !tab.hidden && leafIds(layoutFor(layouts, activeId)).includes(tab.id));
}

function canSplit(axis, tab = currentTab()) {
  const count = visibleTabs().length;
  if (!tab || !isPaneVisible(tab) || !count || count >= MAX_PANES) return false;
  if (!canSplitSession(layouts, tab.id)) return false;
  const box = tab.pane.getBoundingClientRect();
  return axis === "columns" ? box.width >= MIN_PANE_WIDTH * 2 + 6 : box.height >= MIN_PANE_HEIGHT * 2 + 6;
}

function updatePaneToolbar() {
  const visible = visibleTabs();
  const count = visible.length;
  const mobile = document.documentElement.classList.contains("mobile-ui");
  // One phone pane does not need the desktop split header; it is an empty band.
  paneToolbar.hidden = count < 1 || (mobile && count < 2);
  document.getElementById("pane-count").textContent = t("PanelsCount", { count });
  updateWorkspaceContext();
  splitRightBtn.disabled = !canSplit("columns");
  splitDownBtn.disabled = !canSplit("rows");
  detachPaneBtn.disabled = count < 2;
  splitRightBtn.title = splitRightBtn.disabled ? t("InsufficientSpace", { max: MAX_PANES }) : t("SplitRight");
  splitDownBtn.title = splitDownBtn.disabled ? t("InsufficientSpace", { max: MAX_PANES }) : t("SplitDown");
  updateUploadButtons();
  for (const tab of visible) {
    if (!tab.paneSplitRight) continue;
    tab.paneHead.title = t("Pane_DragHint");
    tab.paneSplitRight.disabled = !canSplit("columns", tab);
    tab.paneSplitDown.disabled = !canSplit("rows", tab);
    tab.paneDetach.disabled = count < 2;
    tab.paneSplitRight.title = tab.paneSplitRight.disabled ? t("InsufficientSpace", { max: MAX_PANES }) : t("SplitRight");
    tab.paneSplitRight.setAttribute("aria-label", t("SplitRight"));
    tab.paneSplitDown.title = tab.paneSplitDown.disabled ? t("InsufficientSpace", { max: MAX_PANES }) : t("SplitDown");
    tab.paneSplitDown.setAttribute("aria-label", t("SplitDown"));
    tab.paneDetach.title = t("Pane_Detach");
    tab.paneDetach.setAttribute("aria-label", t("Pane_Detach"));
    tab.paneClose.title = t("ClosePanel");
    tab.paneClose.setAttribute("aria-label", t("ClosePanel"));
  }
}

function updateWorkspaceContext() {
  const tab = currentTab();
  const title = document.getElementById("workspace-title");
  const path = document.getElementById("workspace-path");
  title.textContent = tab ? tab.customTitle || tab.title : t("Terminal");
  title.title = title.textContent;
  path.textContent = tab?.cwd || (tab ? sessionMetaText(tab) : "");
  path.title = path.textContent;
  paneToolbar.classList.toggle("session-exited", Boolean(tab?.exited));
  updateUploadButtons();
}

function renderPaneLayout() {
  paneView.render();
  for (const tab of tabs) {
    const visible = isPaneVisible(tab);
    tab.pane.classList.toggle("active", tab.id === activeId && visible);
    if (visible) { ensureWebgl(tab); ensureCanvas(tab); } else { dropWebgl(tab); dropCanvas(tab); }
    patchTabRow(tab);
  }
  updatePaneToolbar();
  scheduleFit();
}

const paneDropPreview = document.createElement("div");
paneDropPreview.className = "pane-drop-preview";
paneDropPreview.hidden = true;
paneDropPreview.setAttribute("aria-hidden", "true");
panesEl.append(paneDropPreview);

function clearPaneDropPreview() {
  activePaneDrop = null;
  paneDropPreview.hidden = true;
  delete paneDropPreview.dataset.zone;
  delete paneDropPreview.dataset.targetId;
}

function endTabDrag() {
  draggedTabId = null;
  draggedSource = null;
  clearPaneDropPreview();
  clearTabDropIndicators();
  panesEl.classList.remove("pane-dragging");
  tabsEl.querySelectorAll(".dragging").forEach((el) => el.classList.remove("dragging"));
  panesEl.querySelectorAll(".dragging-pane").forEach((el) => el.classList.remove("dragging-pane"));
}

function beginTabDrag(id, source, event, element) {
  draggedTabId = id;
  draggedSource = source;
  element.classList.add(source === "pane" ? "dragging-pane" : "dragging");
  if (event.dataTransfer) {
    event.dataTransfer.effectAllowed = "move";
    try { event.dataTransfer.setData("application/x-terminalv-tab", id); } catch {}
  }
  queueMicrotask(() => {
    if (draggedTabId === id) panesEl.classList.add("pane-dragging");
  });
}

function syncSplitTabOrder(root, groupSourceTab = null) {
  if (!root || root.sessionId) return;
  const ids = leafIds(root);
  if (ids.length < 2) return;
  const members = ids.map((id) => tabs.find((tab) => tab.id === id)).filter(Boolean);
  if (members.length < 2) return;
  const anchor = groupSourceTab || members[0];
  for (const member of members) {
    member.group = anchor.group;
    member.pinned = anchor.pinned;
  }
  const firstIndex = tabs.findIndex((tab) => ids.includes(tab.id));
  if (firstIndex < 0) return;
  const idSet = new Set(ids);
  for (let i = tabs.length - 1; i >= 0; i--) {
    if (idSet.has(tabs[i].id)) tabs.splice(i, 1);
  }
  const insertAt = Math.min(firstIndex, tabs.length);
  tabs.splice(insertAt, 0, ...members);
}

function moveDetachedTabAfterSplit(detachedId, remainingIds) {
  if (remainingIds.length < 2) return;
  syncSplitTabOrder(layoutFor(layouts, remainingIds[0]));
  const detachedIndex = tabs.findIndex((tab) => tab.id === detachedId);
  const lastRemainingIndex = tabs.reduce((acc, tab, idx) => remainingIds.includes(tab.id) ? idx : acc, -1);
  if (detachedIndex < 0 || lastRemainingIndex < 0 || detachedIndex > lastRemainingIndex) return;
  const [detached] = tabs.splice(detachedIndex, 1);
  const nextLast = tabs.reduce((acc, tab, idx) => remainingIds.includes(tab.id) ? idx : acc, -1);
  tabs.splice(nextLast + 1, 0, detached);
}

function applyPaneMove(sourceId, targetId, zone) {
  const targetTab = tabs.find((tab) => tab.id === targetId);
  const next = movePane(layouts, sourceId, targetId, zone);
  if (next === layouts) return;
  layouts = next;
  const updatedRoot = layoutFor(layouts, sourceId);
  if (updatedRoot && !updatedRoot.sessionId) {
    syncSplitTabOrder(updatedRoot, targetTab);
  }
  activeId = sourceId;
  renderTabs();
  renderPaneLayout();
  persistSessions();
  focusTerminal();
}

function computePaneDropHit(clientX, clientY) {
  const root = layoutFor(layouts, activeId);
  if (!root || !draggedTabId) return null;
  const geometry = layoutGeometry(root);
  const inSameRoot = leafIds(root).includes(draggedTabId);
  const allowSplit = inSameRoot || geometry.panes.length < MAX_PANES;
  return paneDropTarget(geometry.panes, panesEl.getBoundingClientRect(), clientX, clientY, {
    sourceId: draggedTabId,
    allowSplit
  });
}

panesEl.addEventListener("dragover", (event) => {
  if (!draggedTabId || isModalOpen() || !settingsEl.classList.contains("hidden")) return;
  event.preventDefault();
  event.stopPropagation();
  const hit = computePaneDropHit(event.clientX, event.clientY);
  if (!hit) {
    clearPaneDropPreview();
    if (event.dataTransfer) event.dataTransfer.dropEffect = "none";
    return;
  }
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
  activePaneDrop = hit;
  paneDropPreview.hidden = false;
  paneDropPreview.dataset.zone = hit.zone;
  paneDropPreview.dataset.targetId = hit.targetId;
  Object.assign(paneDropPreview.style, {
    left: `calc(${hit.preview.x * 100}% + 3px)`,
    top: `calc(${hit.preview.y * 100}% + 3px)`,
    width: `calc(${hit.preview.width * 100}% - 6px)`,
    height: `calc(${hit.preview.height * 100}% - 6px)`
  });
}, true);

panesEl.addEventListener("dragleave", (event) => {
  if (!draggedTabId) return;
  if (event.relatedTarget && panesEl.contains(event.relatedTarget)) return;
  if (event.clientX || event.clientY) {
    const box = panesEl.getBoundingClientRect();
    if (event.clientX > box.left && event.clientX < box.right && event.clientY > box.top && event.clientY < box.bottom) return;
  }
  clearPaneDropPreview();
}, true);

panesEl.addEventListener("drop", (event) => {
  if (!draggedTabId || isModalOpen() || !settingsEl.classList.contains("hidden")) return;
  event.preventDefault();
  event.stopPropagation();
  const hit = (event.clientX || event.clientY)
    ? computePaneDropHit(event.clientX, event.clientY)
    : activePaneDrop;
  const sourceId = draggedTabId;
  endTabDrag();
  if (hit) applyPaneMove(sourceId, hit.targetId, hit.zone);
}, true);

window.addEventListener("dragend", endTabDrag);
window.addEventListener("blur", () => { if (draggedTabId) endTabDrag(); });

function splitPane(axis, targetId = activeId) {
  const sourceTab = tabs.find((item) => item.id === targetId);
  if (isModalOpen() || !settingsEl.classList.contains("hidden") || !canSplit(axis, sourceTab)) return;
  searchController.close({ focus: false });
  pasteController.cancel(currentTab());
  newTab({ splitFrom: sourceTab.id, splitAxis: axis });
}

function detachPane(targetId = activeId, { keepWorkspaceFocus = false } = {}) {
  if (isModalOpen() || !settingsEl.classList.contains("hidden")) return;
  const oldRoot = layoutFor(layouts, targetId);
  if (!oldRoot || oldRoot.sessionId) return;
  const remainingIds = leafIds(oldRoot).filter((id) => id !== targetId);
  if (!remainingIds.length) return;
  layouts = detachSession(layouts, targetId);
  moveDetachedTabAfterSplit(targetId, remainingIds);
  if (keepWorkspaceFocus && activeId === targetId) {
    activeId = remainingIds[0];
  }
  renderTabs();
  renderPaneLayout();
  persistSessions();
  focusTerminal();
}

splitRightBtn.addEventListener("click", () => splitPane("columns"));
splitDownBtn.addEventListener("click", () => splitPane("rows"));
detachPaneBtn.addEventListener("click", () => detachPane(activeId));
let paneToolbarRaf = 0;
new ResizeObserver(() => {
  if (!paneToolbarRaf) {
    paneToolbarRaf = window.requestAnimationFrame(() => {
      paneToolbarRaf = 0;
      updatePaneToolbar();
    });
  }
  scheduleFit();
}).observe(panesEl);

function openTabs() {
  return sessionGroups(tabs).flatMap((group) => group.tabs);
}

function showSessionOptions(tab) {
  if (isModalOpen() || !settingsEl.classList.contains("hidden")) return;
  pasteController.cancel(currentTab());
  searchController.close({ focus: false });
  sessionOptions.open(tab);
}

function revealTab(tab) {
  if (isModalOpen()) return;
  tab.hidden = false;
  layouts = normalizeLayouts(layouts, tabs);
  showHiddenSessions = false;
  sessionFilter.value = "";
  renderTabs();
  activate(tab.id);
  persistSessions();
}

function hideTab(tab) {
  if (!tabs.includes(tab) || tab.hidden) return;
  const ordered = openTabs();
  const index = ordered.indexOf(tab);
  const neighbor = visibleTabs().find((item) => item !== tab);
  closeController.cancel(tab);
  pasteController.cancel(tab);
  tab.hidden = true;
  layouts = normalizeLayouts(layouts, tabs);
  tab.renaming = false;
  dropWebgl(tab);
  dropCanvas(tab);
  if (tab.id === activeId) {
    searchController.close({ focus: false });
    tab.pane.classList.remove("active");
    activeId = null;
    const next = neighbor || ordered[index + 1] || ordered[index - 1];
    if (next) activate(next.id);
  }
  if (!openTabs().length) showHiddenSessions = true;
  renderCwdNotice();
  renderTabs();
  renderPaneLayout();
  // Persist all sessions, including hidden ones. No kill, create or PTY input.
  persistSessions();
}

sessionFilter.addEventListener("input", renderTabs);
sessionFilter.addEventListener("keydown", (event) => {
  event.stopPropagation();
  if (event.isComposing) return;
  if (event.key === "Escape") {
    event.preventDefault();
    sessionFilter.value = "";
    renderTabs();
    focusTerminal();
  } else if (event.key === "Enter") {
    event.preventDefault();
    const first = sessionGroups(tabs, { hidden: showHiddenSessions, query: sessionFilter.value })[0]?.tabs[0];
    if (first) revealTab(first);
  }
});
hiddenSessionsBtn.addEventListener("click", () => {
  if (isModalOpen()) return;
  showHiddenSessions = !showHiddenSessions;
  renderTabs();
});

function host() {
  return window.__terminalvHost ?? window.chrome?.webview ?? null;
}

function post(message) {
  host()?.postMessage(message);
}
function diag(area, msg, id = null) {
  try { post({ type: "diag", data: `${area}: ${msg}`, id }); } catch {}
  try { console.debug(`[diag] ${area}: ${msg}`); } catch {}
}

function openExternal(uri) {
  if (typeof uri !== "string") return;
  uri = uri.trim();
  if (!uri) return;
  try {
    const url = new URL(uri);
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    post({ type: "open-link", uri });
  } catch {
    // ignore invalid URLs
  }
}

function handleLink(event, uri) {
  try { event?.preventDefault?.(); } catch {}
  openExternal(uri);
}

function uuid() {
  return crypto.randomUUID();
}

function currentTab() {
  return tabs.find((tab) => tab.id === activeId) ?? null;
}

function effectiveFontSize() {
  return Math.min(36, Math.max(8, settings.fontSize + settings.zoom));
}

function applyChrome() {
  const theme = getTheme(settings.themeId);
  const root = document.documentElement;
  const chrome = theme.chrome;
  root.style.setProperty("--bg", chrome.bg);
  root.style.setProperty("--sidebar", chrome.sidebar);
  root.style.setProperty("--sidebar-edge", chrome.sidebarEdge);
  root.style.setProperty("--tab-hover", chrome.tabHover);
  root.style.setProperty("--tab-active", chrome.tabActive);
  root.style.setProperty("--accent", chrome.accent);
  root.style.setProperty("--accent-dim", chrome.accentDim);
  root.style.setProperty("--text", chrome.text);
  root.style.setProperty("--muted", chrome.muted);
  root.style.setProperty("--danger", chrome.danger);
  root.style.setProperty("--ink", chrome.ink);
  root.style.setProperty("--scrollbar", chrome.scrollbar);
  root.style.setProperty("--scrollbar-hover", chrome.scrollbarHover);
  root.style.setProperty("--overlay", chrome.overlay);
  root.style.setProperty("--font-mono", settings.fontFamily);
  root.style.colorScheme = theme.kind;
  root.dataset.themeKind = theme.kind;
  appEl.classList.toggle("collapsed", settings.sidebarCollapsed);
  window.__tvSidebarState?.(settings.sidebarCollapsed);
  appEl.classList.toggle("session-minimal", settings.sessionDensity === "minimal");
  collapseBtn.setAttribute("aria-expanded", String(!settings.sidebarCollapsed));
  collapseBtn.title = settings.sidebarCollapsed
    ? t("ShowSessions")
    : t("HideSessions");
  collapseBtn.setAttribute("aria-label", collapseBtn.title);
  if (updateClose) {
    const closeLabel = t("ClosePanel");
    updateClose.title = closeLabel;
    updateClose.setAttribute("aria-label", closeLabel);
  }
  document.body.style.background = chrome.bg;
}

function termTheme() {
  const theme = { ...getTheme(settings.themeId).term };
  if (settings.backgroundPath) {
    theme.background = "#00000000";
  }
  return theme;
}

function applyBackground(pane) {
  let bg = pane.querySelector(".pane-bg");
  if (!bg) {
    bg = document.createElement("div");
    bg.className = "pane-bg";
    pane.prepend(bg);
  }
  if (settings.backgroundPath) {
    bg.style.backgroundImage = `url("${settings.backgroundPath}")`;
    bg.style.opacity = String(settings.backgroundOpacity);
    bg.style.display = "block";
  } else {
    bg.style.backgroundImage = "none";
    bg.style.display = "none";
  }
}

function applySplitDepth(row, id) {
  const level = Math.min(splitIndentLevel(layouts, id), 4);
  row.classList.remove("split-depth-2", "split-depth-3", "split-depth-4");
  if (level >= 2) {
    row.classList.add(`split-depth-${level}`);
  }
}

function syncScrollLock(tab) {
  // Inline TUIs (including Grok --no-alt-screen) own wheel events too. Follow
  // xterm's parsed modes, including combined/fragmented sequences and resets.
  // X10 only reports button presses, so its native wheel scrollback stays usable.
  const mouse = tab.term.modes.mouseTrackingMode;
  const appScroll = tab.term.buffer.active.type === "alternate" ||
    mouse === "vt200" || mouse === "drag" || mouse === "any";
  if (appScroll && !tab.host.classList.contains("tui-lock")) tab.term.scrollToBottom();
  // Hiding the scrollbar must never change scrollback capacity or erase history.
  const wasLock = tab.host.classList.contains("tui-lock");
  tab.host.classList.toggle("tui-lock", appScroll);
  syncWheelMode(tab);
  updateScrollToBottom(tab);
  if (wasLock !== appScroll) {
    try {
      const vp = tab.host.querySelector(".xterm-viewport");
      diag("scroll", `tui-lock ${wasLock}->${appScroll} y=${tab.term.buffer.active.viewportY} base=${tab.term.buffer.active.baseY} mouse=${mouse} alt=${tab.term.buffer.active.type} scrollTop=${vp ? vp.scrollTop : -1}`, tab.id);
    } catch {}
  }
}

// Автодетект самопроизвольного прыжка наверх (Kimi). Пишет в diagnostics.log без участия пользователя.
// handleHost hoisted, но tabs ещё пустой - поэтому опрос и хук отложены.
// Отключено в тестах (window.testInit) чтобы не влиять на narrow-window проверки.
(() => {
  try { if (window.testInit) return; } catch {}
  const seen = new WeakMap();
  const lastDataById = new Map();
  const ESC_RE = /\x1b\[[?]?[0-9;]*[A-Za-z\$]/g;
  function escSummary(s) {
    if (!s) return "";
    const m = s.match(ESC_RE);
    if (!m) return s.length > 80 ? s.slice(0,80) + "…" : s;
    return m.slice(-6).join(" ") + ` len=${s.length}`;
  }
  let lastWheelAt = 0;
  // колесо пользователя - не считать прыжком
  try {
    window.addEventListener("wheel", () => { lastWheelAt = Date.now(); }, { capture: true, passive: true });
  } catch {}
  setInterval(() => {
    if (isMobileUi()) return;
    for (const tab of tabs) {
      try {
        const y = tab.term.buffer.active.viewportY;
        const base = tab.term.buffer.active.baseY;
        const alt = tab.term.buffer.active.type;
        const vp = tab.host.querySelector(".xterm-viewport");
        const top = vp ? vp.scrollTop : -1;
        const prev = seen.get(tab);
        if (prev) {
          // alt -> normal переход это норма, не логируем как прыжок
          const altJump = prev.alt !== alt;
          const recentlyWheel = Date.now() - lastWheelAt < 800;
          if (!altJump && !recentlyWheel) {
            const wasAtBottom = prev.y >= prev.base - 2 && prev.base > 20;
            const nowAtTop = y <= 2 && base > 50 && alt === "normal";
            const jumped = wasAtBottom && nowAtTop;
            const bigJump = alt === "normal" && prev.alt === "normal" && Math.abs(y - prev.y) > 80 && prev.y >= prev.base - 5;
            if (jumped || bigJump) {
              const esc = escSummary(lastDataById.get(tab.id) || "");
              diag("scroll-jump", `JUMP id=${tab.id} ${jumped?"TOP":"BIG"} prev y=${prev.y}/${prev.base} -> now y=${y}/${base} scrollTop ${prev.top}->${top} lock=${tab.host.classList.contains("tui-lock")} mouse=${tab.term.modes.mouseTrackingMode} alt=${alt} lastEsc=[${esc}]`, tab.id);
            } else if (wasAtBottom && alt === "normal" && y < base - 30) {
              const esc = escSummary(lastDataById.get(tab.id) || "");
              diag("scroll-jump", `DRIFT id=${tab.id} prev y=${prev.y}/${prev.base} -> now y=${y}/${base} top ${prev.top}->${top} lock=${tab.host.classList.contains("tui-lock")} esc=[${esc}]`, tab.id);
            }
          }
        }
        seen.set(tab, { y, base, top, alt });
      } catch {}
    }
  }, 250);
  // хук на handleHost после его объявления (function hoisted)
  setTimeout(() => {
    try {
      const orig = handleHost;
      handleHost = function(message) {
        try {
          if (!isMobileUi() && message && message.type === "data" && typeof message.data === "string") {
            const s = message.data;
            if (s.includes("\x1b") || s.length > 50) {
              lastDataById.set(message.id, s);
              if (/\x1b\[(\?1049|\?2026|\?47|\?1047|3J|2J|H)/.test(s)) {
                const t = tabs.find(t=>t.id===message.id);
                diag("scroll-esc", `esc id=${message.id} y=${t?.term.buffer.active.viewportY} base=${t?.term.buffer.active.baseY} data=${JSON.stringify(s.slice(0,200))}`, message.id);
              }
            }
          }
        } catch {}
        return orig.apply(this, arguments);
      };
    } catch {}
  }, 0);
})();

function applyFit(tab, notifyHost = true) {
  if (!isMobileUi() && tab.remotePtyOwner) {
    syncTerminalViewport(tab.term);
    return false;
  }
  // Fit mode: the phone drives the PTY even when the desktop reported its
  // grid. A remote size wider than the screen would otherwise be mirrored
  // and panned horizontally — unusable on a phone.
  if (tab.remoteGeometry && !settings.mobileFitMode) {
    layoutMirrorViewport(tab);
    syncTerminalViewport(tab.term);
    return false;
  }
  if (tab.remoteGeometry && settings.mobileFitMode) {
    // The phone takes the grid back from the desktop: drop the mirror zoom
    // so local fit and the PTY resize below become the source of truth.
    tab.remoteGeometry = false;
    tab.host.classList.remove("mirror-viewport");
    if (tab.term.element) tab.term.element.style.zoom = "";
    tab.mirrorSize = null;
  }
  if (!isPaneVisible(tab)) {
    return false;
  }
  // Recheck after showing/layout even when fit is deferred or cols/rows match.
  syncTerminalViewport(tab.term);
  if (Date.now() < ignoreFitUntil) {
    return false;
  }

  const proposed = tab.fit.proposeDimensions();
  if (!proposed || proposed.cols < 2 || proposed.rows < 1) {
    return false;
  }
  const resizeHost = notifyHost && !tab.exited &&
    (tab.ptySize?.cols !== proposed.cols || tab.ptySize?.rows !== proposed.rows);
  if (proposed.cols === tab.term.cols && proposed.rows === tab.term.rows && !resizeHost) {
    return false;
  }

  const t0 = performance.now();
  // Keep the parser's grid aligned with every PTY resize. A backend-only
  // one-column "redraw" pulse wraps incoming output into the wrong cells.
  tab.term.resize(proposed.cols, proposed.rows);
  // Reflow can leave DOM scrollTop at the pre-resize buffer offset (e.g. 8000
  // lines claimed at the bottom while the scrollbar sits at 0). Reconcile here
  // so the next click hits the cell the user actually sees.
  syncTerminalViewport(tab.term);
  if (resizeHost) {
    post({ type: "resize", id: tab.id, cols: proposed.cols, rows: proposed.rows });
    tab.ptySize = { cols: proposed.cols, rows: proposed.rows };
  }
  // Alternate buffer (muse TUI) leaves torn top after resize — hard refresh only its canvas, not normal scrollback
  if (tab.term.buffer.active.type === "alternate") {
    try {
      tab.webgl?.clearTexture?.();
      tab.canvas?.clearTextureAtlas?.();
    } catch {}
    tab.term.refresh(0, Math.max(0, tab.term.rows - 1), true);
  } else {
    tab.term.refresh(0, Math.max(0, tab.term.rows - 1));
  }
  diag("fit", `applyFit id=${tab.id} ${proposed.cols}x${proposed.rows} ms=${(performance.now()-t0).toFixed(1)}`, tab.id);
  return true;
}

function reclaimDesktopFit(tab = currentTab()) {
  if (isMobileUi() || !tab || tab.exited || tab.mirror || !tab.remotePtyOwner) return;
  tab.remotePtyOwner = false;
  if (isPaneVisible(tab)) applyFit(tab, true);
}

function reclaimAllDesktopFits() {
  if (isMobileUi()) return;
  for (const item of visibleTabs()) reclaimDesktopFit(item);
}

function reclaimMobileFit(tab = currentTab()) {
  if (!isMobileUi() || !settings.mobileFitMode || !tab || tab.exited) return;
  tab.mobileFitClaimed = true;
  if (isPaneVisible(tab)) applyFit(tab, true);
}

function cancelFit() {
  if (fitRaf) { try { cancelAnimationFrame(fitRaf); } catch {} fitRaf = 0; }
  window.clearTimeout(fitTimer);
  fitTimer = 0;
}
function scheduleFit(tab, immediate = false) {
  const fitVisible = () => {
    fitRaf = 0;
    fitTimer = 0;
    const remaining = ignoreFitUntil - Date.now();
    if (remaining > 0) {
      // A drawer/layout event during the pause still needs its final PTY size.
      fitTimer = window.setTimeout(fitVisible, remaining);
      return;
    }
    const t0 = performance.now();
    let changed = 0;
    for (const item of visibleTabs()) if (applyFit(item)) changed++;
    if (changed) diag("fit", `scheduleFit done changed=${changed} ms=${(performance.now()-t0).toFixed(1)}`, null);
  };
  if (immediate) {
    cancelFit();
    fitVisible();
    return;
  }
  // Window/pane resize should feel instant — coalesce via rAF (16ms), not 80ms debounce.
  // Fallback to 16ms timeout when rAF unavailable (Node tests).
  if (fitRaf || fitTimer) return;
  if (typeof window.requestAnimationFrame === "function") {
    fitRaf = window.requestAnimationFrame(fitVisible);
  } else {
    fitTimer = window.setTimeout(fitVisible, 16);
  }
}

function applyToTerminals() {
  const theme = termTheme();
  const size = effectiveFontSize();
  const primaryFont = settings.fontFamily.split(",")[0].trim().replaceAll('"', "");
  for (const tab of tabs) {
    tab.term.options.allowTransparency = Boolean(settings.backgroundPath);
    tab.term.options.theme = theme;
    tab.term.options.fontFamily = settings.fontFamily;
    tab.term.options.fontSize = size;
    tab.term.options.letterSpacing = 0;
    applyBackground(tab.pane);
    if (isPaneVisible(tab)) {
      applyFit(tab);
      tab.term.refresh(0, Math.max(0, tab.term.rows - 1));
    }
  }
  zoomValue.textContent = `${Math.round((size / settings.fontSize) * 100)}%`;
  if (primaryFont && document.fonts?.load) {
    Promise.all([
      document.fonts.load(`${size}px "${primaryFont}"`),
      document.fonts.load(`bold ${size}px "${primaryFont}"`)
    ]).then(() => {
      for (const tab of tabs) {
        tab.term.clearTextureAtlas?.();
        if (isPaneVisible(tab)) {
          applyFit(tab);
        }
      }
    }).catch(() => {});
  }
}

function persistSettings(requestId) {
  post({ type: "persist-settings", data: JSON.stringify(settings),
    ...(typeof requestId === "string" ? { requestId } : {}) });
}

const cwdNotice = document.getElementById("cwd-notice");
let legacyHostNotice = "";

function renderCwdNotice() {
  const tab = currentTab();
  const text = tab?.uploadNotice || tab?.cwdNotice || legacyHostNotice;
  cwdNotice.hidden = !text;
  cwdNotice.querySelector("span").textContent = text;
}

cwdNotice.querySelector("button").addEventListener("click", () => {
  const tab = currentTab();
  if (tab?.uploadNotice) tab.uploadNotice = "";
  else if (tab?.cwdNotice) tab.cwdNotice = "";
  else legacyHostNotice = "";
  renderCwdNotice();
  if (!isModalOpen() && !searchController.isOpen) focusTerminal(tab);
});

function saveSessions(requestId) {
  const payload = tabs.filter((tab) => !tab.mirror).map((tab, index) => ({
    id: tab.id,
    title: tab.title,
    customTitle: tab.customTitle ?? null,
    sortOrder: index,
    active: tab.id === activeId,
    buffer: serializeSessionBuffer(tab),
    cwd: tab.cwd || null,
    group: tab.group || null,
    color: tab.color || null,
    pinned: tab.pinned,
    hidden: tab.hidden,
    muted: tab.muted,
    shell: tab.shell || null,
    wslDistribution: tab.wslDistribution || null,
    startupCommand: tab.startupCommand || null
  }));
  post({ type: "persist-sessions", sessions: payload, layouts,
    ...(requestId ? { requestId } : {}) });
}

const sessionPersistence = createSessionPersistence({
  isReady: () => readyForPersist,
  getTabs: () => tabs,
  save: saveSessions,
  saveSettings: persistSettings,
  // On a phone, serializing the whole scrollback every 2 s stalls a weak CPU
  // during streaming; a slow cadence still keeps the offline snapshot fresh.
  delay: () => isMobileUi() ? 5000 : 400,
  maxDelay: () => isMobileUi() ? 15000 : 2000,
  skipped: (requestId) => post({ type: "flush-skipped", requestId })
});
function persistSessions() { sessionPersistence.persist(); }
function schedulePersist() { sessionPersistence.schedule(); }
window.terminalvFlush = (requestId) => sessionPersistence.flush(requestId);

function updateSessionSwitcher() {
  const target = tabs.filter((tab) => Boolean(tab.hidden) !== showHiddenSessions);
  const signals = target.filter((tab) => tab.attention).length;
  hiddenSessionsBtn.querySelector("[data-hidden-label]").textContent = `${showHiddenSessions ? t("OpenSessions") : t("HiddenSessions")} · ${target.length}${signals ? t("SignalsSuffix", { count: signals }) : ""}`;
  document.getElementById("session-count").textContent = String(tabs.filter((tab) => !tab.hidden).length);
  updateWorkspaceContext();
  hiddenSessionsBtn.setAttribute("aria-pressed", String(showHiddenSessions));
  hiddenSessionsBtn.title = `${showHiddenSessions ? t("ShowOpenSessions") : t("ShowHiddenSessions")}${signals ? `. ${t("Signals", { count: signals })}` : ""}`;
  hiddenSessionsBtn.setAttribute("aria-label", hiddenSessionsBtn.title);
  hiddenSessionsBtn.classList.toggle("has-attention", signals > 0);
}

function sessionMetaText(tab) {
  return [tab.attention && t("Signal"), tab.muted && t("Muted"), tab.pinned && "★", tab.mirror && t("Mirror_Badge"),
    tab.exited ? t("SessionExited") : tab.shell === "wsl" ? `${tab.wslDistribution} · WSL` : tab.shell && tab.shell !== "auto" ? PROFILE_SHELLS[tab.shell] || tab.shell : shellName]
    .filter(Boolean).join(" · ");
}

function applyNotificationRow(row, tab) {
  row.classList.toggle("has-attention", Boolean(tab.attention));
  row.classList.toggle("exited", Boolean(tab.exited));
  tab.pane.classList.toggle("exited", Boolean(tab.exited));
  row.title = `${tab.customTitle || tab.title}${tab.attention ? t("SignalSuffix") : ""}${tab.muted ? t("MutedSuffix") : ""}`;
  row.setAttribute("aria-label", row.title);
}

function renderTabs() {
  tabsEl.replaceChildren();
  const hiddenCount = tabs.filter((tab) => tab.hidden).length;
  updateSessionSwitcher();
  tabsEl.setAttribute("aria-label", showHiddenSessions ? t("HiddenSessions") : t("OpenSessions"));
  tabsEl.setAttribute("role", showHiddenSessions ? "group" : "tablist");
  const groups = sessionGroups(tabs, { hidden: showHiddenSessions, query: sessionFilter.value });
  const hasGroups = groups.some((group) => group.name);
  for (const group of groups) {
    if (hasGroups) {
      const heading = document.createElement("div");
      heading.className = "session-group";
      heading.textContent = t("GroupHeading", { name: group.name || t("NoGroup"), count: group.tabs.length });
      heading.title = group.name || t("NoGroup");
      tabsEl.append(heading);
    }
    for (const tab of group.tabs) {
      const row = document.createElement("div");
      row.className = `tab${tab.id === activeId ? " active" : ""}${tab.unread ? " unread" : ""}`;
      row.draggable = !tab.renaming && !tab.hidden;
      row.tabIndex = 0;
      row.dataset.id = tab.id;
      row.setAttribute("role", tab.hidden ? "button" : "tab");
      if (!tab.hidden) row.setAttribute("aria-selected", String(tab.id === activeId));
      applyNotificationRow(row, tab);
      row.classList.toggle("pinned", tab.pinned);
      row.classList.toggle("in-view", isPaneVisible(tab));
      row.classList.toggle("split-child", isSplitChild(layouts, tab.id));
      row.classList.toggle("split-parent", isSplitParent(layouts, tab.id));
      applySplitDepth(row, tab.id);
      if (tab.color) row.style.setProperty("--session-color", SESSION_COLORS[tab.color].value);

      const accent = document.createElement("span");
      accent.className = "tab-accent";
      accent.setAttribute("aria-hidden", "true");
      const symbol = document.createElement("span");
      symbol.className = "tab-symbol";
      symbol.append(icon("terminal"));

      const body = document.createElement("div");
      body.className = "tab-body";

      if (tab.renaming) {
        const input = document.createElement("input");
        input.className = "tab-rename";
        input.value = tab.customTitle || tab.title;
        input.addEventListener("click", (event) => event.stopPropagation());
        input.addEventListener("keydown", (event) => {
          if (event.key === "Enter") {
            finishRename(tab, input.value);
          } else if (event.key === "Escape") {
            tab.renaming = false;
            renderTabs();
          }
        });
        input.addEventListener("blur", () => finishRename(tab, input.value));
        body.append(input);
        queueMicrotask(() => {
          input.focus();
          input.select();
        });
      } else {
        const title = document.createElement("div");
        title.className = "tab-title";
        title.textContent = tab.customTitle || tab.title;
        body.append(title);
      }

      const meta = document.createElement("div");
      meta.className = "tab-meta";
      meta.textContent = sessionMetaText(tab);
      body.append(meta);

      const options = document.createElement("button");
      options.className = "tab-options";
      options.type = "button";
      options.append(icon("more"));
      options.title = t("SessionOptionsTooltip");
      options.setAttribute("aria-label", t("SessionManage"));
      options.addEventListener("click", (event) => { event.stopPropagation(); showSessionOptions(tab); });
      options.addEventListener("dblclick", (event) => event.stopPropagation());

      const close = document.createElement("button");
      close.className = "tab-close";
      close.type = "button";
      close.title = tab.hidden ? t("SessionReturn") : t("SessionClose");
      close.setAttribute("aria-label", close.title);
      close.append(icon(tab.hidden ? "restore" : "close"));
      close.addEventListener("click", (event) => {
        event.stopPropagation();
        if (tab.hidden) revealTab(tab);
        else closeTab(tab.id);
      });

      close.addEventListener("dblclick", (event) => event.stopPropagation());
      row.append(accent, symbol, body, options, close);
      row.addEventListener("click", () => { if (tab.hidden) revealTab(tab); else activate(tab.id); });
      row.addEventListener("contextmenu", (event) => { event.preventDefault(); showSessionOptions(tab); });
      row.addEventListener("keydown", (event) => {
        if (event.target !== row || event.isComposing) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          if (tab.hidden) revealTab(tab); else activate(tab.id);
        } else if (event.key === "F10" && event.shiftKey) {
          event.preventDefault();
          showSessionOptions(tab);
        }
      });
      row.addEventListener("dblclick", (event) => {
        event.preventDefault();
        if (tab.hidden || isModalOpen()) return;
        tab.renaming = true;
        renderTabs();
      });
      row.addEventListener("auxclick", (event) => {
        if (event.button === 1 && !tab.hidden) {
          event.preventDefault();
          closeTab(tab.id);
        }
      });
      row.addEventListener("dragstart", (event) => {
        beginTabDrag(tab.id, "tab", event, row);
      });
      row.addEventListener("dragover", (event) => {
        if (tab.hidden || !draggedTabId || (draggedTabId === tab.id && draggedSource !== "pane")) {
          return;
        }
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        clearTabDropIndicators();
        row.classList.add(event.clientY < row.getBoundingClientRect().top + row.offsetHeight / 2
          ? "drag-over-before"
          : "drag-over-after");
      });
      row.addEventListener("dragleave", () => {
        row.classList.remove("drag-over-before", "drag-over-after");
      });
      row.addEventListener("drop", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (!draggedTabId || (draggedTabId === tab.id && draggedSource !== "pane")) {
          return;
        }
        const sourceId = draggedTabId;
        const fromPane = draggedSource === "pane";
        const before = event.clientY < row.getBoundingClientRect().top + row.offsetHeight / 2;
        endTabDrag();
        if (fromPane) {
          detachPaneToSidebar(sourceId, tab.id, before);
        } else {
          moveTab(sourceId, tab.id, before);
        }
      });
      row.addEventListener("dragend", () => {
        endTabDrag();
      });
      tabsEl.append(row);
    }
  }

  if (!groups.length) {
    const empty = document.createElement("div");
    empty.className = "session-list-empty";
    empty.textContent = sessionFilter.value.trim() ? t("NoSessionsFound") : showHiddenSessions ? t("NoHiddenSessions") : t("NoOpenSessions");
    tabsEl.append(empty);
  }
  emptyEl.classList.toggle("hidden", openTabs().length > 0);
  emptyEl.querySelector(".empty-sub").textContent = hiddenCount
    ? t("HiddenEmpty")
    : t("CommandsHint");
}

function clearTabDropIndicators() {
  tabsEl.querySelectorAll(".drag-over-before, .drag-over-after").forEach((row) => {
    row.classList.remove("drag-over-before", "drag-over-after");
  });
}

function detachPaneToSidebar(sourceId, targetTabId = null, before = false) {
  const oldRoot = layoutFor(layouts, sourceId);
  const remainingIds = oldRoot && !oldRoot.sessionId ? leafIds(oldRoot).filter((id) => id !== sourceId) : [];
  if (remainingIds.length) {
    layouts = detachSession(layouts, sourceId);
    if (activeId === sourceId) activeId = remainingIds[0];
  }
  if (targetTabId && targetTabId !== sourceId) {
    moveTab(sourceId, targetTabId, before);
    if (remainingIds.length >= 2) syncSplitTabOrder(layoutFor(layouts, remainingIds[0]));
  } else if (remainingIds.length) {
    moveDetachedTabAfterSplit(sourceId, remainingIds);
  }
  renderTabs();
  renderPaneLayout();
  persistSessions();
  focusTerminal();
}

tabsEl.addEventListener("dragover", (event) => {
  if (!draggedTabId || draggedSource !== "pane") return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
});

tabsEl.addEventListener("drop", (event) => {
  if (!draggedTabId || draggedSource !== "pane") return;
  event.preventDefault();
  const sourceId = draggedTabId;
  endTabDrag();
  detachPaneToSidebar(sourceId);
});

function moveTab(sourceId, targetId, before) {
  const sourceIndex = tabs.findIndex((tab) => tab.id === sourceId);
  const targetIndex = tabs.findIndex((tab) => tab.id === targetId);
  if (sourceIndex < 0 || targetIndex < 0 || sourceIndex === targetIndex) {
    return;
  }

  const [source] = tabs.splice(sourceIndex, 1);
  const target = tabs.find((tab) => tab.id === targetId);
  // Dropping into another group also adopts its pinned lane, so visual and
  // stored order agree. Metadata can always be changed in the session dialog.
  source.group = target.group;
  source.pinned = target.pinned;
  let insertIndex = tabs.findIndex((tab) => tab.id === targetId);
  if (!before) {
    insertIndex += 1;
  }
  tabs.splice(insertIndex, 0, source);
  draggedTabId = null;
  renderTabs();
  schedulePersist();
}

function finishRename(tab, value) {
  const next = value.trim();
  tab.customTitle = next || undefined;
  tab.renaming = false;
  renderTabs();
  schedulePersist();
}

function dropWebgl(tab) {
  if (!tab.webgl) {
    return;
  }

  try {
    tab.webgl.dispose();
  } catch {
    // already gone
  }
  tab.webgl = null;
}

function isMobileUi() {
  return document.documentElement.classList.contains("mobile-ui");
}

// Soft keyboards open on focus. Entering or switching a session must not
// ambush the user with the IME — only a tap on the grid focuses xterm.
function focusTerminal(tab = currentTab()) {
  if (!tab || isMobileUi()) return;
  tab.term.focus();
}

// WebGL uploads a texture the size of the whole xterm grid. A phone WebView
// redrawing a mirrored desktop-sized grid lagged input (0.7.28), so hardware
// rendering is allowed on phones only for phone-sized grids: local fit or
// MobileFitMode after the desktop PTY shrinks to the viewport.
const PHONE_GRID_MAX_COLS = 120;
const PHONE_GRID_MAX_ROWS = 50;

function webglAllowed(tab) {
  if (!settings.hardwareRendering) return false;
  if (!isMobileUi()) return true;
  if (!tab?.remoteGeometry) return true;
  if (!settings.mobileFitMode) return false;
  const cols = tab.mirrorSize?.cols ?? 0;
  const rows = tab.mirrorSize?.rows ?? 0;
  return cols > 0 && rows > 0 && cols <= PHONE_GRID_MAX_COLS && rows <= PHONE_GRID_MAX_ROWS;
}

function applyRenderer() {
  for (const tab of tabs) {
    if (webglAllowed(tab)) {
      if (isPaneVisible(tab)) {
        ensureWebgl(tab);
        ensureCanvas(tab);
      }
    } else {
      dropWebgl(tab);
      // When WebGL is disabled or disallowed (desktop toggle or large mobile
      // mirrors), fall back to CanvasAddon rather than DOM: DOM renders box
      // drawing and sparkline glyphs as text spans, leaving line-height gaps
      // and subpixel width drift, and is far slower on mobile.
      if (isPaneVisible(tab)) ensureCanvas(tab);
    }
  }
}

function ensureCanvas(tab) {
  if (tab.canvas || tab.webgl) return;
  try {
    tab.canvas = new CanvasAddon();
    tab.term.loadAddon(tab.canvas);
  } catch {
    tab.canvas = null;
  }
}

function dropCanvas(tab) {
  if (!tab.canvas) return;
  try {
    tab.canvas.dispose();
  } catch {
    // already gone
  }
  tab.canvas = null;
}

function ensureWebgl(tab) {
  if (tab.webgl || !webglAllowed(tab)) {
    return;
  }

  try {
    tab.webgl = new WebglAddon();
    tab.webgl.onContextLoss?.(() => {
      dropWebgl(tab);
      if (isPaneVisible(tab)) ensureCanvas(tab);
    });
    tab.term.loadAddon(tab.webgl);
    // WebGL supersedes the canvas fallback.
    dropCanvas(tab);
  } catch {
    tab.webgl = null;
  }
}

function patchTabRow(tab) {
  tab.pane.classList.toggle("exited", Boolean(tab.exited));
  if (tab.id === activeId) updateWorkspaceContext();
  if (tab.paneTitle) {
    tab.paneTitle.textContent = tab.customTitle || tab.title;
    tab.paneTitle.title = tab.customTitle || tab.title;
    tab.pane.setAttribute("aria-label", tab.customTitle || tab.title);
  }
  const row = tabsEl.querySelector(`[data-id="${CSS.escape(tab.id)}"]`);
  if (!row) {
    return;
  }

  row.classList.toggle("active", tab.id === activeId);
  row.classList.toggle("in-view", isPaneVisible(tab));
  if (!tab.hidden) row.setAttribute("aria-selected", String(tab.id === activeId));
  applyNotificationRow(row, tab);
  row.classList.toggle("unread", Boolean(tab.unread));
  row.classList.toggle("split-child", isSplitChild(layouts, tab.id));
  row.classList.toggle("split-parent", isSplitParent(layouts, tab.id));
  applySplitDepth(row, tab.id);
  const title = row.querySelector(".tab-title");
  if (title && !tab.renaming) {
    title.textContent = tab.customTitle || tab.title;
  }
  const meta = row.querySelector(".tab-meta");
  if (meta) {
    meta.textContent = sessionMetaText(tab);
  }
}

function activate(id, { focus = true } = {}) {
  const tab = tabs.find((item) => item.id === id);
  if (!tab || tab.hidden) {
    return;
  }

  if (activeId !== id) {
    sessionOptions.cancel();
    closeController.cancel();
    searchController.close({ focus: false });
    pasteController.cancel(currentTab());
  }
  activeId = id;
  notifications.acknowledge(tab);
  renderCwdNotice();
  tab.unread = false;
  renderPaneLayout();
  // Change the input target now: a keystroke before the next paint must not
  // reach the previously focused panel. Deferred focus could also steal a click.
  // On phones this would pop the IME; the grid tap focuses instead.
  if (focus && !searchController.isOpen && !isModalOpen() && settingsEl.classList.contains("hidden")) focusTerminal(tab);
  requestAnimationFrame(() => {
    if (!tabs.includes(tab) || tab.id !== activeId) return;
    tab.term.refresh(0, Math.max(0, tab.term.rows - 1));
    for (const item of visibleTabs()) applyFit(item);
  });
  schedulePersist();
}

function closeTab(id) {
  if (isModalOpen()) return;
  const tab = tabs.find((item) => item.id === id);
  if (tab) closeController.request(tab);
}

function removeTab(tab) {
  // Use object identity so an old confirmation cannot target a replacement session.
  const index = tabs.indexOf(tab);
  if (index < 0) {
    return;
  }

  const closingActive = activeId === tab.id;
  const ordered = openTabs();
  const visibleIndex = ordered.indexOf(tab);
  const neighbor = visibleTabs().find((item) => item !== tab);
  sessionOptions.cancel(tab);
  if (closingActive) searchController.close({ focus: false });
  tabs.splice(index, 1);
  layouts = normalizeLayouts(layouts, tabs);
  notifications.acknowledge(tab);
  pasteController.cancel(tab);
  if (!tab.exited || tab.mirror) post({ type: "kill", id: tab.id });
  dropWebgl(tab);
  dropCanvas(tab);
  tab.output.dispose();
  tab.resizeObserver?.disconnect();
  try {
    tab.term.dispose();
  } catch {
    // already gone
  }
  tab.pane.remove();

  if (closingActive) {
    const next = neighbor || ordered[visibleIndex + 1] || ordered[visibleIndex - 1] || null;
    activeId = next?.id ?? null;
    renderCwdNotice();
    renderTabs();
    if (next) {
      activate(next.id);
      return;
    }
    schedulePersist();
    renderPaneLayout();
    return;
  }

  renderTabs();
  renderPaneLayout();
  schedulePersist();
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    post({ type: "clipboard-write", data: text });
  }
}

async function readClipboard() {
  if (pendingDomPasteText !== null) {
    const inline = pendingDomPasteText;
    pendingDomPasteText = null;
    if (inline) return inline;
  }
  if (!isMobileUi()) {
    try {
      return await navigator.clipboard.readText();
    } catch {
      // Fall back to host bridge below.
    }
  }
  return new Promise((resolve) => {
    const requestId = uuid();
    clipboardWaiters.set(requestId, resolve);
    post({ type: "clipboard-read", requestId });
    setTimeout(() => {
      if (clipboardWaiters.has(requestId)) {
        clipboardWaiters.delete(requestId);
        resolve("");
      }
    }, 1000);
  });
}

// Large pastes go to a host temp file; the path is pasted instead of the
// text. On store failure or timeout the original text is pasted as before.
// An image-only clipboard becomes a temp PNG path the same way: TUI chats
// (hermes --tui) attach the image when the path starts the input.
async function readClipboardForPaste() {
  const text = await readClipboard();
  if (shouldStoreAsFile(text)) {
    const path = await storePasteAsFile(text);
    if (!path) {
      lastClipboardWasEmpty = false;
      return text;
    }
    diag("ui", `paste-file stored len=${text.length} path=${path}`);
    lastClipboardWasEmpty = false;
    return formatPastedPath(path);
  }
  const imagePath = text ? null : await storeClipboardImageAsFile();
  const result = pasteTextForClipboard(text, imagePath);
  lastClipboardWasEmpty = !result;
  return result;
}

// The host writes a temp PNG for an image-only clipboard and returns its path.
// On Mobile and Mirror the bridge uploads the clipboard image to the remote
// host's paste folder and returns that remote path.
function storeClipboardImageAsFile() {
  const active = currentTab();
  const timeoutMs = isMobileUi() || active?.mirror ? 30000 : PASTE_FILE_STORE_TIMEOUT_MS;
  return new Promise((resolve) => {
    const requestId = uuid();
    pasteFileWaiters.set(requestId, resolve);
    post({ type: "clipboard-image-store", requestId, id: active?.id ?? null });
    setTimeout(() => {
      if (pasteFileWaiters.has(requestId)) {
        pasteFileWaiters.delete(requestId);
        diag("ui", "clipboard-image store timeout");
        resolve(null);
      }
    }, timeoutMs);
  });
}

function storePasteAsFile(text) {
  const active = currentTab();
  const timeoutMs = isMobileUi() || active?.mirror ? 30000 : PASTE_FILE_STORE_TIMEOUT_MS;
  return new Promise((resolve) => {
    const requestId = uuid();
    pasteFileWaiters.set(requestId, resolve);
    post({ type: "paste-file-store", requestId, id: active?.id ?? null, data: text });
    setTimeout(() => {
      if (pasteFileWaiters.has(requestId)) {
        pasteFileWaiters.delete(requestId);
        diag("ui", "paste-file store timeout, falling back to text");
        resolve(null);
      }
    }, timeoutMs);
  });
}

function isZoomEvent(event) {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) {
    return false;
  }
  return (
    event.key === "+" ||
    event.key === "=" ||
    event.key === "-" ||
    event.key === "_" ||
    event.key === "0" ||
    event.code === "NumpadAdd" ||
    event.code === "NumpadSubtract" ||
    event.code === "Numpad0"
  );
}

function applyZoomDelta(delta) {
  if (delta === 0) {
    settings.zoom = 0;
  } else {
    settings.zoom = Math.min(16, Math.max(-8, settings.zoom + delta));
  }
  applyToTerminals();
  persistSettings();
}

const MAX_DIRECT_PASTE_BYTES = 32 * 1024 * 1024;

function extForMime(mime = "") {
  const m = mime.toLowerCase();
  if (m === "image/jpeg" || m === "image/jpg") return ".jpg";
  if (m === "image/webp") return ".webp";
  if (m === "image/gif") return ".gif";
  if (m === "image/heic") return ".heic";
  if (m === "image/bmp") return ".bmp";
  return ".png";
}

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  const chunk = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function uploadMobileBlob(tab, file) {
  if (!tab || tab.exited || !file || mobileUploads.size > 0) return;
  if (file.size > MAX_DIRECT_PASTE_BYTES) {
    tab.cwdNotice = t("Upload_Failed", { error: "32 MB max" });
    renderCwdNotice();
    return;
  }
  const fileName = file.name && /\.[a-z0-9]{1,12}$/i.test(file.name)
    ? file.name
    : `clipboard${extForMime(file.type)}`;
  const requestId = uuid();
  mobileUploads.set(requestId, { tabId: tab.id, fileName });
  tab.uploadNotice = t("Upload_Uploading", { name: fileName });
  renderCwdNotice();
  updateUploadButtons();
  try {
    const base64 = arrayBufferToBase64(await file.arrayBuffer());
    post({ type: "mobile-upload-bytes", requestId, id: tab.id, fileName, data: base64 });
  } catch (err) {
    mobileUploads.delete(requestId);
    tab.uploadNotice = "";
    tab.cwdNotice = t("Upload_Failed", { error: err?.message || String(err) });
    renderCwdNotice();
    updateUploadButtons();
  }
}

function attachCopyPaste(tab) {
  // Shortcuts and right-click use pasteController, including confirmation.
  // Stop xterm's native paste event so the text is not sent a second time.
  // On mobile soft keyboards (Gboard clipboard bar), route paste events here.
  tab.host.addEventListener("paste", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (!isMobileUi() || tab.exited) return;
    let pastedFile = event.clipboardData?.files?.[0] || null;
    if (!pastedFile && event.clipboardData?.items) {
      for (const item of event.clipboardData.items) {
        if (item.kind === "file") {
          pastedFile = item.getAsFile();
          if (pastedFile) break;
        }
      }
    }
    if (pastedFile) {
      void uploadMobileBlob(tab, pastedFile);
      return;
    }
    const inlineText = event.clipboardData?.getData?.("text/plain") || "";
    if (inlineText) pendingDomPasteText = inlineText;
    void pasteController.request(tab);
  }, true);
  tab.host.addEventListener("copy", (event) => {
    if (!tab.term.hasSelection()) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.clipboardData) {
      event.clipboardData.setData("text/plain", tab.term.getSelection());
    } else {
      copyText(tab.term.getSelection());
    }
  }, true);

  tab.term.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") {
      return true;
    }

    if (isZoomEvent(event)) {
      return false;
    }

    const key = event.key.toLowerCase();
    const isCopyKey = key === "c" || event.code === "KeyC";
    const isPasteKey = key === "v" || event.code === "KeyV";
    if ((event.ctrlKey || event.metaKey) && event.altKey && isCopyKey) {
      event.preventDefault();
      event.stopPropagation();
      if (tab.term.hasSelection()) {
        copyText(getPlainSelection(tab.term));
      }
      return false;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      if (isCopyKey && !event.shiftKey) {
        event.preventDefault();
        event.stopPropagation();
        if (tab.term.hasSelection()) {
          copyText(tab.term.getSelection());
        } else {
          post({ type: "write", id: tab.id, data: "\u0003" });
        }
        return false;
      }
      if (isPasteKey) {
        event.preventDefault();
        event.stopPropagation();
        if (event.repeat) {
          return false;
        }
        void pasteController.request(tab);
        return false;
      }
      if (event.shiftKey && isCopyKey) {
        event.preventDefault();
        event.stopPropagation();
        if (tab.term.hasSelection()) {
          copyText(tab.term.getSelection());
        }
        return false;
      }
    }
    // A TUI (Mimo/Codex-style Approve) hit-tests the live screen only. Snap out
    // of a deep history read before the key, but never drop the key itself —
    // swallowing Enter here broke Approve on 0.7.39.
    claimLiveScreenInput(tab.term, tab.host, { swallow: false });
    return true;
  });

  tab.host.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    if (tab.term.hasSelection()) {
      copyText(tab.term.getSelection());
      tab.term.clearSelection();
      return;
    }
    void pasteController.request(tab);
  });

  // Pointer gestures: live-screen claiming for scrolled-back clicks, tap replay
  // and drag selection while a TUI owns the mouse (see tui-mouse.js).
  attachTuiMouse(tab);
}

function newTab(options = {}) {
  // Restored tabs explicitly carry their own cwd (possibly null). Only a fresh
  // tab inherits the source/active session, never a title or another restored tab.
  const sourceTab = (options.splitFrom && tabs.find((item) => item.id === options.splitFrom)) || currentTab();
  const cwd = options.shell === "wsl" ? null : Object.hasOwn(options, "cwd") ? options.cwd : sourceTab?.shell === "wsl" ? null : sourceTab?.cwd;
  const metadata = sessionMetadata({ ...options, group: Object.hasOwn(options, "group") ? options.group : sourceTab?.group });
  const id = options.id || uuid();
  const index = options.title ? nextIndex : nextIndex++;
  const pane = document.createElement("div");
  pane.className = "pane";
  pane.dataset.id = id;
  pane.setAttribute("role", "region");
  const paneHead = document.createElement("div");
  paneHead.className = "pane-head";
  paneHead.draggable = true;
  paneHead.title = t("Pane_DragHint");
  const paneTitle = document.createElement("span");
  paneTitle.className = "pane-title";
  const paneActions = document.createElement("div");
  paneActions.className = "pane-head-actions";
  const paneSplitRight = document.createElement("button");
  paneSplitRight.type = "button";
  paneSplitRight.className = "pane-head-btn pane-split-right";
  paneSplitRight.append(icon("right"));
  paneSplitRight.title = t("SplitRight");
  paneSplitRight.setAttribute("aria-label", t("SplitRight"));
  paneSplitRight.addEventListener("click", (event) => { event.stopPropagation(); splitPane("columns", id); });
  const paneSplitDown = document.createElement("button");
  paneSplitDown.type = "button";
  paneSplitDown.className = "pane-head-btn pane-split-down";
  paneSplitDown.append(icon("down"));
  paneSplitDown.title = t("SplitDown");
  paneSplitDown.setAttribute("aria-label", t("SplitDown"));
  paneSplitDown.addEventListener("click", (event) => { event.stopPropagation(); splitPane("rows", id); });
  const paneDetach = document.createElement("button");
  paneDetach.type = "button";
  paneDetach.className = "pane-head-btn pane-detach";
  paneDetach.append(icon("detach"));
  paneDetach.title = t("Pane_Detach");
  paneDetach.setAttribute("aria-label", t("Pane_Detach"));
  paneDetach.addEventListener("click", (event) => { event.stopPropagation(); detachPane(id); });
  const paneClose = document.createElement("button");
  paneClose.type = "button";
  paneClose.className = "pane-close";
  paneClose.append(icon("close"));
  paneClose.title = t("ClosePanel");
  paneClose.setAttribute("aria-label", t("ClosePanel"));
  paneClose.addEventListener("click", (event) => { event.stopPropagation(); closeTab(id); });
  paneActions.append(paneSplitRight, paneSplitDown, paneDetach, paneClose);
  const paneState = document.createElement("span");
  paneState.className = "pane-state";
  paneState.setAttribute("aria-hidden", "true");
  paneHead.append(paneState, paneTitle, paneActions);
  paneHead.addEventListener("dragstart", (event) => {
    if (event.target.closest("button") || isModalOpen() || !settingsEl.classList.contains("hidden") || visibleTabs().length < 2) {
      event.preventDefault();
      return;
    }
    beginTabDrag(id, "pane", event, pane);
  });
  paneHead.addEventListener("dragend", () => endTabDrag());
  pane.append(paneHead);

  const hostEl = document.createElement("div");
  hostEl.className = "terminal-host";

  const overlay = document.createElement("div");
  overlay.className = "overlay";
  const overlayText = document.createElement("span");
  const overlayBtn = document.createElement("button");
  overlayBtn.type = "button";
  overlayBtn.textContent = t("Restart");
  if (options.startupCommand) {
    overlayBtn.textContent = t("RestartWithCommand");
    overlayBtn.title = options.startupCommand;
  }
  overlay.append(overlayText, overlayBtn);
  pane.append(hostEl, overlay);
  panesEl.append(pane);
  applyBackground(pane);

  const term = new Terminal({
    fontFamily: settings.fontFamily,
    fontSize: effectiveFontSize(),
    lineHeight: 1.2,
    letterSpacing: 0,
    cursorBlink: !isMobileUi(),
    cursorStyle: "bar",
    cursorWidth: 2,
    // Each buffered line costs memory and serialization time; weak phones get a smaller history.
    scrollback: isMobileUi() ? 2000 : 8000,
    allowProposedApi: true,
    allowTransparency: Boolean(settings.backgroundPath),
    theme: termTheme(),
    windowsPty: { backend: "conpty", buildNumber },
    linkHandler: {
      activate: (event, uri) => handleLink(event, uri)
    }
  });
  // A selection must survive the app's mouse reports (see tui-mouse.js).
  preserveSelectionOnMouseReports(term);
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon((event, uri) => handleLink(event, uri)));
  const serialize = new SerializeAddon();
  term.loadAddon(serialize);
  const search = new SearchAddon({ highlightLimit: SEARCH_HIGHLIGHT_LIMIT });
  term.loadAddon(search);
  // Unicode 11 widths match what TUIs (wcwidth, Ink) assume: emoji take two cells.
  // With xterm's default Unicode 6 table every wide glyph shifts the rest of its row.
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  term.open(hostEl);
  term.loadAddon(new SynchronizedOutputAddon());

  const tab = {
    ...metadata,
    id,
    title: options.title || t("SessionN", { index }),
    customTitle: options.customTitle || undefined,
    cwd: cwd || undefined,
    shell: options.shell || undefined,
    wslDistribution: options.wslDistribution || undefined,
    startupCommand: options.startupCommand || undefined,
    buffer: options.buffer || "",
    renaming: false,
    unread: false,
    exited: false,
    attachFailed: false,
    mirror: Boolean(options.mirror),
    remoteGeometry: Boolean(options.remoteGeometry),
    pane,
    paneHead,
    paneTitle,
    paneSplitRight,
    paneSplitDown,
    paneDetach,
    paneClose,
    host: hostEl,
    overlay,
    overlayText,
    overlayBtn,
    term,
    fit,
    ptySize: null,
    serialize,
    search,
    webgl: null,
    canvas: null,
    persistScrollback: isMobileUi() ? 1000 : undefined
  };

  overlayBtn.addEventListener("click", () => {
    if (tab.attachFailed) retryAttach(tab);
    else restart(tab);
  });
  pane.addEventListener("pointerdown", (event) => {
    if (!isPaneVisible(tab) || isModalOpen() || event.target.closest("button")) return;
    if (isMobileUi()) reclaimMobileFit(tab);
    else reclaimDesktopFit(tab);
    if (activeId !== id) activate(id, { focus: false });
  }, true);
  paneHead.addEventListener("click", (event) => { if (!event.target.closest("button") && !isModalOpen()) activate(id); });
  hostEl.addEventListener("focusin", () => {
    if (activeId !== id && isPaneVisible(tab) && !isModalOpen()) activate(id, { focus: false });
  });
  function postWrite(targetId, data) {
    if (tab.exited || tab.attachFailed) return;
    if (isMobileUi()) reclaimMobileFit(tab);
    else reclaimDesktopFit(tab);
    const isPaste = data.includes("\u001b[200~");
    // For bracketed paste (muse) send as single post — host will chunk efficiently in one Task.Run batch.
    // Per-chunk queueMicrotask/post caused visible inter-chunk pause ("мб между чанками большие паузы").
    if (isPaste) {
      const t0 = performance.now();
      diag("ui", `postWrite paste single id=${targetId} len=${data.length}`, targetId);
      queueMicrotask(() => {
        const t1 = performance.now();
        post({ type: "write", id: targetId, data });
        diag("ui", `postWrite paste posted ms=${(performance.now()-t1).toFixed(1)} queuedMs=${(performance.now()-t0).toFixed(1)}`, targetId);
      });
      return;
    }
    const chunks = chunkText(data, WRITE_CHUNK);
    if (chunks.length > 1) {
      const t0 = performance.now();
      diag("ui", `postWrite async large id=${targetId} len=${data.length} chunks=${chunks.length}`, targetId);
      queueMicrotask(() => {
        const t1 = performance.now();
        for (let i = 0; i < chunks.length; i++) post({ type: "write", id: targetId, data: chunks[i] });
        const dt = performance.now() - t1;
        if (dt > 10) diag("ui", `write post batch ${chunks.length} chunks ms=${dt.toFixed(1)}`, targetId);
      });
      setTimeout(() => {
        const dt = performance.now() - t0;
        diag("ui", `postWrite watchdog id=${targetId} after ${dt.toFixed(0)}ms`, targetId);
      }, 2000);
    } else {
      if (data.length > 100) diag("ui", `postWrite sync len=${data.length}`, targetId);
      for (const chunk of chunks) post({ type: "write", id: targetId, data: chunk });
    }
  }
  term.onData((data) => {
    if (tab.exited || tab.attachFailed) return;
    postWrite(id, mobileKeys.applyInput(data));
  });
  tab.output = createNotificationOutput(term, () => notifications.bell(tab), () => {
    syncScrollLock(tab);
    schedulePersist();
  });
  // Live sessions replay their own screen. Keep the disk snapshot as a fallback
  // until that replay has arrived, without rendering the history twice.
  if (options.buffer && !options.live) tab.output.write(options.buffer, true);
  term.onTitleChange((title) => {
    const cleaned = title?.trim();
    if (!cleaned || tab.customTitle) {
      return;
    }
    tab.title = cleaned;
    if (sessionFilter.value) renderTabs();
    else patchTabRow(tab);
    schedulePersist();
  });
  attachCopyPaste(tab);
  attachMirrorPan(tab);
  attachScrollToBottom(tab);
  tab.term.buffer.onBufferChange(() => syncScrollLock(tab));
  // xterm routes wheel events to native scrollback, requested mouse reports,
  // or alternate-buffer cursor keys. Reserve Ctrl/Meta+wheel for UI zoom.
  tab.term.attachCustomWheelEventHandler(event => !(event.ctrlKey || event.metaKey));
  syncScrollLock(tab);

  let lastHostSize = null;
  const observer = new ResizeObserver(() => {
    const size = { width: hostEl.clientWidth, height: hostEl.clientHeight };
    if (!isMobileUi() && lastHostSize && (size.width !== lastHostSize.width || size.height !== lastHostSize.height)) {
      tab.remotePtyOwner = false;
    }
    lastHostSize = size;
    if (!isPaneVisible(tab)) {
      return;
    }
    scheduleFit(tab);
  });
  observer.observe(hostEl);
  tab.resizeObserver = observer;

  insertAfter(tabs, tab, options.splitFrom);
  if (!options.skipActivate) {
    layouts = options.splitFrom ? splitSession(layouts, options.splitFrom, id, options.splitAxis)
      : normalizeLayouts(layouts, tabs);
  }
  if (!options.skipActivate && !tab.hidden) {
    ensureWebgl(tab);
    ensureCanvas(tab);
  }
  const cols = term.cols || 80;
  const rows = term.rows || 24;
  diag("restore", `newTab id=${id} live=${!!options.live} restored=${!!options.restored} hidden=${!!tab.hidden} shell=${tab.shell||""} startup=${(tab.startupCommand||"").slice(0,40)}`, id);
  if (options.live) {
    if (!options.deferAttach) {
      // Restore the pane layout before accepting cursor-addressed replay. Host
      // replies can arrive before the first animation frame fits the terminal.
      queueMicrotask(() => attachLiveTab(tab));
    }
  } else if (options.offline || tab.hidden || options.restored) {
    // The shell is gone (e.g. Windows restarted). Keep the saved screen, but
    // do not run a new shell over it: ConPTY startup clears the viewport, which
    // would then replace the saved history on the next autosave.
    tab.exited = true;
    tab.overlayText.textContent = t("SessionNotStarted");
    tab.overlay.classList.add("visible");
    diag("restore", `saved screen without live process id=${id}`, id);
  } else {
    const createMsg = { type: "create", id, cols, rows, cwd: cwd || undefined,
      shell: tab.shell, startupCommand: tab.startupCommand, wslDistribution: tab.wslDistribution };
    if (!options.skipActivate) {
      fit.fit();
      createMsg.cols = term.cols;
      createMsg.rows = term.rows;
    }
    post(createMsg);
    tab.ptySize = { cols: createMsg.cols, rows: createMsg.rows };
  }
  if (!options.skipActivate && !tab.hidden) {
    showHiddenSessions = false;
    sessionFilter.value = "";
    renderTabs();
    activate(id);
  }
  return tab;
}

function setOverlayAction(tab, mode) {
  if (mode === "retry-attach") {
    tab.overlayBtn.textContent = t("RetryAttach");
    tab.overlayBtn.title = "";
    return;
  }
  if (tab.startupCommand) {
    tab.overlayBtn.textContent = t("RestartWithCommand");
    tab.overlayBtn.title = tab.startupCommand;
  } else {
    tab.overlayBtn.textContent = t("Restart");
    tab.overlayBtn.title = "";
  }
}

function attachLiveTab(tab) {
  if (!tabs.includes(tab)) return;
  applyFit(tab, false);
  post({ type: "attach", id: tab.id, cols: tab.term.cols, rows: tab.term.rows });
  // Request replay before a PTY resize can emit a fresh repaint. Its old
  // size is unknown, even when xterm happens to fit at the default 80x24.
  applyFit(tab);
}

function retryAttach(tab) {
  if (!tab.attachFailed || isModalOpen()) return;
  sessionOptions.cancel(tab);
  closeController.cancel(tab);
  if (tab.id === activeId) searchController.close({ focus: false });
  pasteController.cancel(tab);
  tab.attachFailed = false;
  tab.exited = false;
  tab.overlay.classList.remove("visible");
  setOverlayAction(tab, "restart");
  notifications.acknowledge(tab);
  tab.output.reset();
  attachLiveTab(tab);
  focusTerminal(tab);
  renderTabs();
}

function preserveViewportSequence(term, banner) {
  const resetModes = "\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[0m\x1b[?25h";
  const buf = term.buffer?.normal;
  const rows = term.rows || 24;
  if (!buf) return `${resetModes}\x1b[H`;
  let lastUsedRow = -1;
  for (let r = rows - 1; r >= 0; r--) {
    const line = buf.getLine(buf.baseY + r);
    if (line && line.translateToString(true).length > 0) {
      lastUsedRow = r;
      break;
    }
  }
  if (lastUsedRow < 0) return `${resetModes}\x1b[H`;
  if (lastUsedRow === rows - 1) {
    return `${resetModes}\x1b[${rows};1H\r\n\x1b[90m${banner}\x1b[0m\x1b[${rows};1H${"\n".repeat(rows)}\x1b[H`;
  }
  return `${resetModes}\x1b[${lastUsedRow + 2};1H\x1b[2K\x1b[90m${banner}\x1b[0m\x1b[${rows};1H${"\n".repeat(lastUsedRow + 2)}\x1b[H`;
}

function refreshEnvironment(tab) {
  if (!tabs.includes(tab) || tab.hidden || isMobileUi() || isModalOpen()) return;
  sessionOptions.cancel(tab);
  closeController.cancel(tab);
  pasteController.cancel(tab);
  if (activeId !== tab.id) activate(tab.id, { focus: false });
  else if (!isPaneVisible(tab)) renderPaneLayout();
  searchController.close({ focus: false });
  tab.exited = false;
  tab.cwdNotice = "";
  renderCwdNotice();
  tab.overlay.classList.remove("visible");
  notifications.acknowledge(tab);
  tab.output.whenParsed(() => {
    if (!tabs.includes(tab) || tab.hidden) return;
    if (tab.remoteGeometry) layoutMirrorViewport(tab);
    else tab.fit.fit();
    tab.output.write(preserveViewportSequence(tab.term, t("Session_EnvRefreshedBanner")), true);
    try { tab.term.scrollToBottom(); } catch {}
    post({
      type: "restart",
      id: tab.id,
      cols: tab.term.cols,
      rows: tab.term.rows,
      cwd: tab.shell === "wsl" ? undefined : tab.cwd,
      shell: tab.shell,
      startupCommand: tab.startupCommand,
      wslDistribution: tab.wslDistribution
    });
    tab.ptySize = { cols: tab.term.cols, rows: tab.term.rows };
    focusTerminal(tab);
    renderTabs();
    schedulePersist();
  });
}

function restart(tab) {
  if (!tab.exited || isModalOpen()) return;
  sessionOptions.cancel(tab);
  closeController.cancel(tab);
  if (tab.id === activeId) searchController.close({ focus: false });
  pasteController.cancel(tab);
  tab.exited = false;
  tab.cwdNotice = "";
  renderCwdNotice();
  tab.overlay.classList.remove("visible");
  notifications.acknowledge(tab);
  tab.output.reset();
  if (tab.remoteGeometry) layoutMirrorViewport(tab);
  else tab.fit.fit();
  post({ type: "create", id: tab.id, cols: tab.term.cols, rows: tab.term.rows, cwd: tab.cwd,
    shell: tab.shell, startupCommand: tab.startupCommand, wslDistribution: tab.wslDistribution });
  tab.ptySize = { cols: tab.term.cols, rows: tab.term.rows };
  focusTerminal(tab);
  renderTabs();
}

function setUpdateBar(visible, text, options = {}) {
  clearTimeout(updateHideTimer);
  updateHideTimer = 0;
  updateBar.classList.toggle("hidden", !visible);
  updateBar.classList.toggle("error", Boolean(options.error));
  updateText.textContent = text || "";
  if (updateClose) {
    updateClose.classList.toggle("hidden", Boolean(options.hideClose));
  }
  updateApply.classList.toggle("hidden", Boolean(options.hideButton));
  updateApply.disabled = Boolean(options.disabled);
  if (options.buttonLabel) {
    updateApply.textContent = options.buttonLabel;
  }
  const progress = options.progress;
  if (!updateProgress) return;
  if (progress === undefined || progress === false || progress === null) {
    updateProgress.classList.add("hidden");
    updateProgress.classList.remove("indeterminate");
  } else {
    updateProgress.classList.remove("hidden");
    if (progress === true) {
      updateProgress.classList.add("indeterminate");
      updateProgressFill.style.width = "";
    } else {
      updateProgress.classList.remove("indeterminate");
      updateProgressFill.style.width = `${Math.max(0, Math.min(100, progress))}%`;
    }
  }
}

function handleUpdate(message) {
  if (message.status === "available") {
    setUpdateBar(true, t("UpdateAvailable", { latest: message.latest }), { buttonLabel: t("Update") });
    return;
  }
  const downloadView = updateProgressView(message, {
    download: t("UpdateDownload"),
    downloadPercent: t("UpdateDownloadPercent"),
    verifying: t("UpdateVerifying")
  });
  if (downloadView) {
    setUpdateBar(true, downloadView.text, {
      hideButton: true,
      hideClose: true,
      progress: downloadView.bar === "indeterminate" ? true : downloadView.percent
    });
    return;
  }
  if (message.status === "restarting") {
    setUpdateBar(true, t("UpdateRestarting", { latest: message.latest }), { hideButton: true, hideClose: true });
    return;
  }
  if (message.status === "installing") {
    // Android cannot install an APK silently: the system dialog is the last step.
    setUpdateBar(true, t("UpdateInstalling"), { hideButton: true, progress: 100 });
    return;
  }
  if (message.status === "current") {
    setUpdateBar(true, t("UpdateCurrent", { current: message.current }), {
      hideButton: true
    });
    updateHideTimer = setTimeout(() => setUpdateBar(false), 2500);
    return;
  }
  if (message.status === "unsupported" || message.status === "error") {
    setUpdateBar(true, message.message || t("UpdateFailed"), {
      error: true,
      hideButton: true
    });
  }
}

function fillFonts(list) {
  const preferred = [
    "Cascadia Code",
    "Cascadia Mono",
    "Nordwand Mono",
    "Roboto Mono",
    "Droid Sans Mono",
    "Noto Sans Mono",
    "Consolas",
    "Courier New",
    "JetBrains Mono",
    "Fira Code",
    "Source Code Pro",
    "Segoe UI"
  ];
  const names = [...new Set([...preferred, ...(list || [])])];
  fontFamilyEl.replaceChildren();
  for (const name of names) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = name;
    fontFamilyEl.append(option);
  }
  const current = settings.fontFamily.split(",")[0].trim().replaceAll('"', "");
  fontFamilyEl.value = names.includes(current) ? current : names[0];
}

function renderThemeGrid() {
  themeGrid.replaceChildren();
  for (const theme of THEMES) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `theme-card${theme.id === settings.themeId ? " active" : ""}`;
    button.setAttribute("aria-pressed", String(theme.id === settings.themeId));
    button.setAttribute("aria-label", theme.name);
    const swatch = document.createElement("span");
    swatch.className = "theme-swatch";
    swatch.setAttribute("aria-hidden", "true");
    swatch.style.setProperty("--preview-bg", theme.term.background);
    swatch.style.setProperty("--preview-side", theme.chrome.sidebar);
    swatch.style.setProperty("--preview-text", theme.term.foreground);
    swatch.style.setProperty("--preview-accent", theme.chrome.accent);
    const preview = document.createElement("span");
    preview.className = "theme-code";
    preview.textContent = ">_";
    swatch.append(preview);
    const label = document.createElement("span");
    label.className = "theme-name";
    label.textContent = theme.name;
    label.append(icon("check"));
    button.append(swatch, label);
    button.addEventListener("click", () => {
      settings.themeId = theme.id;
      applyChrome();
      applyToTerminals();
      persistSettings();
      renderThemeGrid();
      themeGrid.querySelector(".theme-card.active")?.focus({ preventScroll: true });
    });
    themeGrid.append(button);
  }
}

function applyPlatformSettings(mobile) {
  document.documentElement.classList.toggle("mobile-ui", mobile);
  for (const element of document.querySelectorAll("[data-desktop-only]")) element.hidden = mobile;
  for (const element of document.querySelectorAll("[data-mobile-only]")) element.hidden = !mobile;
  // Key bar at bottom changes #panes height; trigger fit so no top gap remains
  requestAnimationFrame(() => { try { window.dispatchEvent(new Event("resize")); } catch {} });
  const profilesButton = document.getElementById("launch-profiles-btn");
  const profilesLabel = mobile ? t("Profiles_Title").split(" ")[0] : t("Profiles_Title");
  profilesButton.title = profilesLabel;
  profilesButton.setAttribute("aria-label", profilesLabel);
  profilesButton.querySelector(".profile-button-label").textContent = profilesLabel;
  launchMenu.setMobile(mobile);
}

function syncGatewayForm() {
  const normalized = normalizeGatewaySettings(settings);
  settings.gatewayEnabled = normalized.enabled;
  settings.gatewayPort = normalized.port;
  settings.gatewayToken = normalized.token;
  gatewayEnabledEl.checked = normalized.enabled;
  gatewayPortEl.value = String(normalized.port);
  gatewayTokenEl.value = normalized.token;
  gatewayStatusEl.textContent = gatewayStatusText(gatewayState);
  gatewayHintEl.textContent = gatewayConnectHint(normalized.port, normalized.token.length > 0);
  if (mirrorUrlEl) mirrorUrlEl.value = settings.mirrorUrl || "";
  if (mirrorTokenEl) mirrorTokenEl.value = settings.mirrorToken || "";
  renderMirrorControls();
}

function renderMirrorControls() {
  const connected = mirrorState?.status === "connected";
  const connecting = mirrorState?.status === "connecting";
  if (mirrorStatusEl) mirrorStatusEl.textContent = mirrorStatusText(mirrorState);
  if (mirrorConnectBtn) mirrorConnectBtn.disabled = connecting;
  if (mirrorDiscoverBtn) mirrorDiscoverBtn.disabled = mirrorPeersState.loading;
  if (mirrorRefreshBtn) mirrorRefreshBtn.hidden = !connected;
  if (mirrorDisconnectBtn) mirrorDisconnectBtn.hidden = !connected;
  if (mirrorBarEl) mirrorBarEl.hidden = !connected || isMobileUi();
  if (mirrorBarLabelEl) mirrorBarLabelEl.textContent = t("Mirror_BarLabel", { host: mirrorState?.host || mirrorState?.url || "" });
  renderMirrorPeers();
}

function renderMirrorPeers() {
  if (!mirrorPeersEl) return;
  mirrorPeersEl.replaceChildren();
  if (mirrorPeersState.loading && !mirrorPeersState.peers.length) {
    const hint = document.createElement("p");
    hint.className = "shortcut-hint";
    hint.textContent = t("Mirror_PeersSearching");
    mirrorPeersEl.append(hint);
    return;
  }
  if (mirrorPeersState.error) {
    const hint = document.createElement("p");
    hint.className = "shortcut-hint";
    hint.textContent = mirrorPeersState.error;
    mirrorPeersEl.append(hint);
    return;
  }
  if (!mirrorPeersState.peers.length) {
    const hint = document.createElement("p");
    hint.className = "shortcut-hint";
    hint.textContent = t("Mirror_PeersEmpty");
    mirrorPeersEl.append(hint);
    return;
  }
  for (const peer of mirrorPeersState.peers) {
    const row = document.createElement("div");
    row.className = "mirror-peer";
    const info = document.createElement("div");
    info.className = "mirror-peer-info";
    const name = document.createElement("div");
    name.className = "mirror-peer-name";
    name.textContent = peer.name || peer.hostName || peer.ip;
    const meta = document.createElement("div");
    meta.className = peer.gatewayReachable && peer.approved ? "mirror-peer-meta mirror-peer-ready" : "mirror-peer-meta";
    const statusLabel = peer.gatewayReachable
      ? (peer.approved ? t("Mirror_PeerReady") : t("Mirror_PeerNeedsApproval"))
      : t("Mirror_PeerNoGateway");
    meta.textContent = `${peer.ip} · ${statusLabel}`;
    info.append(name, meta);

    const btn = document.createElement("button");
    btn.type = "button";
    if (!peer.gatewayReachable) btn.className = "ghost";
    btn.disabled = mirrorState?.status === "connecting";
    btn.textContent = peer.gatewayReachable && !peer.approved ? t("Mirror_PeerRequest") : t("Mirror_PeerConnect");
    btn.addEventListener("click", () => connectTailnetPeer(peer));
    row.append(info, btn);
    mirrorPeersEl.append(row);
  }
}

function syncMirrorState(message) {
  mirrorState = {
    status: message.status || "disconnected",
    url: message.url || "",
    host: message.host || "",
    error: message.error || "",
    sessions: Array.isArray(message.sessions) ? message.sessions : []
  };
  renderMirrorControls();
  if (isMobileUi()) return;

  const incoming = mirrorState.sessions;
  const incomingIds = new Set(incoming.map((s) => s.id));
  const retired = tabs.filter((tab) => tab.mirror && !incomingIds.has(tab.id));
  for (const tab of retired) {
    sessionOptions.cancel(tab);
    closeController.cancel();
    if (activeId === tab.id) {
      searchController.close({ focus: false });
      activeId = null;
    }
    pasteController.cancel(tab);
    notifications.acknowledge(tab);
    tabs.splice(tabs.indexOf(tab), 1);
    dropWebgl(tab);
    dropCanvas(tab);
    tab.output.dispose();
    tab.resizeObserver?.disconnect();
    try { tab.term.dispose(); } catch {}
    tab.pane.remove();
  }

  const created = [];
  for (const record of incoming) {
    const existing = tabs.find((tab) => tab.id === record.id);
    if (existing) {
      existing.title = record.title || existing.title;
      Object.assign(existing, sessionMetadata(record));
      if (record.cwd !== undefined) existing.cwd = record.cwd || undefined;
      if (record.shell !== undefined) existing.shell = record.shell || undefined;
      continue;
    }
    const tab = newTab({
      ...record,
      ...sessionMetadata(record),
      mirror: true,
      remoteGeometry: true,
      restored: true,
      live: true,
      deferAttach: true,
      skipActivate: true
    });
    created.push(tab);
  }

  layouts = normalizeLayouts(layouts, tabs);
  if (!activeId) {
    const fallback = openTabs()[0];
    if (fallback) activate(fallback.id, { focus: false });
  }
  renderTabs();
  renderPaneLayout();
  for (const tab of created) attachLiveTab(tab);
}

function syncSettingsForm() {
  hardwareRenderingEl.checked = settings.hardwareRendering !== false;
  if (mobileFitModeEl) mobileFitModeEl.checked = !!settings.mobileFitMode;
  if (languageEl) {
    languageEl.value = settings.language === "en" ? "en" : "ru";
    initI18n(settings.language);
  }
  syncGatewayForm();
  sessionDensityEl.value = settings.sessionDensity === "minimal" ? "minimal" : "standard";
  fontSizeEl.value = String(settings.fontSize);
  fontSizeValue.textContent = String(settings.fontSize);
  bgOpacityEl.value = String(Math.round(settings.backgroundOpacity * 100));
  bgOpacityValue.textContent = `${bgOpacityEl.value}%`;
  const current = settings.fontFamily.split(",")[0].trim().replaceAll('"', "");
  if ([...fontFamilyEl.options].some((option) => option.value === current)) {
    fontFamilyEl.value = current;
  }
  renderThemeGrid();
  syncMobileUploadLabels();
  applyChrome();
  applyToTerminals();
}

if (languageEl) {
  languageEl.addEventListener("change", () => {
    const newLang = languageEl.value === "en" ? "en" : "ru";
    settings.language = newLang;
    initI18n(newLang);
    persistSettings();
    renderTabs();
    renderPaneLayout();
    updatePaneToolbar();
    updateWorkspaceContext();
    syncSettingsForm();
  });
}

function openSettings() {
  if (isModalOpen()) return;
  pasteController.cancel(currentTab());
  searchController.close({ focus: false });
  settingsEl.classList.remove("hidden");
  appEl.inert = true;
  settingsClose.focus({ preventScroll: true });
  if (!isMobileUi()) discoverMirrorPeers();
}

function closeSettings() {
  settingsEl.classList.add("hidden");
  appEl.inert = false;
  if (currentTab()) focusTerminal(); else settingsBtn.focus({ preventScroll: true });
}

function toggleSidebar() {
  setSidebarCollapsed(!settings.sidebarCollapsed);
}

function setSidebarCollapsed(collapsed) {
  settings.sidebarCollapsed = !!collapsed;
  applyChrome();
  persistSettings();
  ignoreFitUntil = Date.now() + 200;
  cancelFit();
  scheduleFit();
}

// The mobile drawer and desktop controls share one persisted preference and fit path.
window.__terminalvSetSidebarCollapsed = setSidebarCollapsed;

function restoreSessions(records, savedLayouts, mobile = false) {
  if (!records?.length) {
    readyForPersist = true;
    if (!mobile) newTab();
    persistSessions();
    return;
  }

  const live = new Set(window.__liveIds || []);
  const liveTabs = [];
  let active = null;
  for (const record of records) {
    const isLive = live.has(record.id);
    const created = newTab({
      id: record.id,
      title: record.title,
      customTitle: record.customTitle,
      ...sessionMetadata(record),
      buffer: record.buffer,
      cwd: record.cwd,
      shell: record.shell,
      wslDistribution: record.wslDistribution,
      startupCommand: record.startupCommand,
      restored: true,
      offline: mobile && !isLive,
      live: isLive,
      deferAttach: isLive,
      skipActivate: true
    });
    if (isLive) liveTabs.push(created);
    if (record.active && !record.hidden) {
      active = record.id;
    }
  }
  nextIndex = tabs.length + 1;
  layouts = normalizeLayouts(savedLayouts, tabs);
  readyForPersist = true;
  const firstOpen = openTabs()[0];
  showHiddenSessions = !firstOpen;
  renderTabs();
  if (firstOpen) activate(active || firstOpen.id);
  else renderPaneLayout();
  if (liveTabs.length) {
    // Attach the active and visible panes first so the user sees their
    // terminal immediately while background sessions replay behind it.
    const visibleSet = new Set(visibleTabs().map((tab) => tab.id));
    const ordered = [
      ...liveTabs.filter((tab) => tab.id === activeId),
      ...liveTabs.filter((tab) => tab.id !== activeId && visibleSet.has(tab.id)),
      ...liveTabs.filter((tab) => tab.id !== activeId && !visibleSet.has(tab.id))
    ];
    queueMicrotask(() => {
      for (const tab of ordered) attachLiveTab(tab);
    });
  }
  persistSessions();
}

function applyAppInfo(message) {
  if (typeof message.version === "string" && message.version.trim()) {
    appVersion = message.version.trim();
    versionBtn.textContent = `v${appVersion}`;
  }
  const mobile = message.mobile === true;
  updateSupported = Boolean(message.updateSupported);
  versionBtn.disabled = (mobile && !updateSupported) || !appVersion;
  versionBtn.setAttribute("aria-label", `${mobile ? "TerminalV Mobile" : "TerminalV"}: ${appVersion ? `${t("VersionLoading")} ${appVersion}` : t("VersionLoading")}`);
  versionBtn.title = updateSupported
    ? t("CheckUpdates")
    : mobile
      ? t("VersionMobile", { version: appVersion ? `: ${appVersion}` : "" })
      : t("UpdateInstalledCopy");
}

function reconcileMobileSessions(message) {
  const records = message.sessions || [];
  const live = new Set(message.liveIds || []);
  const authoritative = message.sessionsAuthoritative === true;
  if (authoritative) {
    const ids = new Set(records.map(record => record.id));
    const retired = tabs.filter(tab => !ids.has(tab.id));
    if (retired.length) {
      // Keep the last phone screen in its archive. Removing a mirror view must
      // never send kill or otherwise stop its desktop process.
      post({ type: "archive-sessions", sessions: retired.map(tab => ({
        id: tab.id, title: tab.title, customTitle: tab.customTitle ?? null,
        ...sessionMetadata(tab), buffer: serializeSessionBuffer(tab), cwd: tab.cwd || null,
        shell: tab.shell || null
      })) });
      for (const tab of retired) {
        sessionOptions.cancel(tab);
        closeController.cancel();
        if (activeId === tab.id) {
          searchController.close({ focus: false });
          activeId = null;
        }
        pasteController.cancel(tab);
        notifications.acknowledge(tab);
        tabs.splice(tabs.indexOf(tab), 1);
        dropWebgl(tab);
        dropCanvas(tab);
        tab.output.dispose();
        tab.resizeObserver?.disconnect();
        tab.term.dispose();
        tab.pane.remove();
      }
    }
  }
  for (const tab of tabs) {
    if (live.has(tab.id) || (!authoritative && !message.reconnect)) continue;
    tab.exited = true;
    tab.overlayText.textContent = t("SessionNotConnected");
    tab.overlay.classList.add("visible");
  }
  for (const record of records) {
    const existing = tabs.find(tab => tab.id === record.id);
    if (!existing) {
      newTab({ ...record, ...sessionMetadata(record), restored: true,
        live: live.has(record.id), offline: !live.has(record.id), skipActivate: true });
      continue;
    }
    if (authoritative) {
      existing.title = record.title || existing.title;
      existing.customTitle = record.customTitle || undefined;
      Object.assign(existing, sessionMetadata(record));
    }
    if (live.has(record.id) && (existing.exited || existing.attachFailed || message.reconnect)) {
      existing.output.reset();
      existing.attachFailed = false;
      existing.exited = false;
      existing.ptySize = null;
      setOverlayAction(existing, "restart");
      existing.overlay.classList.remove("visible");
      post({ type: "attach", id: record.id, cols: existing.term.cols, rows: existing.term.rows });
      scheduleFit(existing);
    }
  }
  if (authoritative) {
    const order = new Map(records.map((record, index) => [record.id, index]));
    tabs.sort((a, b) => order.get(a.id) - order.get(b.id));
  }
  layouts = normalizeLayouts(layouts, tabs);
  const selected = tabs.find(tab => tab.id === activeId && !tab.hidden);
  if (!selected) activeId = null;
  const next = selected || tabs.find(tab => !tab.hidden && records.some(record => record.id === tab.id && record.active)) || openTabs()[0];
  if (next && !activeId) {
    showHiddenSessions = false;
    activate(next.id, { focus: false });
  }
  renderTabs();
  renderPaneLayout();
  persistSessions();
}

function handleHost(message) {
  if (!message || typeof message !== "object") {
    return;
  }

  if (extensions.receive(message)) return;

  if (message.type === "app-info") {
    applyAppInfo(message);
    applyPlatformSettings(message.mobile === true);
    return;
  }

  if (message.type === "mobile-session-catalog") {
    window.__liveIds = message.liveIds || [];
    reconcileMobileSessions(message);
    return;
  }

  if (message.type === "init") {
    applyPlatformSettings(message.mobile === true);
    extensions.initialize(message);
    shortcuts.setSupported(message.shortcutsSupported);
    launchProfiles.setProfiles(message.profiles);
    if (message.shellName) {
      shellName = message.shellName;
    }
    if (message.buildNumber) {
      buildNumber = message.buildNumber;
    }
    applyAppInfo(message);
    if (message.settings) {
      Object.assign(settings, message.settings);
      if (message.settings.language) initI18n(message.settings.language);
      else initI18n(settings.language);
    }
    // Hardware rendering on phones follows webglAllowed(): a mirrored
    // desktop-sized grid falls back to the canvas renderer, phone-sized
    // fit grids may use WebGL.
    gatewayState = message.gateway ?? null;
    fillFonts(message.fonts);
    window.__liveIds = message.liveIds || [];
    legacyHostNotice = message.connectionError || (message.cwdTrackingSupported === false
      ? t("LegacyCwd")
      : message.environmentRefreshSupported === false
        ? t("LegacyEnv")
        : "");
    syncSettingsForm();
    if (tabs.length === 0) {
      restoreSessions(message.sessions, message.layouts, message.mobile === true);
    } else if (message.mobile === true) {
      reconcileMobileSessions(message);
    } else {
      renderTabs();
    }
    renderCwdNotice();
    const pending = [...pendingRemoteSessions.values()];
    pendingRemoteSessions.clear();
    for (const created of pending) handleHost(created);
    return;
  }

  if (message.type === "remote-session-created") {
    if (typeof message.id !== "string" || !message.id.trim()) return;
    // A gateway request can arrive while the desktop is still restoring its
    // saved tabs. Keep those records authoritative until initialization ends.
    if (!readyForPersist) {
      pendingRemoteSessions.set(message.id, message);
      return;
    }
    if (tabs.some((tab) => tab.id === message.id)) return;
    newTab({
      id: message.id,
      cwd: message.cwd ?? null,
      shell: message.shell,
      startupCommand: message.startupCommand,
      wslDistribution: message.wslDistribution,
      group: "",
      live: true,
      skipActivate: true
    });
    layouts = normalizeLayouts(layouts, tabs);
    renderTabs();
    if (!activeId) activate(message.id);
    else renderPaneLayout();
    persistSessions();
    return;
  }

  if (message.type === "mirror-peers") {
    mirrorPeersState = {
      loading: false,
      peers: Array.isArray(message.peers) ? message.peers : [],
      error: message.error || ""
    };
    renderMirrorControls();
    return;
  }

  if (message.type === "mirror-state") {
    syncMirrorState(message);
    return;
  }

  if (message.type === "mirror-created") {
    if (typeof message.id === "string" && tabs.some((tab) => tab.id === message.id)) {
      activate(message.id);
    }
    return;
  }

  if (message.type === "shortcuts-created") {
    shortcuts.receive(message);
    return;
  }

  if (message.type === "profiles-saved") {
    launchProfiles.receive(message);
    return;
  }

  if (message.type === "launch-targets") {
    launchMenu.receive(message);
    return;
  }

  if (message.type === "update") {
    handleUpdate(message);
    return;
  }

  if (message.type === "background-picked") {
    settings.backgroundPath = message.path;
    applyToTerminals();
    persistSettings();
    return;
  }

  if (message.type === "clipboard-data") {
    const waiter = clipboardWaiters.get(message.requestId);
    if (waiter) {
      clipboardWaiters.delete(message.requestId);
      waiter(message.data ?? "");
    }
    return;
  }

  if (message.type === "paste-file-stored") {
    const waiter = pasteFileWaiters.get(message.requestId);
    if (waiter) {
      pasteFileWaiters.delete(message.requestId);
      if (!message.path && message.error && isMobileUi()) {
        lastPasteStoreError = message.error;
        const active = currentTab();
        if (active) active.cwdNotice = t("Upload_Failed", { error: message.error });
        else legacyHostNotice = t("Upload_Failed", { error: message.error });
        renderCwdNotice();
      }
      waiter(message.path ?? null);
    }
    return;
  }

  if (message.type === "mobile-upload-started") {
    const entry = mobileUploads.get(message.requestId);
    if (entry) {
      entry.fileName = message.fileName || "";
      const target = tabs.find((item) => item.id === (message.id || entry.tabId)) || currentTab();
      if (target) {
        target.uploadNotice = entry.fileName
          ? t("Upload_Uploading", { name: entry.fileName })
          : t("Upload_UploadingGeneric");
        renderCwdNotice();
      }
      updateUploadButtons();
    }
    return;
  }

  if (message.type === "mobile-file-uploaded") {
    const entry = mobileUploads.get(message.requestId);
    mobileUploads.delete(message.requestId);
    const target = tabs.find((item) => item.id === (message.id || entry?.tabId)) || currentTab();
    if (target) target.uploadNotice = "";
    if (message.canceled) {
      renderCwdNotice();
      updateUploadButtons();
      return;
    }
    if (message.error) {
      const errText = t("Upload_Failed", { error: message.error });
      if (target) target.cwdNotice = errText;
      else legacyHostNotice = errText;
      renderCwdNotice();
      updateUploadButtons();
      return;
    }
    if (typeof message.path === "string" && message.path.length > 0 && target && !target.exited) {
      if (target.cwdNotice) target.cwdNotice = "";
      renderCwdNotice();
      updateUploadButtons();
      reclaimMobileFit(target);
      claimLiveScreenInput(target.term, target.host, { swallow: false });
      target.term.paste(formatPastedPath(message.path));
      return;
    }
    renderCwdNotice();
    updateUploadButtons();
    return;
  }

  const tab = tabs.find((item) => item.id === message.id);
  if (!tab) {
    return;
  }

  if (message.type === "cwd") {
    if (tab.shell === "wsl") return; // Windows cwd metadata is not a Linux working directory.
    if (typeof message.cwd === "string" && message.cwd.length > 0) tab.cwd = message.cwd;
    if (message.notice) tab.cwdNotice = message.notice;
    renderCwdNotice();
    if (tab.id === activeId) updateWorkspaceContext();
    schedulePersist();
    return;
  }

  if (message.type === "data") {
    const chunk = message.data ?? "";
    if (tab.attachFailed) {
      tab.attachFailed = false;
      setOverlayAction(tab, "restart");
      tab.overlay.classList.remove("visible");
      renderTabs();
    }
    tab.output.write(chunk, message.replay === true);
    if (tab.id !== activeId && !tab.unread) {
      tab.unread = true;
      patchTabRow(tab);
    }
    return;
  }

  if (message.type === "pty-geometry") {
    if (!isMobileUi() && tab && Number.isInteger(message.cols) && Number.isInteger(message.rows) &&
        message.cols >= 1 && message.rows >= 1) {
      const cols = message.cols, rows = message.rows, remote = Boolean(message.remote);
      tab.remotePtyOwner = remote;
      tab.output.whenParsed(() => {
        if (!tabs.includes(tab)) return;
        tab.ptySize = { cols, rows };
        if (remote) {
          if (tab.term.cols !== cols || tab.term.rows !== rows) {
            tab.term.resize(cols, rows);
            syncTerminalViewport(tab.term);
            tab.term.refresh(0, Math.max(0, tab.term.rows - 1), tab.term.buffer.active.type === "alternate");
          }
        } else if (isPaneVisible(tab)) {
          applyFit(tab, true);
        }
      });
    }
    return;
  }

  if (message.type === "terminal-size") {
    // Fit mode: the desktop's window size must not override the phone grid on
    // initial attach, but if the desktop later reclaims its window grid while
    // the phone sits idle, record the new PTY size without fighting back until
    // the user interacts on the phone again.
    if (settings.mobileFitMode) {
      if (tab) {
        if (!tab.mobileFitClaimed) {
          tab.mobileFitClaimed = true;
          applyFit(tab);
        } else if (Number.isInteger(message.cols) && Number.isInteger(message.rows) &&
            message.cols >= 1 && message.rows >= 1) {
          tab.ptySize = { cols: message.cols, rows: message.rows };
        }
      }
      return;
    }
    setMirrorSize(tab, message.cols, message.rows);
    // Grid size changes the WebGL cost — re-evaluate hardware rendering.
    if (webglAllowed(tab)) ensureWebgl(tab); else { dropWebgl(tab); ensureCanvas(tab); }
    return;
  }

  if (message.type === "exit") {
    sessionOptions.cancel(tab);
    tab.attachFailed = false;
    tab.exited = true;
    closeController.cancel(tab);
    pasteController.cancel(tab);
    if (tab.id === activeId) closeMobileUploadMenu({ focus: false });
    syncScrollLock(tab);
    setOverlayAction(tab, "restart");
    tab.overlayText.textContent = t("ProcessExited", { code: message.code ?? 0 });
    tab.overlay.classList.add("visible");
    renderTabs();
    return;
  }

  if (message.type === "error") {
    sessionOptions.cancel(tab);
    closeController.cancel(tab);
    pasteController.cancel(tab);
    if (tab.id === activeId) closeMobileUploadMenu({ focus: false });
    if (message.retryAttach === true) {
      tab.attachFailed = true;
      tab.exited = false;
      setOverlayAction(tab, "retry-attach");
      tab.overlayText.textContent = message.code === "attach-timeout"
        ? t("SessionAttachTimeout")
        : (message.message || t("SessionAttachTimeout"));
    } else {
      tab.attachFailed = false;
      tab.exited = true;
      setOverlayAction(tab, "restart");
      tab.overlayText.textContent = message.message || t("SessionLaunchFailed");
    }
    tab.overlay.classList.add("visible");
    renderTabs();
  }
}

newTabBtn.addEventListener("click", () => newTab());
if (newTabArrowBtn) {
  newTabArrowBtn.addEventListener("click", () => {
    if (isModalOpen() && !launchMenu.isOpen) return;
    if (!settingsEl.classList.contains("hidden")) return;
    pasteController.cancel(currentTab());
    searchController.close({ focus: false });
    launchMenu.open(newTabArrowBtn);
  });
}
document.getElementById("launch-profiles-btn").addEventListener("click", () => {
  if (isModalOpen() || !settingsEl.classList.contains("hidden")) return;
  pasteController.cancel(currentTab());
  searchController.close({ focus: false });
  launchMenu.open();
});
emptyNewBtn.addEventListener("click", () => newTab());
updateApply.addEventListener("click", () => post({ type: "update-apply" }));
updateClose?.addEventListener("click", () => {
  setUpdateBar(false);
  if (!isModalOpen() && !searchController.isOpen && currentTab()) {
    focusTerminal();
  }
});
versionBtn.addEventListener("click", () => post({ type: "update-check" }));
const authorLink = document.getElementById("author-link");
const openAuthor = (event) => {
  event.preventDefault(); // Never navigate the terminal WebView or open an embedded popup.
  if (!isModalOpen() && settingsEl.classList.contains("hidden")) post({ type: "open-author" });
};
authorLink.addEventListener("click", openAuthor);
authorLink.addEventListener("auxclick", (event) => { if (event.button === 1) openAuthor(event); });
settingsBtn.addEventListener("click", openSettings);
searchBtn.addEventListener("click", () => {
  if (!isModalOpen() && settingsEl.classList.contains("hidden")) {
    searchController.open(currentTab());
  }
});
settingsClose.addEventListener("click", closeSettings);
settingsEl.addEventListener("click", (event) => {
  if (event.target === settingsEl) {
    closeSettings();
  }
});
collapseBtn.addEventListener("click", toggleSidebar);
bgPick.addEventListener("click", () => post({ type: "pick-background" }));
bgClear.addEventListener("click", () => {
  settings.backgroundPath = null;
  applyToTerminals();
  persistSettings();
});
fontFamilyEl.addEventListener("change", () => {
  settings.fontFamily = `${fontFamilyEl.value}, Roboto Mono, Droid Sans Mono, Noto Sans Mono, Consolas, monospace`;
  applyToTerminals();
  persistSettings();
});
fontSizeEl.addEventListener("input", () => {
  settings.fontSize = Number(fontSizeEl.value);
  fontSizeValue.textContent = String(settings.fontSize);
  applyToTerminals();
});
fontSizeEl.addEventListener("change", persistSettings);
sessionDensityEl.addEventListener("change", () => {
  settings.sessionDensity = sessionDensityEl.value === "minimal" ? "minimal" : "standard";
  applyChrome();
  persistSettings();
});
hardwareRenderingEl.addEventListener("change", () => {
  settings.hardwareRendering = hardwareRenderingEl.checked;
  applyRenderer();
  persistSettings();
});
if (mobileFitModeEl) mobileFitModeEl.addEventListener("change", () => {
  settings.mobileFitMode = mobileFitModeEl.checked;
  settings.MobileFitMode = settings.mobileFitMode;
  persistSettings();
  if (settings.mobileFitMode) {
    for (const tab of visibleTabs()) {
      tab.mobileFitClaimed = true;
      applyFit(tab, true);
    }
  } else {
    for (const tab of tabs) tab.mobileFitClaimed = false;
    post({ type: "release-geometry" });
  }
  // Fit mode shrinks the mirror grid to the phone and unlocks WebGL there.
  applyRenderer();
});
gatewayEnabledEl.addEventListener("change", () => {
  settings.gatewayEnabled = gatewayEnabledEl.checked;
  persistSettings();
});
gatewayPortEl.addEventListener("change", () => {
  const port = Number(gatewayPortEl.value);
  settings.gatewayPort = Number.isInteger(port) && port >= 1 && port <= 65535 ? port : 5454;
  syncGatewayForm();
  persistSettings();
});
gatewayCopyBtn.addEventListener("click", () => {
  if (!settings.gatewayToken) return;
  post({ type: "clipboard-write", data: settings.gatewayToken });
});
document.getElementById("tailnet-revoke")?.addEventListener("click", () => post({ type: "tailnet-revoke" }));
gatewayRegenBtn.addEventListener("click", () => {
  settings.gatewayToken = generateGatewayToken();
  syncGatewayForm();
  persistSettings();
});
function discoverMirrorPeers() {
  mirrorPeersState = { ...mirrorPeersState, loading: true, error: "" };
  renderMirrorControls();
  post({ type: "mirror-discover" });
}
function connectTailnetPeer(peer) {
  settings.mirrorUrl = peer.url;
  settings.mirrorToken = "";
  settings.mirrorTailnet = true;
  if (mirrorUrlEl) mirrorUrlEl.value = peer.url;
  if (mirrorTokenEl) mirrorTokenEl.value = "";
  persistSettings();
  mirrorState = { ...mirrorState, status: "connecting", error: "" };
  renderMirrorControls();
  post({ type: "mirror-connect", url: peer.url, tailnet: true });
}
function connectMirrorFromForm() {
  const normalized = normalizeMirrorUrl(mirrorUrlEl?.value ?? settings.mirrorUrl);
  settings.mirrorUrl = normalized || String(mirrorUrlEl?.value ?? "").trim();
  settings.mirrorToken = String(mirrorTokenEl?.value ?? "");
  settings.mirrorTailnet = false;
  if (mirrorUrlEl && normalized) mirrorUrlEl.value = normalized;
  persistSettings();
  mirrorState = { ...mirrorState, status: "connecting", error: "" };
  renderMirrorControls();
  post({ type: "mirror-connect", url: settings.mirrorUrl, token: settings.mirrorToken, tailnet: false });
}
mirrorDiscoverBtn?.addEventListener("click", discoverMirrorPeers);
mirrorConnectBtn?.addEventListener("click", connectMirrorFromForm);
mirrorRefreshBtn?.addEventListener("click", () => post({ type: "mirror-refresh" }));
mirrorDisconnectBtn?.addEventListener("click", () => post({ type: "mirror-disconnect" }));
mirrorBarRefreshBtn?.addEventListener("click", () => post({ type: "mirror-refresh" }));
mirrorBarDisconnectBtn?.addEventListener("click", () => post({ type: "mirror-disconnect" }));
mirrorBarNewBtn?.addEventListener("click", () => {
  const active = currentTab();
  post({ type: "mirror-create", cols: active?.term?.cols ?? 80, rows: active?.term?.rows ?? 24 });
});
bgOpacityEl.addEventListener("input", () => {
  settings.backgroundOpacity = Number(bgOpacityEl.value) / 100;
  bgOpacityValue.textContent = `${bgOpacityEl.value}%`;
  applyToTerminals();
});
bgOpacityEl.addEventListener("change", persistSettings);

window.addEventListener("focus", reclaimAllDesktopFits);
window.addEventListener("pointerdown", () => {
  if (!isMobileUi()) reclaimAllDesktopFits();
}, true);
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  if (isMobileUi()) {
    for (const item of visibleTabs()) reclaimMobileFit(item);
  } else {
    reclaimAllDesktopFits();
  }
});

window.addEventListener(
  "keydown",
  (event) => {
    if (!isMobileUi()) reclaimAllDesktopFits();
    if (!settingsEl.classList.contains("hidden")) {
      if (event.isComposing) return;
      if (event.key === "Escape" || ((event.ctrlKey || event.metaKey) && event.key === ",")) {
        event.preventDefault();
        closeSettings();
      } else if (event.key === "Tab") {
        const controls = [...settingsEl.querySelectorAll("button:not(:disabled), input:not(:disabled), select:not(:disabled)")]
          .filter((control) => control.getClientRects().length);
        const first = controls[0], last = controls.at(-1);
        if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
      }
      return;
    }
    if (isModalOpen() || event.target === sessionFilter) {
      return;
    }
    if (event.target.closest?.(".pane-divider")) return;
    const paneAction = paneShortcut(event);
    const editing = event.target.matches?.("input, textarea, select, [contenteditable=true]") &&
      !event.target.classList.contains("xterm-helper-textarea");
    if (paneAction && !editing && settingsEl.classList.contains("hidden")) {
      event.preventDefault();
      event.stopPropagation();
      if (paneAction === "columns" || paneAction === "rows") {
        if (!event.repeat) splitPane(paneAction);
      } else {
        const next = neighborPane(layoutGeometry(layoutFor(layouts, activeId)).panes, activeId, paneAction);
        if (next) activate(next);
      }
      return;
    }
    if (settingsEl.classList.contains("hidden")) {
      if (isSearchShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) searchController.open(currentTab());
        return;
      }
      if (searchController.handleKeyDown(event)) return;
    }
    if (event.key === "Escape" && !settingsEl.classList.contains("hidden")) {
      event.preventDefault();
      closeSettings();
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === ",") {
      event.preventDefault();
      if (settingsEl.classList.contains("hidden")) {
        openSettings();
      } else {
        closeSettings();
      }
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "b" && !event.shiftKey) {
      event.preventDefault();
      toggleSidebar();
      return;
    }
    if (isZoomEvent(event)) {
      event.preventDefault();
      if (event.key === "0" || event.code === "Numpad0") {
        applyZoomDelta(0);
      } else if (event.key === "-" || event.key === "_" || event.code === "NumpadSubtract") {
        applyZoomDelta(-1);
      } else {
        applyZoomDelta(1);
      }
      return;
    }
    if (event.ctrlKey && event.shiftKey && event.code === "KeyT") {
      event.preventDefault();
      newTab();
      return;
    }
    if (event.ctrlKey && event.shiftKey && event.code === "KeyW") {
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat && activeId) {
        closeTab(activeId);
      }
      return;
    }
    if (event.ctrlKey && event.key === "Tab") {
      event.preventDefault();
      const visible = openTabs();
      if (visible.length < 2) {
        return;
      }
      const index = visible.findIndex((tab) => tab.id === activeId);
      const next = event.shiftKey
        ? visible[(index - 1 + visible.length) % visible.length]
        : visible[(index + 1) % visible.length];
      showHiddenSessions = false;
      sessionFilter.value = "";
      renderTabs();
      activate(next.id);
      return;
    }
    if (event.altKey && event.key >= "1" && event.key <= "9") {
      event.preventDefault();
      const tab = openTabs()[Number(event.key) - 1];
      if (tab) {
        showHiddenSessions = false;
        sessionFilter.value = "";
        renderTabs();
        activate(tab.id);
      }
    }
  },
  true
);

window.addEventListener(
  "wheel",
  (event) => {
    if (isModalOpen() || searchController.contains(event.target) || event.target === sessionFilter) {
      return;
    }
    if (!(event.ctrlKey || event.metaKey)) {
      return;
    }
    event.preventDefault();
    applyZoomDelta(event.deltaY < 0 ? 1 : -1);
  },
  { passive: false, capture: true }
);

const webview = host();
if (webview) {
  webview.addEventListener("message", (event) => handleHost(event.data));
  post({ type: "ready" });
} else {
  emptyEl.querySelector(".empty-sub").textContent =
    t("OpenInTerminalV");
}
