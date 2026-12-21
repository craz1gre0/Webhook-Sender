import {
  DEFAULTS,
  REQUEST_TIMEOUT_MS,
  parseWebhookUrl,
  hostPattern,
  resolvePayloadStyle,
  buildPayloads,
  buildTestPayload,
  MAX_PARTS,
} from "./common.js";
import { startLog, logEvent, clearLogs, clipText, serializeError } from "./logger.js";

const PART_DELAY_MS = 400; // 分段之間的間隔，降低被限速的機率
const MAX_RATE_LIMIT_RETRIES = 3;
const PERMISSION_WAIT_MS = 25000; // Service Worker 閒置 30 秒會被終止，等待時間要低於此值
const inFlight = new Set(); // 防止同一分頁連按快捷鍵重複送出

// ───────────── 事件（Service Worker 的監聽器必須在最上層同步註冊） ─────────────

// 1.5.0 起「長度上限 maxLength」改為「每段長度 partLength」，移除舊設定
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.local.remove("maxLength");
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "send-webhook") sendCurrentPage(tab);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // 只接受擴充功能自己的頁面（popup、紀錄頁）
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return;

  switch (msg?.action) {
    case "run-test":
      runTest(msg).then(sendResponse);
      return true;
    case "permission-result":
      handlePermissionResult(msg);
      return;
    case "clear-logs":
      clearLogs().then(() => sendResponse({ ok: true }));
      return true;
  }
});

// 設定變更：記錄實際寫入 storage 的值（含舊值），可確認「儲存」是否真的生效
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  const settingChanges = Object.fromEntries(
    Object.entries(changes).filter(([key]) => key in DEFAULTS),
  );
  if (Object.keys(settingChanges).length === 0) return;
  logEvent("settings", "info", `設定已變更：${Object.keys(settingChanges).join(", ")}`, {
    changes: settingChanges,
  });
});

chrome.permissions.onAdded.addListener((p) => {
  logEvent("permission", "success", `已授權網域：${(p.origins ?? []).join(", ")}`, { permissions: p });
  resolvePermissionWaiters(true);
});

chrome.permissions.onRemoved.addListener((p) => {
  logEvent("permission", "info", `已移除網域授權：${(p.origins ?? []).join(", ")}`, { permissions: p });
});

// ───────────── 快捷鍵傳送 ─────────────

