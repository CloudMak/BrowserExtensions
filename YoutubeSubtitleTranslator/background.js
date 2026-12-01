// Translation via the public Google Translate endpoint (no API key).
// Runs in the service worker so the content script is not blocked by CORS.
// Only called when the user asks for a translation.

const cache = new Map(); // "sl:tl:text" -> translation

async function translate(text, sl, tl) {
  const key = `${sl}:${tl}:${text}`;
  if (cache.has(key)) return cache.get(key);

  const url =
    "https://translate.googleapis.com/translate_a/single?client=gtx" +
    `&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;

  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const translation = (data?.[0] || []).map((s) => s?.[0] || "").join("").trim();
  if (translation) cache.set(key, translation);
  return translation;
}

// Limit parallel requests so long captions don't trigger rate limiting.
async function translateMany(words, sl, tl, concurrency = 6) {
  const out = {};
  let i = 0;
  async function worker() {
    while (i < words.length) {
      const w = words[i++];
      try {
        out[w] = await translate(w, sl, tl);
      } catch {
        out[w] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, words.length) }, worker));
  return out;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const sl = msg?.sl || "en";
  const tl = msg?.tl || "ru";
  if (msg?.type === "translate-words") {
    translateMany(msg.words || [], sl, tl).then((result) => sendResponse({ ok: true, result }));
    return true;
  }
  if (msg?.type === "translate-text") {
    translate(msg.text || "", sl, tl)
      .then((result) => sendResponse({ ok: true, result }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
});

// Keyboard shortcut (default Alt+T, configurable at chrome://extensions/shortcuts).
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== "translate-subtitles") return;
  const target = tab?.id ? tab : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (target?.id) chrome.tabs.sendMessage(target.id, { type: "toggle-translation" }).catch(() => {});
});
