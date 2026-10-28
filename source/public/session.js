import { renderMarkdown } from './markdown.js';
// No session text enters innerHTML, CSS, or executable JavaScript.
export function branchEntries(entries, leafId, all = false) {
  if (all) return entries;
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const result = [], seen = new Set();
  let id = leafId;
  while (id !== null) {
    const entry = byId.get(id);
    if (!entry || seen.has(id)) throw new Error("Invalid session branch");
    seen.add(id); result.push(entry); id = entry.parentId;
  }
  return result.reverse();
}
export function messageBlocks(message, thinking = false) {
  const content = typeof message.content === "string" ? [{ type: "text", text: message.content }] : message.content ?? [];
  return content.filter(block => block.type !== "thinking" || thinking);
}
const node = (tag, text, className = "") => {
  const result = document.createElement(tag);
  if (text !== undefined) result.textContent = text;
  result.className = className;
  return result;
};
function disclosure(title, text) {
  const details = node("details", undefined, "my-2");
  details.append(node("summary", title), node("pre", text, "session-text mt-2"));
  return details;
}
function renderEntry(entry, thinking) {
  const message = entry.type === "message" ? entry.message : null;
  const role = message?.role ?? entry.type;
  const card = node("article", undefined, `session-entry panel p-3 mb-3 ${role === "assistant" ? "assistant-message" : ""}`);
  card.id = `entry-${entry.id}`;
  card.dataset.entryId = entry.id;
  card.append(node("h2", `${role} · ${entry.timestamp}`, "h6"));
  if (!message) {
    // Preserve custom entries, compaction, labels, usage and future Pi entry types.
    // Context edits are annotations: never silently rewrite original raw history.
    card.append(disclosure(`${entry.type} · ${entry.id}`, JSON.stringify(entry, null, 2)));
    return card;
  }
  if (role === "system") {
    card.append(disclosure("Prompt sections and tool declarations", JSON.stringify(message, null, 2)));
    return card;
  }
  if (role === "assistant") {
    card.append(node("p", `${message.provider ?? "unknown"} / ${message.model ?? "unknown"} · ${message.stopReason ?? "unknown"}`, "small text-body-secondary"));
    if (message.responseModel) card.append(node("p", `Provider response model: ${message.responseModel}`, "small"));
    if (message.usage) card.append(disclosure("Pi-normalized usage (not independently verified billing)", JSON.stringify(message.usage, null, 2)));
    if (message.errorMessage) card.append(node("pre", message.errorMessage, "session-text text-warning"));
  }
  if (role === "toolResult") {
    card.append(node("p", `${message.toolName} · ${message.toolCallId} · ${message.isError ? "Error" : "Result"}`, message.isError ? "text-warning" : "small"));
  }
  for (const block of messageBlocks(message, thinking)) {
    if (block.type === "text") card.append(role === "toolResult" ? node("pre", block.text, "session-text") : renderMarkdown(block.text));
    else if (block.type === "thinking") card.append(disclosure("Thinking", block.thinking ?? "Redacted"));
    else if (block.type === "toolCall") card.append(disclosure(`Tool call: ${block.name} · ${block.id}`, JSON.stringify(block.arguments, null, 2)));
    else if (block.type === "image") {
      const image = node("details", undefined, "my-2");
      image.append(node("summary", `Image (${block.mimeType ?? "unknown"})`));
      if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(block.mimeType) && typeof block.data === "string" && /^[A-Za-z0-9+/=\r\n]+$/.test(block.data)) {
        const element = document.createElement("img");
        element.alt = "Session image"; element.className = "img-fluid"; element.loading = "lazy";
        element.src = `data:${block.mimeType};base64,${block.data}`;
        image.append(element);
      } else image.append(node("p", "Unsupported image content; see JSONL download."));
      card.append(image);
    } else card.append(disclosure(`Content: ${block.type ?? "unknown"}`, JSON.stringify(block, null, 2)));
  }
  if (Number.isFinite(message.durationMs)) card.append(node("p", `Tool duration: ${message.durationMs} ms`, "small text-body-secondary"));
  if (message.details !== undefined) card.append(disclosure("Tool details", JSON.stringify(message.details, null, 2)));
  return card;
}

