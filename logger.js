// 紀錄寫入（只由 background.js 使用，確保同一時間只有一個寫入者）

export const LOG_KEY = "logs";
const MAX_ENTRIES = 200;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024; // chrome.storage.local 上限約 10 MB，保留空間給設定
const BODY_LOG_LIMIT = 64 * 1024; // 單筆紀錄中 request / response body 最多保留的字元數

const encoder = new TextEncoder();
let writeQueue = Promise.resolve();

function enqueue(task) {
  const run = writeQueue.then(task);
  writeQueue = run.catch((err) => console.error("[Webhook Sender] 寫入紀錄失敗", err));
  return run;
}

export function appendLog(entry) {
  const tag = `[Webhook Sender] ${entry.kind} ${entry.result}`;
  (entry.result === "error" ? console.warn : console.log)(tag, entry.message, entry);

  return enqueue(async () => {
    const { [LOG_KEY]: logs = [] } = await chrome.storage.local.get(LOG_KEY);
    logs.unshift(entry);
    trim(logs);
    await chrome.storage.local.set({ [LOG_KEY]: logs });
  });
}

export function clearLogs() {
  return enqueue(() => chrome.storage.local.remove(LOG_KEY));
}

function trim(logs) {
  if (logs.length > MAX_ENTRIES) logs.length = MAX_ENTRIES;
  const sizes = logs.map((e) => encoder.encode(JSON.stringify(e)).length);
  let total = sizes.reduce((a, b) => a + b, 0);
  while (logs.length > 1 && total > MAX_TOTAL_BYTES) {
    logs.pop();
    total -= sizes.pop();
  }
}

/**
 * 建立一筆紀錄，過程中用 step() 記下每個步驟（含相對時間），最後 finish() 寫入。
 */
export function startLog(kind, fields = {}) {
  const started = Date.now();
  const entry = {
    id: `${started.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    time: new Date(started).toISOString(),
    kind,
    result: "pending",
    message: "",
    durationMs: 0,
    ...fields,
    steps: [],
    env: {
      version: chrome.runtime.getManifest().version,
      userAgent: navigator.userAgent,
    },
  };
  let finished = false;

  return {
    entry,
    step(msg, data) {
      const s = { t: Date.now() - started, msg };
      if (data !== undefined) s.data = data;
      entry.steps.push(s);
    },
    finish(result, message, extra) {
      if (finished) return Promise.resolve();
      finished = true;
      Object.assign(entry, extra, { result, message, durationMs: Date.now() - started });
      return appendLog(entry);
    },
  };
}

/** 單次紀錄（沒有步驟的事件，例如權限變更） */
export function logEvent(kind, result, message, fields = {}) {
  return startLog(kind, fields).finish(result, message);
}

/** 長文字只保留前段，並記錄原始長度 */
export function clipText(text) {
  const str = String(text ?? "");
  return str.length > BODY_LOG_LIMIT
    ? { body: str.slice(0, BODY_LOG_LIMIT), bodyLength: str.length, bodyClippedInLog: true }
    : { body: str, bodyLength: str.length, bodyClippedInLog: false };
}

export function serializeError(err) {
  if (!err) return null;
  return {
    name: err.name,
    message: err.message ?? String(err),
    stack: err.stack,
    cause: err.cause ? String(err.cause) : undefined,
  };
}
