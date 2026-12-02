const $ = (id) => document.getElementById(id);
const DEFAULTS = { openaiKey: "", sheetUrl: "" };

function status(id, text, ok) {
  const s = $(id);
  s.textContent = text;
  s.className = "status " + (ok ? "ok" : "err");
}

// Secrets live in local storage (not synced to your Google account).
// Empty fields fall back to config.local.json (if present).
Promise.all([
  chrome.storage.local.get(DEFAULTS),
  fetch(chrome.runtime.getURL("config.local.json"))
    .then((r) => (r.ok ? r.json() : {}))
    .catch(() => ({})),
]).then(([s, file]) => {
  $("openaiKey").value = s.openaiKey || file.openaiKey || "";
  $("sheetUrl").value = s.sheetUrl || file.sheetUrl || "";
});

// Model dropdown
async function refreshModels(force) {
  const error = await fillModelSelect($("openaiModel"), force);
  if (error) status("gptStatus", `Showing default models: ${error}`, false);
  else if (force) status("gptStatus", "Model list updated.", true);
}
refreshModels(false);
watchModelSelect($("openaiModel"));
$("refreshModels").addEventListener("click", async () => {
  await saveGpt(); // a newly typed key is needed to load the list
  refreshModels(true);
});

function saveGpt() {
  return chrome.storage.local.set({
    openaiKey: $("openaiKey").value.trim(),
    openaiModel: $("openaiModel").value || "gpt-4o-mini",
  });
}

function saveSheet() {
  return chrome.storage.local.set({ sheetUrl: $("sheetUrl").value.trim() });
}

$("saveGpt").addEventListener("click", async () => {
  await saveGpt();
  status("gptStatus", "Saved.", true);
});

$("testGpt").addEventListener("click", async () => {
  await saveGpt();
  status("gptStatus", "Testing…", true);
  const resp = await chrome.runtime.sendMessage({ type: "gpt-translate", text: "I finally gave up, it was a piece of cake." });
  if (resp?.ok) {
    const ex = resp.result.expressions.map((e) => `${e.en} - ${e.ru}`).join("; ");
    status("gptStatus", `Works: «${resp.result.translation}»${ex ? " | " + ex : ""}`, true);
  } else status("gptStatus", resp?.error || "No response", false);
});

$("saveSheet").addEventListener("click", async () => {
  await saveSheet();
  status("sheetStatus", "Saved.", true);
});

$("testSheet").addEventListener("click", async () => {
  await saveSheet();
  status("sheetStatus", "Sending…", true);
  const resp = await chrome.runtime.sendMessage({
    type: "save-word",
    entry: { en: "test", ru: "тест", type: "test", example: "a test row from the settings" },
  });
  if (resp?.ok) status("sheetStatus", "Test row added — check your sheet.", true);
  else status("sheetStatus", resp?.error || "No response", false);
});

fetch(chrome.runtime.getURL("apps-script.gs"))
  .then((r) => r.text())
  .then((code) => ($("script").textContent = code));

$("copyScript").addEventListener("click", async () => {
  await navigator.clipboard.writeText($("script").textContent);
  $("copyScript").textContent = "Copied!";
  setTimeout(() => ($("copyScript").textContent = "Copy code"), 1500);
});
