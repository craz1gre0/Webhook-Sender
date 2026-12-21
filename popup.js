import { DEFAULTS, MIN_PART_LENGTH, parseWebhookUrl, hostPattern, LOG_KIND_LABELS } from "./common.js";

const $ = (id) => document.getElementById(id);
const RECENT_LOG_MS = 3 * 60 * 1000;

init();

async function init() {
  const settings = await chrome.storage.local.get(DEFAULTS);
  $("webhookUrl").value = settings.webhookUrl;
  $("sendMode").value = settings.sendMode;
  $("sendFormat").value = settings.sendFormat;
  $("payloadStyle").value = settings.payloadStyle;
  $("partLength").value = settings.partLength > 0 ? settings.partLength : "";
  syncFormatState();

  // 顯示實際設定的快捷鍵（使用者可能改過）
  const commands = await chrome.commands.getAll();
  const shortcut = commands.find((c) => c.name === "send-webhook")?.shortcut;
  $("shortcut").textContent = shortcut || "未設定";

  showRecentResult();
}

/** 授權視窗會讓 popup 關閉；重新開啟時顯示剛才的測試 / 傳送結果 */
async function showRecentResult() {
  const { logs = [] } = await chrome.storage.local.get("logs");
  const last = logs.find((e) => e.kind === "test" || e.kind === "send");
  if (!last || Date.now() - Date.parse(last.time) > RECENT_LOG_MS) return;
  const type = last.result === "success" ? "ok" : last.result === "error" ? "err" : "warn";
  showStatus(`上次${LOG_KIND_LABELS[last.kind]}：${last.message}`, type);
}

$("saveBtn").addEventListener("click", save);
$("testBtn").addEventListener("click", test);
$("webhookUrl").addEventListener("keydown", (e) => {
  if (e.key === "Enter") save();
});
$("sendMode").addEventListener("change", syncFormatState);

// URL 以外的選項不需要授權，一改就自動儲存，避免「改了沒按儲存」
for (const id of ["sendMode", "sendFormat", "payloadStyle"]) {
  $(id).addEventListener("change", saveOptions);
}
// 每段長度：打字時不存（避免存到打一半的數字），離開欄位或按 Enter 才存
$("partLength").addEventListener("change", saveOptions);

function readPartLength() {
  const n = parseInt($("partLength").value, 10);
  return n > 0 ? Math.max(MIN_PART_LENGTH, n) : 0;
}

async function saveOptions() {
  const partLength = readPartLength();
  $("partLength").value = partLength || "";
  await chrome.storage.local.set({
    sendMode: $("sendMode").value,
    sendFormat: $("sendFormat").value,
    payloadStyle: $("payloadStyle").value,
    partLength,
  });
  showStatus(partLength ? `已自動儲存（每段最多 ${partLength} 字）` : "已自動儲存（每段長度用預設）", "ok");
}
$("shortcutLink").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: `${browserScheme()}://extensions/shortcuts` });
});
$("logsLink").addEventListener("click", (e) => {
  e.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL("logs.html") });
});

// 「僅選取文字」一定是純文字，格式選項無意義
function syncFormatState() {
  $("sendFormat").disabled = $("sendMode").value === "selection";
}

// Edge 的內建頁面是 edge://，其他 Chromium 瀏覽器用 chrome://
function browserScheme() {
  const isEdge =
    navigator.userAgentData?.brands?.some((b) => b.brand === "Microsoft Edge") ??
    navigator.userAgent.includes("Edg/");
  return isEdge ? "edge" : "chrome";
}

function readUrl() {
  const raw = $("webhookUrl").value.trim();
  if (!raw) {
    showStatus("請先輸入 Webhook URL", "err");
    return null;
  }
  const url = parseWebhookUrl(raw);
  if (!url) showStatus("URL 格式不正確（需為 http:// 或 https://）", "err");
  return url;
}

/**
 * 必須在點擊事件中、任何 await 之前呼叫，才保有 user gesture。
 * 注意：授權視窗出現時 popup 可能會被關閉，之後的程式不一定會執行。
 */
function requestHostPermission(url) {
  const pattern = hostPattern(url);
  const request = chrome.permissions.request({ origins: [pattern] }).catch(() => false);
  request.then((granted) => {
    chrome.runtime.sendMessage({ action: "permission-result", granted, pattern }).catch(() => {});
  });
  return request;
}

function save() {
  const url = readUrl();
  if (!url) return;

  const partLength = readPartLength();
  // 先寫入設定（不等待），再請求權限：就算授權視窗讓 popup 關閉，設定也已送出寫入
  const writing = chrome.storage.local.set({
    webhookUrl: url.href,
    sendMode: $("sendMode").value,
    sendFormat: $("sendFormat").value,
    payloadStyle: $("payloadStyle").value,
    partLength,
  });
  const permission = requestHostPermission(url);

  $("webhookUrl").value = url.href;
  $("partLength").value = partLength || "";
  showStatus("已儲存，確認網域授權中…", "");

  Promise.all([writing, permission]).then(
    ([, granted]) => {
      if (granted) showStatus("已儲存", "ok");
      else showStatus("已儲存，但未授權此網域，部分 Webhook 可能無法送出", "warn");
    },
    (err) => showStatus(`儲存失敗：${err.message}`, "err"),
  );
}

function test() {
  const url = readUrl();
  if (!url) return;

  // 測試在背景執行：授權視窗讓 popup 關閉時，測試仍會完成並寫入紀錄
  const response = chrome.runtime.sendMessage({
    action: "run-test",
    url: url.href,
    payloadStyle: $("payloadStyle").value,
  });
  requestHostPermission(url);

  setBusy(true);
  showStatus("測試中…", "");
  response
    .then((r) => {
      if (r?.ok) showStatus(`測試成功 (HTTP ${r.status})`, "ok");
      else showStatus(`測試失敗：${r?.message ?? "沒有回應"}`, "err");
    })
    .catch((err) => showStatus(`測試失敗：${err.message}`, "err"))
    .finally(() => setBusy(false));
}

function setBusy(busy) {
  $("saveBtn").disabled = busy;
  $("testBtn").disabled = busy;
}

function showStatus(msg, type) {
  const el = $("status");
  el.textContent = msg;
  el.className = "status " + type;
}