async function sendCurrentPage(tab) {
  tab ??= (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  const tabId = tab?.id;
  if (tabId == null) return;

  const log = startLog("send", {
    trigger: "hotkey",
    tab: { id: tabId, url: tab.url, title: tab.title },
  });

  if (inFlight.has(tabId)) {
    await log.finish("skipped", "前一次傳送尚未完成，忽略這次快捷鍵");
    return;
  }
  inFlight.add(tabId);

  const done = async (result, message) => {
    log.step("顯示通知");
    const via = await notify(tabId, message, result === "success");
    log.step(`通知方式：${via}`);
    await log.finish(result, message);
  };

  try {
    // 1. 設定
    const settings = await chrome.storage.local.get(DEFAULTS);
    const { webhookUrl, ...rest } = settings;
    log.entry.webhook = webhookUrl;
    log.entry.settings = rest;
    log.step("讀取設定", rest);

    const target = parseWebhookUrl(webhookUrl);
    if (!target) {
      await done("error", "⚠ 請先在擴充功能中設定 Webhook URL");
      return;
    }

    // 2. 讀取頁面
    log.step("注入腳本讀取頁面", { mode: settings.sendMode, format: settings.sendFormat });
    let page;
    try {
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId },
        func: gatherPage,
        args: [settings.sendMode, settings.sendFormat],
      });
      page = injection?.result;
    } catch (err) {
      log.entry.error = serializeError(err);
      log.step("注入失敗", { error: err.message });
      await done("error", "✗ 無法讀取此頁面（瀏覽器內建頁面或受保護頁面）");
      return;
    }

    log.entry.page = {
      url: page?.url,
      title: page?.title,
      type: page?.type,
      contentLength: page?.content?.length ?? 0,
      selectionLength: page?.selectionLength ?? 0,
    };
    log.step("取得頁面內容", log.entry.page);

    if (!page?.content) {
      const msg = settings.sendMode === "selection" ? "⚠ 沒有選取任何文字" : "⚠ 頁面沒有內容";
      await done("skipped", msg);
      return;
    }

    // 3. 組 payload
    const style = resolvePayloadStyle(settings.payloadStyle, target);
    log.entry.payloadStyle = { setting: settings.payloadStyle, resolved: style };
    log.step("Payload 格式", log.entry.payloadStyle);

    const { payloads, truncated, neededParts, partLength } = buildPayloads(
      style,
      {
        url: page.url,
        title: page.title,
        content: page.content,
        timestamp: new Date().toISOString(),
        type: page.type,
        format: page.type === "selection" ? "text" : settings.sendFormat,
      },
      Number(settings.partLength) || 0,
    );
    const total = payloads.length;
    log.entry.parts = { total, needed: neededParts, max: MAX_PARTS, partLength, setting: settings.partLength };
    if (total > 1) log.step(`內容超過每段 ${partLength} 字，分成 ${total} 段`, log.entry.parts);
    if (neededParts > MAX_PARTS) log.step(`超過最多 ${MAX_PARTS} 段，後面的內容未送出`);

    // 4. 送出（依序，一段失敗就停止）
    if (total > 1) await notify(tabId, `傳送中…（共 ${total} 段）`, null);
    for (let i = 0; i < total; i++) {
      if (i > 0) await sleep(PART_DELAY_MS);
      const r = await performRequest(log, target, payloads[i], { index: i + 1, total });
      if (!r.ok) {
        const where = total > 1 ? `第 ${i + 1}/${total} 段` : "";
        await done("error", `✗ ${where}傳送失敗：${r.message}`);
        return;
      }
    }

    let message = total > 1 ? `✓ 已傳送（共 ${total} 段）` : "✓ 已傳送";
    if (truncated) message += `，超過 ${MAX_PARTS} 段，後面的內容未送出`;
    await done("success", message);
  } catch (err) {
    log.entry.error = serializeError(err);
    log.step("未預期的錯誤", { error: err.message });
    await done("error", `✗ ${err.message}`);
  } finally {
    inFlight.delete(tabId);
  }
}

// ───────────── 測試（由 popup 觸發） ─────────────

async function runTest({ url, payloadStyle }) {
  const log = startLog("test", { trigger: "popup", webhook: url });
  try {
    const target = parseWebhookUrl(url);
    if (!target) {
      const message = "URL 格式不正確";
      await log.finish("error", message);
      return { ok: false, message };
    }

    const style = resolvePayloadStyle(payloadStyle, target);
    log.entry.payloadStyle = { setting: payloadStyle, resolved: style };
    log.step("Payload 格式", log.entry.payloadStyle);

    await waitForHostPermission(target, log);

    const payload = buildTestPayload(style, new Date().toISOString());
    const r = await performRequest(log, target, payload);
    await log.finish(r.ok ? "success" : "error", r.ok ? `測試成功 (HTTP ${r.status})` : `測試失敗：${r.message}`);
    return r;
  } catch (err) {
    log.entry.error = serializeError(err);
    await log.finish("error", `測試失敗：${err.message}`);
    return { ok: false, message: err.message };
  }
}

// ───────────── HTTP 請求（完整記錄 request / response） ─────────────