async function start() {
  const match = /^\/sessions\/(run-[a-zA-Z0-9-]+)\/([a-zA-Z0-9-]+)$/.exec(location.pathname);
  if (!match) return;
  const api = `/api/v2/sessions/${match[1]}/${match[2]}`;
  const container = document.querySelector("#session-messages"), status = document.querySelector("#session-status"), error = document.querySelector("#session-error");
  const live = document.querySelector("#session-live"), all = document.querySelector("#session-all"), system = document.querySelector("#session-system"), thinking = document.querySelector("#session-thinking");
  const refreshButton = document.querySelector("#session-refresh"), htmlButton = document.querySelector("#session-html");
  const download = document.querySelector("#session-download");
  let entries = [], snapshot = null, busy = false, disposed = false, controller = null, focused = false;
  function render() {
    if (!snapshot) return;
    const opened = new Set([...container.querySelectorAll("details[open]")].map(item => `${item.closest("article").id}:${item.querySelector("summary").textContent}`));
    const atBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 80;
    const shown = branchEntries(entries, snapshot.publication.leafId, all.checked)
      .filter(entry => system.checked || entry.message?.role !== "system");
    container.replaceChildren(...shown.map(entry => renderEntry(entry, thinking.checked)));
    for (const item of container.querySelectorAll("details")) if (opened.has(`${item.closest("article").id}:${item.querySelector("summary").textContent}`)) item.open = true;
    const from = new URLSearchParams(location.search).get("from");
    if (!focused && from) {
      const selected = shown.find(entry => Date.parse(entry.timestamp) >= Date.parse(from));
      if (selected) { document.getElementById(`entry-${selected.id}`)?.scrollIntoView(); focused = true; }
    } else if (focused && atBottom && live.checked) window.scrollTo(0, document.documentElement.scrollHeight);
    focused = true;
  }
  async function refresh() {
    if (busy || disposed) return;
    busy = true; refreshButton.disabled = true;
    controller = new AbortController();
    try {
      // Append pages to a private buffer; publish only a consistent revision.
      const added = []; let offset = entries.length, revision = null, latest;
      do {
        const response = await fetch(`${api}?offset=${offset}&limit=100${revision ? `&revision=${revision}` : ""}`, { signal: controller.signal });
        if (response.status === 409) { status.textContent = "New saved progress arrived while loading; refreshing again shortly."; return; }
        if (!response.ok) throw new Error("Saved session unavailable or invalid. No older-file fallback was attempted.");
        latest = await response.json();
        if (!revision) revision = latest.publication.sha256;
        added.push(...latest.entries);
        offset = latest.nextOffset;
      } while (offset !== null);
      const changed = !snapshot || snapshot.publication.sha256 !== latest.publication.sha256 || snapshot.publication.leafId !== latest.publication.leafId;
      entries.push(...added); snapshot = latest;
      error.hidden = true;
      document.querySelector("#session-title").textContent = `Pi session · ${snapshot.header.id}`;
      status.textContent = `${snapshot.status} / ${snapshot.phase} · ${snapshot.publication.entries} saved entries · Workflow checkpoint ${snapshot.savedAt}${snapshot.journal.incomplete ? " · Pending/incomplete journal tail; recovery required if the writer has stopped" : ""}. Not a heartbeat.`;
      download.href = `${api}/download?revision=${snapshot.publication.sha256}`;
      htmlButton.disabled = false;
      if (changed) render();
    } catch (cause) {
      if (disposed) return;
      entries = []; snapshot = null; container.replaceChildren(); htmlButton.disabled = true; download.removeAttribute("href");
      error.textContent = cause.message; error.hidden = false; status.textContent = "Session unavailable";
    } finally { busy = false; refreshButton.disabled = false; }
  }
  for (const control of [all, system, thinking]) control.addEventListener("change", render);
  refreshButton.addEventListener("click", refresh);
  htmlButton.addEventListener("click", () => {
    if (!snapshot) return;
    const html = document.implementation.createHTMLDocument(`Pi session ${snapshot.header.id}`);
    const meta = html.createElement("meta"); meta.setAttribute("charset", "utf-8"); html.head.append(meta);
    const policy = html.createElement("meta"); policy.httpEquiv = "Content-Security-Policy";
    policy.content = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"; html.head.append(policy);
    const style = html.createElement("style"); style.textContent = "body{max-width:70rem;margin:2rem auto;padding:1rem;font-family:system-ui}pre{white-space:pre-wrap;overflow-wrap:anywhere}article{border-top:1px solid #888;padding:1rem}img{max-width:100%}"; html.head.append(style);
    html.body.append(node("h1", document.querySelector("#session-title").textContent), node("p", status.textContent), container.cloneNode(true));
    const url = URL.createObjectURL(new Blob(["<!doctype html>\n", html.documentElement.outerHTML], { type: "text/html" }));
    const link = document.createElement("a"); link.href = url; link.download = `${snapshot.header.id}.html`; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  });
  const timer = setInterval(() => { if (live.checked && !document.hidden) void refresh(); }, 2000);
  window.addEventListener("pagehide", () => { disposed = true; clearInterval(timer); controller?.abort(); }, { once: true });
  await refresh();
}
if (typeof document !== "undefined" && document.body.dataset.dashboard === "session") void start();
