// On request (Alt+T or the player button), takes the subtitles currently on
// screen and shows: the whole line translated, idioms / phrasal verbs /
// phrasal adjectives, and every word as "english - русский".
// Engine: Google Translate + built-in dictionary, or ChatGPT (settings).
// Click any row to save it to your Google Sheet.

(() => {
  const SOURCE_LANG = "en";
  const TARGET_LANG = "ru";
  const PANEL_ID = "yt-word-translator-panel";
  const BUTTON_CLASS = "ywt-button";

  let settings = { pauseOnTranslate: true, showLine: true, engine: "google" };
  chrome.storage.sync.get(settings, (s) => (settings = s));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    for (const k in changes) settings[k] = changes[k].newValue;
  });

  const lookupCache = new Map(); // Google: word -> {lemma, ru, pos}
  const infCache = new Map(); // Google: "to verb" -> translation
  // Forms of be/have/do shown as their dictionary form.
  const AUX_LEMMA = {
    am: "be", is: "be", are: "be", was: "be", were: "be", been: "be", being: "be",
    has: "have", had: "have", does: "do", did: "do", done: "do",
  };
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

  // Short usage example from the subtitle: the target word/phrase with up to
  // 3 neighbouring words on each side, without crossing punctuation.
  // "guy who managed at some point to grab fate by the tail" + "fate"
  //   -> "some point to grab fate by the tail"
  function exampleFor(text, phrase) {
    if (!phrase) return "";
    const clauses = text.replace(/[’‘`]/g, "'").split(/[.,!?;:…"«»()]+|\s[-–—]\s/);
    const escaped = phrase
      .toLowerCase()
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\s+/g, "\\s+");
    const re = new RegExp(`(^|[^A-Za-z'])(${escaped})(?![A-Za-z'])`, "i");
    for (const clause of clauses) {
      const m = clause.match(re);
      if (!m) continue;
      const start = m.index + m[1].length;
      const end = start + m[2].length;
      const before = clause.slice(0, start).trim().split(/\s+/).filter(Boolean).slice(-3);
      const after = clause.slice(end).trim().split(/\s+/).filter(Boolean).slice(0, 3);
      return [...before, clause.slice(start, end), ...after].join(" ");
    }
    return "";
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

    const ctx = { text };
    const status = el(
      "div",
      "ywt-empty",
      settings.engine === "chatgpt" ? "Asking ChatGPT…" : "Translating…"
    );
    panel.append(status);

    getTranslation(text).then((result) => {
      if (id !== seq) return;
      status.remove();
      render(panel, result, ctx);
    });
  }

  // ---------- Getting translations ----------

  async function getTranslation(text) {
    if (settings.engine === "chatgpt") {
      const resp = await send({ type: "gpt-translate", text });
      if (resp?.ok) {
        // Safety net: add idioms / phrasal verbs from the built-in dictionary
        // that ChatGPT missed.
        const have = resp.result.expressions.map((e) => e.en.toLowerCase());
        const covered = (en) => have.some((h) => h.includes(en) || en.includes(h)); // "the smoking gun" ~ "smoking gun"
        const extra = self
          .YWT_findPhrases(self.YWT_tokenize(text))
          .filter((p) => !covered(p.en.toLowerCase()))
          .map((p) => ({ en: p.en, surface: p.surface, ru: p.ru, type: p.type || "", example: "" }));
        return { ...resp.result, expressions: [...resp.result.expressions, ...extra], engine: "ChatGPT" };
      }
      const fallback = await googleTranslation(text);
      fallback.error = `ChatGPT failed: ${resp?.error || "no response"}. Showing Google Translate instead.`;
      return fallback;
    }
    return googleTranslation(text);
  }

  async function googleTranslation(text) {
    const tokens = self.YWT_tokenize(text);
    const expressions = self
      .YWT_findPhrases(tokens)
      .map((p) => ({ en: p.en, surface: p.surface, ru: p.ru, type: "" }));
    const [lineResp, words] = await Promise.all([
      // Always translated: it is saved to the sheet as the context translation,
      // even when "translate the whole line" display is off.
      send({ type: "translate-text", text, sl: SOURCE_LANG, tl: TARGET_LANG }),
      buildWordEntries(tokens),
    ]);
    return {
      engine: "Google",
      translation: lineResp?.ok ? lineResp.result : "",
      expressions,
      words,
    };
  }

  // Word list in caption order, in dictionary form: verbs -> base form,
  // nouns -> singular (managed -> manage, cats -> cat, was -> be).
  // Articles skipped, "to + verb" kept together, grammar words from function-words.js.
  async function buildWordEntries(tokens) {
    const FUNCTION_WORDS = self.YWT_FUNCTION_WORDS;
    const ARTICLES = self.YWT_ARTICLES;
    const lower = tokens.map((t) => t.toLowerCase());
    const candidates = self.YWT_findInfinitiveCandidates(tokens);
    const isFunction = (w) => !!FUNCTION_WORDS[AUX_LEMMA[w] || w];

    const needInf = [...new Set(candidates.values())].filter((k) => !infCache.has(k));
    const needLookup = [...new Set(lower)].filter((w) => !ARTICLES.has(w) && !isFunction(w) && !lookupCache.has(w));
    const [infResp, lookResp] = await Promise.all([
      needInf.length ? send({ type: "translate-words", words: needInf, sl: SOURCE_LANG, tl: TARGET_LANG }) : null,
      needLookup.length ? send({ type: "lookup-words", words: needLookup }) : null,
    ]);
    for (const k of needInf) if (infResp?.ok && infResp.result[k]) infCache.set(k, infResp.result[k]);
    for (const w of needLookup) if (lookResp?.ok && lookResp.result[w]) lookupCache.set(w, lookResp.result[w]);

    const entries = [];
    const seen = new Set();
    const push = (en, surface, ru) => {
      if (seen.has(en)) return;
      seen.add(en);
      entries.push({ en, surface: surface !== en ? surface : "", ru });
    };
    for (let i = 0; i < lower.length; i++) {
      const w = lower[i];
      if (ARTICLES.has(w)) continue;
      const inf = candidates.get(i);
      if (inf && self.YWT_isInfinitive(infCache.get(inf))) {
        push(inf, inf, infCache.get(inf));
        i++; // the verb is already covered
        continue;
      }
      const base = AUX_LEMMA[w] || w;
      if (FUNCTION_WORDS[base]) {
        push(base, w, FUNCTION_WORDS[base]);
      } else {
        const r = lookupCache.get(w);
        push(r?.lemma || w, w, r?.ru || "?");
      }
    }
    return entries;
  }

  // ---------- Rendering ----------

  function render(panel, r, ctx) {
    ctx.translation = r.translation || ""; // saved with every word as the context translation
    if (r.error) panel.append(el("div", "ywt-error", r.error));

    if (settings.showLine && r.translation) {
      const section = el("div", "ywt-line");
      section.append(el("div", "ywt-line-en", ctx.text), el("div", "ywt-line-ru", r.translation));
      panel.append(section);
    }

    if (r.expressions.length) {
      panel.append(
        el("div", "ywt-heading", r.engine === "ChatGPT" ? "Phrasal verbs, idioms & phrasal adjectives" : "Idioms & phrasal verbs")
      );
      const list = el("div", "ywt-phrases");
      for (const e of r.expressions) list.append(makeRow(e, ctx, e.type || "expression"));
      panel.append(list);
    }

    panel.append(el("div", "ywt-heading", "Words"));
    const grid = el("div", "ywt-words");
    for (const w of r.words) grid.append(makeRow(w, ctx, w.en.startsWith("to ") ? "infinitive" : "word"));
    panel.append(grid);

    panel.append(el("div", "ywt-footer", `${r.engine} · click a row to save it to Google Sheet`));
  }

  function makeRow(item, ctx, type) {
    const row = el("div", "ywt-row ywt-clickable");
    row.title = "Click to save to Google Sheet";
    const en = item.pattern || item.en; // verbs: "strike (smth) with (smth)"
    row.append(el("span", "ywt-en", en));
    if (item.surface && item.surface.toLowerCase() !== item.en.toLowerCase()) {
      row.append(el("span", "ywt-surface", ` (${item.surface})`));
    }
    row.append(document.createTextNode(" - "), el("span", "ywt-ru", item.ru || "?"));
    if (item.type) row.append(el("span", "ywt-type", item.type));
    const example = item.example || exampleFor(ctx.text, item.surface || item.en);
    row.title = example ? `Click to save to Google Sheet\nExample: ${example}` : "Click to save to Google Sheet";
    row.addEventListener("click", () =>
      saveRow(row, { en, ru: item.ru, type, example, context: ctx.text, contextRu: ctx.translation })
    );
    return row;
  }

  function saveRow(row, entry) {
    if (row.classList.contains("ywt-saved") || row.classList.contains("ywt-saving")) return;
    row.classList.add("ywt-saving");
    send({ type: "save-word", entry }).then((resp) => {
      row.classList.remove("ywt-saving");
      if (resp?.ok) {
        row.classList.add("ywt-saved");
        toast(`Saved: ${entry.en} - ${entry.ru}`);
      } else {
        toast(resp?.error || "Could not save (extension not responding).", true);
      }
    });
  }

  function toast(message, isError) {
    const panel = state?.panel;
    if (!panel) return;
    panel.querySelector(".ywt-toast")?.remove();
    const t = el("div", "ywt-toast" + (isError ? " ywt-toast-error" : ""), message);
    panel.append(t);
    setTimeout(() => t.remove(), isError ? 6000 : 2000);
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

  // ---------- Translate button in the player's control bar ----------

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