async function performRequest(log, target, payload, part = { index: 1, total: 1 }) {
  const body = JSON.stringify(payload);
  const headers = { "Content-Type": "application/json" };
  const granted = await chrome.permissions.contains({ origins: [hostPattern(target)] });
  const label = part.total > 1 ? `第 ${part.index}/${part.total} 段：` : "";

  log.entry.permissionGranted = granted;
  const exchange = {
    part: `${part.index}/${part.total}`,
    request: {
      method: "POST",
      url: target.href,
      headers,
      bodyBytes: new TextEncoder().encode(body).length,
      timeoutMs: REQUEST_TIMEOUT_MS,
      ...clipText(body),
    },
    response: null,
    error: null,
    retries: [],
  };
  (log.entry.exchanges ??= []).push(exchange);

  for (let attempt = 1; ; attempt++) {
    log.step(`${label}送出請求`, { attempt, bytes: exchange.request.bodyBytes, permissionGranted: granted });

    const t0 = performance.now();
    let res;
    try {
      res = await fetch(target.href, {
        method: "POST",
        headers,
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      const durationMs = Math.round(performance.now() - t0);
      exchange.error = serializeError(err);
      log.step(`${label}請求失敗`, { durationMs, name: err.name, error: err.message });

      if (err.name === "TimeoutError") {
        return { ok: false, message: `連線逾時 (${REQUEST_TIMEOUT_MS / 1000} 秒)` };
      }
      const hint = granted ? "" : "（尚未授權此網域，請在設定中重新儲存並按允許）";
      return { ok: false, message: `${err.message}${hint}` };
    }

    const durationMs = Math.round(performance.now() - t0);
    let text;
    try {
      text = await res.text();
    } catch (err) {
      text = "";
      log.step(`${label}讀取回應內容失敗`, { error: err.message });
    }

    exchange.response = {
      status: res.status,
      statusText: res.statusText,
      ok: res.ok,
      redirected: res.redirected,
      type: res.type,
      url: res.url,
      headers: Object.fromEntries(res.headers.entries()),
      durationMs,
      ...clipText(text),
    };
    log.step(`${label}收到回應`, { status: res.status, durationMs, bodyLength: text.length });

    // 被限速：依伺服器指示等待後重試
    if (res.status === 429 && attempt <= MAX_RATE_LIMIT_RETRIES) {
      const waitMs = retryAfterMs(res, text);
      exchange.retries.push({ attempt, status: 429, waitMs, body: text.slice(0, 500) });
      log.step(`${label}被限速 (HTTP 429)，等待後重試`, { waitMs, attempt });
      await sleep(waitMs);
      continue;
    }

    if (res.ok) return { ok: true, status: res.status, message: `HTTP ${res.status}` };

    const detail = describeErrorBody(text);
    return {
      ok: false,
      status: res.status,
      message: `HTTP ${res.status}${detail ? ` - ${detail}` : ""}`,
    };
  }
}

/** Discord 在 body 的 retry_after（秒），其他服務多用 Retry-After 標頭（秒） */
function retryAfterMs(res, text) {
  let seconds;
  try {
    seconds = JSON.parse(text).retry_after;
  } catch {
    // 不是 JSON
  }
  seconds ??= Number(res.headers.get("retry-after"));
  const ms = Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 1000;
  return Math.min(Math.max(Math.ceil(ms), 250), 10000);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 從錯誤回應中取出可讀的原因，例如 Discord 的 {"message": "Cannot send an empty message"} */
function describeErrorBody(text) {
  if (!text) return "";
  try {
    const json = JSON.parse(text);
    const msg = json.message ?? json.error ?? json.error_description ?? json.detail;
    if (msg) return String(typeof msg === "object" ? JSON.stringify(msg) : msg).slice(0, 150);
  } catch {
    // 不是 JSON
  }
  return text.replace(/\s+/g, " ").trim().slice(0, 150);
}

// ───────────── 網域授權等待 ─────────────
// popup 請求權限時，授權視窗會讓 popup 關閉，所以測試改在背景執行，並等使用者回應授權。

const permissionWaiters = new Set();

function resolvePermissionWaiters(granted) {
  for (const resolve of [...permissionWaiters]) resolve(granted);
}

function handlePermissionResult({ granted, pattern }) {
  if (!granted) {
    logEvent("permission", "error", `使用者拒絕網域授權：${pattern}`, { pattern });
    resolvePermissionWaiters(false);
  }
}

async function waitForHostPermission(target, log) {
  const pattern = hostPattern(target);

  let resolveWait;
  let timer;
  const waiting = new Promise((resolve) => {
    resolveWait = (value) => {
      clearTimeout(timer);
      permissionWaiters.delete(resolveWait);
      resolve(value);
    };
    permissionWaiters.add(resolveWait);
    timer = setTimeout(() => resolveWait(null), PERMISSION_WAIT_MS);
  });

  if (await chrome.permissions.contains({ origins: [pattern] })) {
    resolveWait(true);
    log.step("網域已授權", { pattern });
    return true;
  }

  log.step("等待使用者授權網域", { pattern, timeoutMs: PERMISSION_WAIT_MS });
  const answer = await waiting;
  const granted = await chrome.permissions.contains({ origins: [pattern] });
  if (answer === null) log.step("等待授權逾時，仍嘗試送出", { granted });
  else log.step(granted ? "使用者已授權網域" : "使用者拒絕授權，仍嘗試送出", { granted });
  return granted;
}

// ───────────── 通知 ─────────────

/** 優先用頁面 toast，無法注入時改用工具列圖示 badge。ok: true 成功 / false 失敗 / null 進行中。回傳實際使用的方式 */
async function notify(tabId, message, ok) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: showToast,
      args: [message, ok],
    });
    return "toast";
  } catch {
    try {
      const color = ok === null ? "#3b82f6" : ok ? "#22c55e" : "#ef4444";
      await chrome.action.setBadgeBackgroundColor({ tabId, color });
      await chrome.action.setBadgeText({ tabId, text: ok === null ? "…" : ok ? "✓" : "!" });
      await chrome.action.setTitle({ tabId, title: message });
      setTimeout(() => {
        chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
        chrome.action.setTitle({ tabId, title: chrome.runtime.getManifest().name }).catch(() => {});
      }, 4000);
      return "badge";
    } catch {
      return "none（分頁已關閉）";
    }
  }
}

