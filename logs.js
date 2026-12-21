import { maskLogEntry, LOG_KIND_LABELS, LOG_RESULT_LABELS } from "./common.js";

const $ = (id) => document.getElementById(id);
const openIds = new Set();
let logs = [];

load();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && "logs" in changes) {
    logs = changes.logs.newValue ?? [];
    render();
  }
});

$("kindFilter").addEventListener("change", render);
$("resultFilter").addEventListener("change", render);
$("exportBtn").addEventListener("click", exportLogs);
$("clearBtn").addEventListener("click", async () => {
  if (!confirm("確定要清除所有紀錄？")) return;
  await chrome.runtime.sendMessage({ action: "clear-logs" });
});

async function load() {
  ({ logs = [] } = await chrome.storage.local.get("logs"));
  render();
}

function filtered() {
  const kind = $("kindFilter").value;
  const result = $("resultFilter").value;
  return logs.filter((e) => (!kind || e.kind === kind) && (!result || e.result === result));
}

function forSharing(entry) {
  return $("maskToggle").checked ? maskLogEntry(entry) : entry;
}

// 所有紀錄內容（網頁標題、回應內容）都可能來自外部，一律用 textContent，不用 innerHTML
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children.filter((c) => c != null));
  return node;
}

function render() {
  const items = filtered();
  $("count").textContent = `共 ${logs.length} 筆，顯示 ${items.length} 筆`;

  const list = $("list");
  list.replaceChildren();
  if (items.length === 0) {
    list.append(el("div", { className: "empty", textContent: "沒有紀錄" }));
    return;
  }
  for (const entry of items) list.append(renderEntry(entry));
}

function renderEntry(entry) {
  const wrap = el("div", { className: "entry" + (openIds.has(entry.id) ? " open" : "") });

  const sub = entry.page?.title || entry.tab?.title || "";
  const exchanges = getExchanges(entry);
  const lastStatus = exchanges.at(-1)?.response?.status;
  const metaParts = [];
  if (exchanges.length > 1) metaParts.push(`${exchanges.length} 段`);
  if (lastStatus) metaParts.push(`HTTP ${lastStatus}`);
  if (entry.durationMs) metaParts.push(`${entry.durationMs} ms`);

  const summary = el(
    "div",
    { className: "summary" },
    el("span", { className: "time", textContent: formatTime(entry.time) }),
    el("span", { className: "badge kind", textContent: LOG_KIND_LABELS[entry.kind] ?? entry.kind }),
    el("span", {
      className: `badge r-${entry.result}`,
      textContent: LOG_RESULT_LABELS[entry.result] ?? entry.result,
    }),
    el(
      "span",
      { className: "msg", title: entry.message },
      entry.message,
      sub ? el("span", { className: "sub", textContent: sub }) : null,
    ),
    el("span", { className: "meta", textContent: metaParts.join(" · ") }),
  );
  summary.addEventListener("click", () => {
    if (openIds.has(entry.id)) openIds.delete(entry.id);
    else openIds.add(entry.id);
    wrap.classList.toggle("open");
  });

  wrap.append(summary, renderDetails(entry));
  return wrap;
}

function renderDetails(entry) {
  const box = el("div", { className: "details" });

  if (entry.steps?.length) {
    const ol = el("ul", { className: "steps" });
    for (const s of entry.steps) {
      ol.append(
        el(
          "li",
          {},
          el("span", { className: "t", textContent: `+${s.t} ms` }),
          s.msg,
          s.data !== undefined ? el("span", { className: "d", textContent: `  ${JSON.stringify(s.data)}` }) : null,
        ),
      );
    }
    box.append(el("h3", { textContent: "步驟" }), ol);
  }

  const exchanges = getExchanges(entry);
  for (const x of exchanges) {
    const tag = exchanges.length > 1 ? `（第 ${x.part} 段）` : "";
    if (x.request) {
      const { body, ...info } = x.request;
      box.append(el("h3", { textContent: `Request${tag}` }), el("pre", { textContent: JSON.stringify(info, null, 2) }));
      box.append(el("h3", { textContent: `Request Body${tag}` }), el("pre", { textContent: prettyJson(body) }));
    }
    if (x.retries?.length) {
      box.append(
        el("h3", { textContent: `限速重試${tag}` }),
        el("pre", { textContent: JSON.stringify(x.retries, null, 2) }),
      );
    }
    if (x.response) {
      const { body, ...info } = x.response;
      box.append(el("h3", { textContent: `Response${tag}` }), el("pre", { textContent: JSON.stringify(info, null, 2) }));
      box.append(
        el("h3", { textContent: `Response Body${tag}` }),
        el("pre", { textContent: body ? prettyJson(body) : "(空白)" }),
      );
    }
    if (x.error) {
      box.append(el("h3", { textContent: `錯誤${tag}` }), el("pre", { textContent: JSON.stringify(x.error, null, 2) }));
    }
  }

  if (entry.error) {
    box.append(el("h3", { textContent: "錯誤" }), el("pre", { textContent: JSON.stringify(entry.error, null, 2) }));
  }

  box.append(el("h3", { textContent: "完整紀錄 (JSON)" }), el("pre", { textContent: JSON.stringify(entry, null, 2) }));

  const copyBtn = el("button", { textContent: "複製這筆紀錄" });
  copyBtn.addEventListener("click", async (e) => {
    e.stopPropagation();
    await navigator.clipboard.writeText(JSON.stringify(forSharing(entry), null, 2));
    copyBtn.textContent = "已複製";
    setTimeout(() => (copyBtn.textContent = "複製這筆紀錄"), 1500);
  });
  box.append(el("div", { className: "actions" }, copyBtn));
  return box;
}

/** 新紀錄用 exchanges（可多段）；1.3.0 的舊紀錄是單一 request / response */
function getExchanges(entry) {
  if (entry.exchanges) return entry.exchanges;
  if (entry.request) return [{ part: "1/1", request: entry.request, response: entry.response }];
  return [];
}

function prettyJson(text) {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function formatTime(iso) {
  const d = new Date(iso);
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(
    d.getMinutes(),
  )}:${pad(d.getSeconds())}`;
}

function exportLogs() {
  const data = {
    exportedAt: new Date().toISOString(),
    version: chrome.runtime.getManifest().version,
    userAgent: navigator.userAgent,
    masked: $("maskToggle").checked,
    logs: filtered().map(forSharing),
  };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = el("a", {
    href: URL.createObjectURL(blob),
    download: `webhook-sender-logs-${formatTime(data.exportedAt).replace(/[-: ]/g, "")}.json`,
  });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
