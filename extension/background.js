importScripts("diagnostics.js");
const HOST = "local.tabmemory.monitor";
const RETRY_ALARM = "tabmemory-check-bridge";
let port;
let heartbeat;
let refreshTimer;
let collecting = false;
let requested = false;
let profileId;
let displayedStatus;
const analyzeTab = TabMemoryDiagnostics.createAnalyzer(chrome);
const diagnosticRequests = new Set();

async function handleDiagnostic(command, destination) {
  if (command?.type !== "analyze" || typeof command.requestId !== "string" || command.requestId.length > 128 ||
      diagnosticRequests.has(command.requestId)) return;
  diagnosticRequests.add(command.requestId);
  if (diagnosticRequests.size > 128) diagnosticRequests.delete(diagnosticRequests.values().next().value);
  const result = await analyzeTab(command);
  if (port !== destination) return;
  try {
    destination.postMessage({ type: "detail_result", profileId: await getProfileId(),
      requestId: command.requestId, tabId: command.tabId, documentId: command.documentId, ...result });
  } catch { /* A closed native port will cause a bounded timeout in the UI. */ }
}

async function getProfileId() {
  if (!profileId) {
    const stored = await chrome.storage.local.get("profileId");
    profileId = stored.profileId || crypto.randomUUID();
    if (!stored.profileId) await chrome.storage.local.set({ profileId });
  }
  return profileId;
}

function setStatus(status) {
  if (status === displayedStatus) return;
  displayedStatus = status;
  const title = {
    online: "TabMemory · 已发送至桌面悬浮窗",
    waiting: "TabMemory · 等待桌面应用",
    offline: "TabMemory · 未连接本机通信桥，点击重试",
  }[status];
  chrome.action.setTitle({ title });
  chrome.action.setBadgeText({ text: status === "online" ? "" : "!" });
}

async function sampleTab(tab) {
  const title = (tab.title || "").replace(/(?:https?|file|chrome(?:-extension)?):\/\/[^\s]+/gi, "").trim();
  const result = {
    id: tab.id, title: title.slice(0, 200) || "未命名标签页",
    discarded: Boolean(tab.discarded), documentId: null, rendererIds: [], complete: false,
  };
  if (result.discarded) return result;

  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId: tab.id });
    const active = (frames || []).filter(frame => frame.documentLifecycle === "active");
    const main = active.find(frame => frame.frameId === 0);
    const identified = active.filter(frame => Number.isSafeInteger(frame.processId) && frame.processId > 0);
    result.documentId = main?.documentId || null;
    result.rendererIds = [...new Set(identified.map(frame => frame.processId))];
    result.complete = Boolean(result.documentId) && identified.length === active.length &&
      active.every(frame => !frame.errorOccurred);
  } catch {
    // A tab can close, go to sleep or become inaccessible while it is sampled.
  }
  return result;
}

async function makeSnapshot() {
  const profileId = await getProfileId();
  const open = (await chrome.tabs.query({})).filter(tab => !tab.incognito && tab.id >= 0);
  const tabs = [];
  for (let i = 0; i < open.length; i += 24) {
    tabs.push(...await Promise.all(open.slice(i, i + 24).map(sampleTab)));
  }
  return { type: "snapshot", profileId, detailVersion: 1, tabs };
}

async function publish() {
  refreshTimer = undefined;
  if (!port || collecting) return;
  const destination = port;
  collecting = true;
  requested = false;
  try {
    const snapshot = await makeSnapshot();
    if (port === destination) destination.postMessage(snapshot);
  } catch {
    // Keep the last valid snapshot until a new sample or the app's expiry deadline.
  } finally {
    collecting = false;
    if (requested) scheduleRefresh();
  }
}

function scheduleRefresh(delay = 350) {
  requested = true;
  if (port && !collecting && refreshTimer === undefined) {
    refreshTimer = setTimeout(publish, delay);
  }
}

function connect() {
  if (port) return;
  let connection;
  try {
    connection = chrome.runtime.connectNative(HOST);
  } catch {
    setStatus("offline");
    return;
  }
  port = connection;
  connection.onMessage.addListener(message => {
    if (port === connection && message.type === "status") {
      setStatus(message.delivered ? "online" : "waiting");
      if (Array.isArray(message.commands)) {
        for (const command of message.commands.slice(0, 4)) void handleDiagnostic(command, connection);
      }
    }
  });
  connection.onDisconnect.addListener(() => {
    // Reading lastError acknowledges Chrome's diagnostic when the host is absent.
    void chrome.runtime.lastError;
    if (port !== connection) return;
    port = undefined;
    clearInterval(heartbeat);
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    setStatus("offline");
  });
  heartbeat = setInterval(() => scheduleRefresh(0), 10_000);
  scheduleRefresh(0);
}

chrome.tabs.onCreated.addListener(() => scheduleRefresh());
chrome.tabs.onRemoved.addListener(() => scheduleRefresh());
chrome.tabs.onReplaced.addListener(() => scheduleRefresh());
chrome.tabs.onUpdated.addListener((_id, changes) => {
  if ("title" in changes || "status" in changes || "discarded" in changes) scheduleRefresh();
});
chrome.webNavigation.onCommitted.addListener(() => scheduleRefresh());
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === RETRY_ALARM) connect();
});
chrome.action.onClicked.addListener(() => {
  connect();
  scheduleRefresh(0);
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
chrome.alarms.create(RETRY_ALARM, { periodInMinutes: 1 });
connect();
