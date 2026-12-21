// background.js、popup.js、logs.js 共用

export const DEFAULTS = {
  webhookUrl: "",
  sendMode: "auto", // auto | selection | fullpage
  sendFormat: "text", // text | html
  partLength: 0, // 每段（每則訊息）最多幾字，0 = 用服務的上限；通用 JSON 為 0 時不分段
  payloadStyle: "auto", // auto | generic | discord | slack
};

export const REQUEST_TIMEOUT_MS = 10000;

/** 驗證並解析 webhook URL，只接受 http/https，不合法回傳 null */
export function parseWebhookUrl(raw) {
  try {
    const url = new URL(String(raw).trim());
    return url.protocol === "https:" || url.protocol === "http:" ? url : null;
  } catch {
    return null;
  }
}

/** 權限用的 match pattern（不含 port，Chrome 會比對任意 port） */
export function hostPattern(url) {
  return `${url.protocol}//${url.hostname}/*`;
}

// ───────────── Payload 格式 ─────────────

/** 聊天類服務：送出的欄位名稱與單則訊息字數上限 */
const CHAT_STYLES = {
  discord: { key: "content", limit: 2000, bold: (t) => `**${t}**` },
  slack: { key: "text", limit: 40000, bold: (t) => `*${t}*` },
  googlechat: { key: "text", limit: 4000, bold: (t) => `*${t}*` },
};

/** 最多分成幾段，避免整頁長文洗版 */
export const MAX_PARTS = 10;

/** 每段長度的最小值，太小會讓標題、網址塞不下 */
export const MIN_PART_LENGTH = 200;

/** auto 時依網址判斷，其他用通用 JSON */
export function resolvePayloadStyle(style, url) {
  if (style && style !== "auto") return style;
  const host = url.hostname;
  if (/(^|\.)discord(app)?\.com$/.test(host) && url.pathname.startsWith("/api/webhooks")) return "discord";
  if (host === "hooks.slack.com") return "slack";
  if (host === "chat.googleapis.com") return "googlechat";
  return "generic";
}

/**
 * 把長文字切段：第一段最多 firstSize 字，之後每段最多 restSize 字。
 * 優先在換行處切，其次空白，都沒有才硬切。
 */
export function splitText(text, firstSize, restSize = firstSize) {
  const parts = [];
  let rest = text;
  let size = firstSize;
  while (rest.length > size) {
    let cut = rest.lastIndexOf("\n", size);
    if (cut < size * 0.5) cut = rest.lastIndexOf(" ", size);
    if (cut < size * 0.5) cut = size;
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut--; // 不要切斷 emoji 等 surrogate pair
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
    if (rest[0] === "\n" || rest[0] === " ") rest = rest.slice(1);
    size = restSize;
  }
  if (rest || parts.length === 0) parts.push(rest);
  return parts;
}

/**
 * data: { url, title, content, timestamp, type, format }
 * partLength: 使用者設定的每段長度，0 = 預設
 * 回傳 { payloads, truncated, neededParts, partLength }
 *
 *   聊天類：每則不超過 min(設定值, 服務上限)，開頭標 (1/3)，第一段附標題與網址
 *   通用 JSON：有設定且超過才分段，每段多 part / totalParts 欄位
 *   超過 MAX_PARTS 段時，後面的內容不送出（truncated = true）
 */
export function buildPayloads(style, data, partLength = 0) {
  const chat = CHAT_STYLES[style];
  const custom = partLength > 0 ? Math.max(MIN_PART_LENGTH, partLength) : 0;

  if (!chat) {
    if (!custom || data.content.length <= custom) {
      return { payloads: [{ ...data, truncated: false }], truncated: false, neededParts: 1, partLength: custom || null };
    }
    const all = splitText(data.content, custom);
    const chunks = all.slice(0, MAX_PARTS);
    const truncated = all.length > MAX_PARTS;
    const payloads = chunks.map((chunk, i) => ({
      ...data,
      content: chunk,
      part: i + 1,
      totalParts: chunks.length,
      truncated: truncated && i === chunks.length - 1,
    }));
    return { payloads, truncated, neededParts: all.length, partLength: custom };
  }

  const limit = custom ? Math.min(custom, chat.limit) : chat.limit;
  const title = (data.title || "(無標題)").slice(0, 200);
  const header = `${chat.bold(title)}\n${data.url.slice(0, 1000)}\n\n`;
  const RESERVED = 60; // 分段標記 (10/10) 與截斷說明
  const firstSize = Math.max(50, limit - header.length - RESERVED);
  const restSize = Math.max(50, limit - RESERVED);

  const all = splitText(data.content, firstSize, restSize);
  const chunks = all.slice(0, MAX_PARTS);
  const truncated = all.length > MAX_PARTS;

  const n = chunks.length;
  const payloads = chunks.map((chunk, i) => {
    const label = n > 1 ? `(${i + 1}/${n})` : "";
    let text = i === 0 ? `${label ? `${label} ` : ""}${header}${chunk}` : `${label}\n${chunk}`;
    if (i === n - 1 && truncated) {
      text += `\n\n…（內容過長，只送出前 ${MAX_PARTS} 段，原本需要 ${all.length} 段）`;
    }
    return { [chat.key]: text };
  });

  return { payloads, truncated, neededParts: all.length, partLength: limit };
}

export function buildTestPayload(style, timestamp) {
  const chat = CHAT_STYLES[style];
  const message = "Webhook Sender 測試訊息";
  if (chat) return { [chat.key]: `✅ ${message}\n${timestamp}` };
  return { test: true, message, timestamp };
}

// ───────────── 紀錄遮蔽（分享紀錄時隱藏 webhook 金鑰） ─────────────

/** 像 token / id 的路徑片段只留前 4 碼（一般單字如 webhooks 保留），查詢參數值全部遮蔽 */
export function maskUrl(raw) {
  const url = parseWebhookUrl(raw);
  if (!url) return raw;
  const looksSecret = (seg) => seg.length >= 16 || (seg.length >= 8 && /\d/.test(seg));
  const path = url.pathname
    .split("/")
    .map((seg) => (looksSecret(seg) ? `${seg.slice(0, 4)}****` : seg))
    .join("/");
  const query = [...url.searchParams.keys()].map((k) => `${encodeURIComponent(k)}=****`).join("&");
  return `${url.protocol}//${url.host}${path}${query ? `?${query}` : ""}`;
}

export function maskLogEntry(entry) {
  const e = structuredClone(entry);
  if (e.webhook) e.webhook = maskUrl(e.webhook);
  for (const x of [e, ...(e.exchanges ?? [])]) {
    if (x.request?.url) x.request.url = maskUrl(x.request.url);
    if (x.response?.url) x.response.url = maskUrl(x.response.url);
  }
  const change = e.changes?.webhookUrl;
  if (change) {
    if (change.oldValue) change.oldValue = maskUrl(change.oldValue);
    if (change.newValue) change.newValue = maskUrl(change.newValue);
  }
  return e;
}

export const LOG_KIND_LABELS = {
  send: "傳送",
  test: "測試",
  settings: "設定",
  permission: "權限",
};

export const LOG_RESULT_LABELS = {
  success: "成功",
  error: "失敗",
  skipped: "略過",
  info: "資訊",
};
