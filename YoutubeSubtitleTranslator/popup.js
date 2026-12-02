const defaults = { pauseOnTranslate: true, showLine: true, engine: "google" };

async function updateWarning(engine) {
  const { openaiKey } = await chrome.storage.local.get({ openaiKey: "" });
  const file = await fetch(chrome.runtime.getURL("config.local.json"))
    .then((r) => (r.ok ? r.json() : {}))
    .catch(() => ({}));
  document.getElementById("warn").textContent =
    engine === "chatgpt" && !openaiKey && !file.openaiKey ? "Add your OpenAI API key in Settings." : "";
}

chrome.storage.sync.get(defaults, (s) => {
  for (const key of ["pauseOnTranslate", "showLine"]) {
    const box = document.getElementById(key);
    box.checked = s[key];
    box.addEventListener("change", () => chrome.storage.sync.set({ [key]: box.checked }));
  }
  for (const radio of document.querySelectorAll('input[name="engine"]')) {
    radio.checked = radio.value === s.engine;
    radio.addEventListener("change", () => {
      chrome.storage.sync.set({ engine: radio.value });
      updateWarning(radio.value);
    });
  }
  updateWarning(s.engine);
});

chrome.commands.getAll((commands) => {
  const cmd = commands.find((c) => c.name === "translate-subtitles");
  document.getElementById("shortcut").textContent = cmd?.shortcut || "(no shortcut set)";
});

// Model dropdown (list cached by the background; refresh it on the Settings page).
const modelSelect = document.getElementById("openaiModel");
fillModelSelect(modelSelect, false);
watchModelSelect(modelSelect);

document.getElementById("settings").addEventListener("click", () => chrome.runtime.openOptionsPage());
document.getElementById("shortcuts").addEventListener("click", () => {
  chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
});
