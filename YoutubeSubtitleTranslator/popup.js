const defaults = { pauseOnTranslate: true, showLine: true };

chrome.storage.sync.get(defaults, (s) => {
  for (const key of Object.keys(defaults)) {
    const box = document.getElementById(key);
    box.checked = s[key];
    box.addEventListener("change", () => chrome.storage.sync.set({ [key]: box.checked }));
  }
});

chrome.commands.getAll((commands) => {
  const cmd = commands.find((c) => c.name === "translate-subtitles");
  document.getElementById("shortcut").textContent = cmd?.shortcut || "(no shortcut set)";
});

document.getElementById("shortcuts").addEventListener("click", () => {
  chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
});
