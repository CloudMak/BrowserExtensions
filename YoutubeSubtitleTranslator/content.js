// On request (Alt+T or the player button), takes the subtitles currently on
// screen and shows: the full line translated, idioms / phrasal verbs from the
// built-in dictionary, and every word as "english - русский".
// Nothing is translated until you ask.

(() => {
  const SOURCE_LANG = "en";
  const TARGET_LANG = "ru";
  const PANEL_ID = "yt-word-translator-panel";
  const BUTTON_CLASS = "ywt-button";

  let settings = { pauseOnTranslate: true, showLine: true };
  chrome.storage.sync.get(settings, (s) => (settings = s));
  chrome.storage.onChanged.addListener((changes) => {
    for (const k in changes) settings[k] = changes[k].newValue;
  });

  const wordCache = new Map(); // word -> translation
  let state = null; // open panel state
  let seq = 0; // invalidates late responses after the panel closes

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "toggle-translation") toggle();
  });

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && state) {
        e.stopPropagation();
        close(true);
      }
    },
    true
  );

  document.addEventListener("yt-navigate-start", () => close(false));

  function send(msg) {
    try {
      return chrome.runtime.sendMessage(msg).catch(() => null);
    } catch {
      return Promise.resolve(null); // extension was reloaded; page needs refresh
    }
  }

  function getPlayer() {
    const players = document.querySelectorAll("#movie_player, .html5-video-player");
    for (const p of players) if (p.offsetParent !== null) return p;
    return players[0] || null;
  }

  function getCaptionText(player) {
    return Array.from(player.querySelectorAll(".ytp-caption-segment"))
      .filter((el) => el.offsetParent !== null)
      .map((el) => el.textContent.trim())
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  function getPanel(player) {
    let panel = document.getElementById(PANEL_ID);
    if (!panel || panel.parentElement !== player) {
      panel?.remove();
      panel = el("div");
      panel.id = PANEL_ID;
      // Keep clicks/scrolls inside the panel from pausing/seeking the video.
      for (const ev of ["click", "dblclick", "mousedown", "mouseup", "wheel"]) {
        panel.addEventListener(ev, (e) => e.stopPropagation());
      }
      player.appendChild(panel);
    }
    return panel;
  }

  function toggle() {
    if (state) close(true);
    else open();
  }

  function close(resume) {
    if (!state) return;
    const s = state;
    state = null;
    seq++;
    clearTimeout(s.timer);
    if (s.video && s.onPlay) s.video.removeEventListener("play", s.onPlay);
    s.panel.style.display = "none";
    s.panel.replaceChildren();
    if (resume && s.pausedByUs && s.video?.paused) s.video.play().catch(() => {});
  }

  function open() {
    const player = getPlayer();
    if (!player) return;
    const video = player.querySelector("video");
    const panel = getPanel(player);
    const text = getCaptionText(player);
    const id = ++seq;
    state = { panel, video, pausedByUs: false, onPlay: null, timer: null };

    panel.replaceChildren(header());
    panel.style.display = "block";

    if (!text) {
      panel.append(el("div", "ywt-empty", "No subtitles on screen. Turn on subtitles (CC) first."));
      state.timer = setTimeout(() => close(false), 2500);
      return;
    }

    if (settings.pauseOnTranslate && video && !video.paused) {
      video.pause();
      state.pausedByUs = true;
    }
    if (video) {
      // Resuming playback hides the panel.
      state.onPlay = () => close(false);
      video.addEventListener("play", state.onPlay);
    }

    const tokens = self.YWT_tokenize(text);
    const phrases = self.YWT_findPhrases(tokens);

    // Full line
    if (settings.showLine) {
      const section = el("div", "ywt-line");
      section.append(el("div", "ywt-line-en", text));
      const ru = el("div", "ywt-line-ru", "…");
      section.append(ru);
      panel.append(section);
      send({ type: "translate-text", text, sl: SOURCE_LANG, tl: TARGET_LANG }).then((resp) => {
        if (id !== seq) return;
        ru.textContent = resp?.ok && resp.result ? resp.result : "?";
      });
    }

    // Idioms & phrasal verbs
    if (phrases.length) {
      panel.append(el("div", "ywt-heading", "Idioms & phrasal verbs"));
      const list = el("div", "ywt-phrases");
      for (const p of phrases) {
        const row = el("div", "ywt-row");
        row.append(el("span", "ywt-en", p.en));
        if (p.surface.toLowerCase() !== p.en) row.append(el("span", "ywt-surface", ` (${p.surface})`));
        row.append(document.createTextNode(" - "), el("span", "ywt-ru", p.ru));
        list.append(row);
      }
      panel.append(list);
    }

    // Words
    panel.append(el("div", "ywt-heading", "Words"));
    const grid = el("div", "ywt-words");
    grid.append(el("div", "ywt-empty", "Translating…"));
    panel.append(grid);

    buildWordEntries(tokens).then((entries) => {
      if (id !== seq) return;
      grid.replaceChildren();
      for (const { en, ru } of entries) {
        const row = el("div", "ywt-row");
        row.append(el("span", "ywt-en", en), document.createTextNode(" - "), el("span", "ywt-ru", ru));
        grid.append(row);
      }
    });
  }

  // Word list in caption order: articles skipped, "to + verb" kept together
  // as one infinitive, grammar words taken from function-words.js.
  async function buildWordEntries(tokens) {
    const FUNCTION_WORDS = self.YWT_FUNCTION_WORDS;
    const ARTICLES = self.YWT_ARTICLES;
    const lower = tokens.map((t) => t.toLowerCase());
    const candidates = self.YWT_findInfinitiveCandidates(tokens);

    const needed = new Set();
    for (const key of candidates.values()) if (!wordCache.has(key)) needed.add(key);
    for (const w of lower) {
      if (!ARTICLES.has(w) && !FUNCTION_WORDS[w] && !wordCache.has(w)) needed.add(w);
    }
    if (needed.size) {
      const resp = await send({ type: "translate-words", words: [...needed], sl: SOURCE_LANG, tl: TARGET_LANG });
      const result = resp?.ok ? resp.result : {};
      for (const k of needed) if (result[k]) wordCache.set(k, result[k]);
    }

    const entries = [];
    const seen = new Set();
    const push = (en, ru) => {
      if (seen.has(en)) return;
      seen.add(en);
      entries.push({ en, ru });
    };
    for (let i = 0; i < lower.length; i++) {
      const w = lower[i];
      if (ARTICLES.has(w)) continue;
      const inf = candidates.get(i);
      if (inf && self.YWT_isInfinitive(wordCache.get(inf))) {
        push(inf, wordCache.get(inf));
        i++; // the verb is already covered
        continue;
      }
      push(w, FUNCTION_WORDS[w] || wordCache.get(w) || "?");
    }
    return entries;
  }

  function header() {
    const h = el("div", "ywt-header");
    h.append(el("span", "ywt-title", "Translation"));
    const x = el("button", "ywt-close", "✕");
    x.title = "Close (Esc)";
    x.addEventListener("click", () => close(true));
    h.append(el("span", "ywt-hint", "Alt+T / Esc to close"), x);
    return h;
  }

  // Translate button in the player's control bar.
  function ensureButton() {
    const controls = getPlayer()?.querySelector(".ytp-right-controls");
    if (!controls || controls.querySelector("." + BUTTON_CLASS)) return;
    const btn = el("button", "ytp-button " + BUTTON_CLASS);
    btn.title = "Translate subtitles (Alt+T)";
    btn.setAttribute("aria-label", "Translate subtitles");
    const NS = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(NS, "svg");
    svg.setAttribute("viewBox", "-6 -6 36 36");
    svg.setAttribute("width", "100%");
    svg.setAttribute("height", "100%");
    const path = document.createElementNS(NS, "path");
    path.setAttribute("fill", "#fff");
    path.setAttribute(
      "d",
      "M12.87 15.07l-2.54-2.51.03-.03A17.52 17.52 0 0 0 14.07 6H17V4h-7V2H8v2H1v1.99h11.17C11.5 7.92 10.44 9.75 9 11.35 8.07 10.32 7.3 9.19 6.69 8h-2c.73 1.63 1.73 3.17 2.98 4.56l-5.09 5.02L4 19l5-5 3.11 3.11.76-2.04zM18.5 10h-2L12 22h2l1.12-3h4.75L21 22h2l-4.5-12zm-2.62 7l1.62-4.33L19.12 17h-3.24z"
    );
    svg.append(path);
    btn.append(svg);
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      toggle();
    });
    controls.prepend(btn);
  }

  ensureButton();
  setInterval(ensureButton, 1500);
})();