// ───────────── 以下函式會被注入到網頁執行，必須自給自足，不能引用外部變數 ─────────────

function gatherPage(mode, format) {
  const readSelection = () => {
    // window.getSelection() 讀不到 input / textarea 內的選取
    const el = document.activeElement;
    if (el && typeof el.selectionStart === "number" && el.selectionStart !== el.selectionEnd) {
      return el.value.slice(el.selectionStart, el.selectionEnd);
    }
    return window.getSelection()?.toString() ?? "";
  };

  const selection = mode === "fullpage" ? "" : readSelection();
  let content = "";
  let type = "fullpage";

  if (selection.trim()) {
    content = selection;
    type = "selection";
  } else if (mode !== "selection") {
    // 只讀需要的那一種；innerText 會觸發重新排版，代價較高
    content = format === "html" ? document.body?.innerHTML ?? "" : document.body?.innerText ?? "";
  }

  return {
    url: location.href,
    title: document.title,
    content,
    type,
    selectionLength: selection.length,
  };
}

function showToast(message, ok) {
  const ID = "__webhook_sender_toast__";
  document.getElementById(ID)?.remove();

  // Shadow DOM 隔離網頁 CSS；樣式用 CSSOM 設定，不受頁面 CSP / Trusted Types 限制
  const host = document.createElement("div");
  host.id = ID;
  Object.assign(host.style, {
    all: "initial",
    position: "fixed",
    top: "16px",
    right: "16px",
    zIndex: "2147483647",
    pointerEvents: "none",
  });

  const box = document.createElement("div");
  box.textContent = message;
  Object.assign(box.style, {
    padding: "10px 18px",
    borderRadius: "8px",
    font: "14px/1.4 system-ui, sans-serif",
    color: "#fff",
    background: ok === null ? "#3b82f6" : ok ? "#22c55e" : "#ef4444",
    boxShadow: "0 4px 12px rgba(0,0,0,0.3)",
    maxWidth: "360px",
    wordBreak: "break-word",
    opacity: "0",
    transition: "opacity 0.25s ease",
  });

  host.attachShadow({ mode: "closed" }).appendChild(box);
  (document.body ?? document.documentElement).appendChild(host);

  void box.offsetWidth; // 強制 reflow，讓淡入動畫生效
  box.style.opacity = "1";

  setTimeout(() => {
    box.style.opacity = "0";
    setTimeout(() => host.remove(), 300);
  }, ok === false ? 4000 : 2500);
}

