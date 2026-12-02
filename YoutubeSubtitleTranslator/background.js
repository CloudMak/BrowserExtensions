// Service worker: does all network calls (no CORS limits here).
//  - Google Translate (public endpoint, no key)
//  - ChatGPT (OpenAI API, user's own key)
//  - Saving words to a Google Sheet (user's Apps Script web app)
// Nothing runs until the user asks for a translation or clicks a word.

importScripts("phrases.js", "phrase-matcher.js"); // lemma rules + irregular verbs

const DEFAULT_MODEL = "gpt-4o-mini";
const googleCache = new Map(); // "sl:tl:text" -> translation
const gptCache = new Map(); // "model:text" -> result

// ---------- Settings ----------
// Values saved on the Settings page win; otherwise optional config.local.json
// (not committed to git) next to manifest.json supplies them.

async function getConfig() {
  const stored = await chrome.storage.local.get({ openaiKey: "", openaiModel: "", sheetUrl: "" });
  let file = {};
  try {
    const res = await fetch(chrome.runtime.getURL("config.local.json"));
    if (res.ok) file = await res.json();
  } catch {}
  return {
    openaiKey: stored.openaiKey || file.openaiKey || "",
    openaiModel: stored.openaiModel || file.openaiModel || DEFAULT_MODEL,
    sheetUrl: stored.sheetUrl || file.sheetUrl || "",
  };
}

// ---------- Google Translate ----------

async function googleTranslate(text, sl, tl) {
  const key = `${sl}:${tl}:${text}`;
  if (googleCache.has(key)) return googleCache.get(key);

  const url =
    "https://translate.googleapis.com/translate_a/single?client=gtx" +
    `&sl=${encodeURIComponent(sl)}&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(text)}`;

  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = await res.json();
  const translation = (data?.[0] || []).map((s) => s?.[0] || "").join("").trim();
  if (translation) googleCache.set(key, translation);
  return translation;
}

// Limit parallel requests so long captions don't trigger rate limiting.
async function googleTranslateMany(words, sl, tl, concurrency = 6) {
  const out = {};
  let i = 0;
  async function worker() {
    while (i < words.length) {
      const w = words[i++];
      try {
        out[w] = await googleTranslate(w, sl, tl);
      } catch {
        out[w] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, words.length) }, worker));
  return out;
}

// ---------- Dictionary forms (Google engine) ----------
// Turns each word into its dictionary form (verbs -> base form, nouns ->
// singular) and translates that form (Russian infinitive / nominative).

const infoCache = new Map(); // word -> Promise<{t, entries:[{pos, base, ru}]}>

function wordInfo(word) {
  if (infoCache.has(word)) return infoCache.get(word);
  const p = (async () => {
    const url =
      "https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=ru&dt=t&dt=bd&q=" +
      encodeURIComponent(word);
    const res = await fetch(url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const d = await res.json();
    return {
      t: (d?.[0] || []).map((s) => s?.[0] || "").join("").trim(),
      entries: (d?.[1] || []).map((e) => ({
        pos: e?.[0] || "",
        ru: e?.[1]?.[0] || "",
        base: String(e?.[3] || "").toLowerCase(),
      })),
    };
  })();
  infoCache.set(word, p);
  p.catch(() => infoCache.delete(word));
  return p;
}

const IRREGULAR_NOUNS = {
  children: "child", men: "man", women: "woman", feet: "foot", teeth: "tooth", mice: "mouse",
  geese: "goose", lives: "life", knives: "knife", wives: "wife", wolves: "wolf", halves: "half",
  shelves: "shelf", thieves: "thief",
};

async function findLemma(w) {
  if (IRREGULAR_NOUNS[w]) return { lemma: IRREGULAR_NOUNS[w], pos: "noun" };
  if (self.YWT_IRREGULAR[w]) return { lemma: self.YWT_IRREGULAR[w], pos: "verb" };

  const info = await wordInfo(w);
  // Google knows the base form for many words (grabbed -> grab, cats -> cat).
  const knownAll = info.entries.filter((e) => (e.pos === "verb" || e.pos === "noun") && e.base && e.base !== w);
  if (knownAll.length) {
    // "makes": noun "make" or verb "make"? The plain translation of the word
    // decides: "делает" looks like a verb, "кошки" like a noun.
    const lastWord = info.t.toLowerCase().split(/\s+/).pop() || "";
    const looksVerb = /(ет|ит|ут|ют|ат|ят|ется|ится|ются|ятся|л|ла|ли)$/.test(lastWord);
    const known = knownAll.find((e) => e.pos === (looksVerb ? "verb" : "noun")) || knownAll[0];
    return { lemma: known.base, pos: known.pos };
  }

  if (w.length > 3 && /(ed|ing|s)$/.test(w)) {
    const isVerbForm = /(ed|ing)$/.test(w);
    // "building", "evening", "meeting": a noun in its own right — keep it.
    if (w.endsWith("ing") && info.entries[0]?.pos === "noun" && info.entries[0].base === w) {
      return { lemma: w, pos: "noun" };
    }
    // Otherwise try rule-based candidates (managed -> manag, manage) and keep
    // the first one Google's dictionary knows as a verb (or noun for -s).
    for (const c of self.YWT_lemmas(w).slice(1)) {
      if (c.length < 2) continue;
      let ci;
      try {
        ci = await wordInfo(c);
      } catch {
        continue;
      }
      const hit = ci.entries.find((e) => e.base === c && (e.pos === "verb" || (!isVerbForm && e.pos === "noun")));
      if (hit) return { lemma: c, pos: hit.pos };
    }
  }
  return { lemma: w, pos: "" };
}

async function lookupWord(w) {
  // Possessives (John's, mother's): keep as is, plain translation.
  if (w.endsWith("'s") && w.length > 2) return { lemma: w, pos: "", ru: (await wordInfo(w)).t };

  const { lemma, pos } = await findLemma(w);
  if (pos === "verb") {
    // "to want" gives the most common infinitive (хотеть), better than the
    // first dictionary entry (нуждаться).
    try {
      const inf = await googleTranslate("to " + lemma, "en", "ru");
      if (self.YWT_isInfinitive(inf)) return { lemma, pos, ru: inf };
    } catch {}
  }
  const li = await wordInfo(lemma);
  const entry = (pos && li.entries.find((e) => e.pos === pos)) || li.entries[0];
  return { lemma, pos: pos || entry?.pos || "", ru: entry?.ru || li.t || "" };
}

async function lookupMany(words, concurrency = 4) {
  const out = {};
  let i = 0;
  async function worker() {
    while (i < words.length) {
      const w = words[i++];
      try {
        out[w] = await lookupWord(w);
      } catch {
        out[w] = null;
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, words.length) }, worker));
  return out;
}

// ---------- ChatGPT ----------

const GPT_PROMPT = `You help a Russian speaker learn English from YouTube subtitles.
You get a fragment of English subtitles (it may start or end mid-sentence).
Return ONLY a JSON object of this shape:

{
  "translation": "natural Russian translation of the whole fragment",
  "expressions": [
    { "en": "dictionary form", "surface": "exactly as in the text", "type": "phrasal verb | idiom | phrasal adjective | collocation", "ru": "Russian meaning in THIS context", "example": "usage example" }
  ],
  "words": [
    { "en": "dictionary form", "pattern": "verb usage pattern, or empty string", "surface": "form in the text, or empty string", "ru": "Russian translation in THIS context", "example": "usage example" }
  ]
}

Rules for "example" (both lists):
- Copy from the fragment the shortest piece that shows how the item is used: the item itself plus only the words
  grammatically related to it (its subject or object, preposition, modifier, the verb it belongs to), 2-6 words.
  Examples: "fate" -> "grab fate by the tail"; "manage to do smth" -> "managed to grab";
  "strike smth with smth" -> "strike a lump of it with another stone"; "point" -> "at some point".
- Do not include unrelated neighbouring words. Keep the original wording and word forms.

Rules for "expressions":
- Include EVERY phrasal verb (give up, turn the offer down -> "turn down"), idiom (grab fate by the tail, a piece of cake),
  and phrasal adjective: adjective + preposition (afraid of, good at, fed up with, interested in) and compound
  adjectives (well-known, worn-out, long-term). Add strong fixed collocations only if their meaning is not obvious.
- Before answering, check EVERY group of 2-5 neighbouring words (noun phrases too, not only verbs): if its meaning is
  not simply the sum of its words, it is an idiom and MUST be listed. Idioms are often short noun phrases:
  smoking gun (неопровержимая улика), red herring, ballpark figure, rule of thumb, tip of the iceberg, game changer,
  wake-up call, comfort zone, low-hanging fruit, double-edged sword, dark horse, grey area.
- Missing an idiom is the worst mistake; when unsure whether a phrase is figurative here, include it.
- Words inside an idiom are still listed in "words", but translated in the idiom's sense where it makes sense
  (smoking gun: "smoking" -> "дымящийся (в идиоме smoking gun)").
- "en" is the dictionary form: base verb, "one's"/"someone" for variable parts (make up one's mind).
- "ru" is the meaning used here, not a literal word-by-word translation.

Rules for "words":
- Every word of the fragment in order of appearance, lowercase.
- "en" is the DICTIONARY FORM: verbs -> base form (managed -> manage, was -> be, has -> have);
  nouns -> singular (cats -> cat, children -> child); other words as they are.
  Put the original form in "surface" when it differs, otherwise "".
- "pattern" — REQUIRED FOR EVERY VERB (including modal and auxiliary verbs), "" for all other words.
  It is the English usage pattern of the verb exactly as it is used in this fragment: base form + its objects and
  complements written as placeholders in parentheses, keeping the real prepositions:
    (smb) a person, (smth) a thing, (smwr) a place / direction, (do smth) an infinitive, (doing smth) a gerund,
    (that ...) a clause, (adj) an adjective complement.
  Examples:
    "can strike a lump of it with another stone" -> strike: "strike (smth) with (smth)", can: "can (do smth)"
    "managed at some point to grab fate"         -> manage: "manage to (do smth)", grab: "grab (smth)"
    "she told him the truth"                     -> "tell (smb) (smth)"
    "he stopped smoking"                         -> "stop (doing smth)"
    "they moved to Berlin"                       -> "move to (smwr)"
    "it got cold"                                -> "get (adj)"
    "it hardens almost instantly"                -> "harden" (no object: just the base form)
    "this glass is also the smoking gun"         -> "be (smth)";  "it is cold" -> "be (adj)"
- "ru": for verbs the SAME PATTERN in Russian with a Russian INFINITIVE and case placeholders
  (кого-л., что-л., чем-л., кому-л., куда-л., сделать что-л.): "strike (smth) with (smth)" -> "ударить что-л. чем-л.",
  "manage to (do smth)" -> "суметь сделать что-л.", "tell (smb) (smth)" -> "сказать кому-л. что-л.";
  nouns in nominative singular; always the meaning used in this context.
- No duplicates by dictionary form. Skip the articles a, an, the.
- An infinitive marker "to" belongs to the verb pattern ("manage to (do smth)"); do not list that "to" separately.
  The infinitive verb itself is listed with its own pattern ("grab (smth) by (smth)").
- Translate each word as it is used in this context, briefly (1-3 Russian words). For grammar words give the
  function ("by" in passive -> "кем (в пассиве)").
- Keep contractions as one word (don't, it's).`;

const strField = { type: "string" };
const GPT_SCHEMA = {
  name: "subtitle_translation",
  strict: true,
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["translation", "expressions", "words"],
    properties: {
      translation: strField,
      expressions: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["en", "surface", "type", "ru", "example"],
          properties: { en: strField, surface: strField, type: strField, ru: strField, example: strField },
        },
      },
      words: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["en", "pattern", "surface", "ru", "example"],
          properties: { en: strField, pattern: strField, surface: strField, ru: strField, example: strField },
        },
      },
    },
  },
};

async function gptTranslate(text) {
  const { openaiKey, openaiModel: model } = await getConfig();
  if (!openaiKey) throw new Error("No OpenAI API key. Add it in the extension settings.");
  const cacheKey = `${model}:${text}`;
  if (gptCache.has(cacheKey)) return gptCache.get(cacheKey);

  const call = (response_format) =>
    fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${openaiKey}` },
      body: JSON.stringify({
        model,
        response_format,
        messages: [
          { role: "system", content: GPT_PROMPT },
          { role: "user", content: text },
        ],
      }),
    });
  const errorOf = async (res) => {
    try {
      return (await res.json())?.error?.message || `HTTP ${res.status}`;
    } catch {
      return `HTTP ${res.status}`;
    }
  };

  // Strict schema forces every field (incl. "pattern") to be present.
  let res = await call({ type: "json_schema", json_schema: GPT_SCHEMA });
  if (!res.ok) {
    const message = await errorOf(res);
    // Older models without structured outputs: fall back to plain JSON mode.
    if (res.status !== 400 || !/response_format|json_schema|schema/i.test(message)) throw new Error(`OpenAI: ${message}`);
    res = await call({ type: "json_object" });
    if (!res.ok) throw new Error(`OpenAI: ${await errorOf(res)}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content || "{}";
  const parsed = JSON.parse(content);
  const str = (v) => (typeof v === "string" ? v.trim() : "");
  const result = {
    translation: str(parsed.translation),
    expressions: (Array.isArray(parsed.expressions) ? parsed.expressions : [])
      .map((e) => ({ en: str(e?.en), surface: str(e?.surface), type: str(e?.type), ru: str(e?.ru), example: str(e?.example) }))
      .filter((e) => e.en && e.ru),
    words: (Array.isArray(parsed.words) ? parsed.words : [])
      .map((w) => ({
        en: str(w?.en).toLowerCase(),
        pattern: str(w?.pattern),
        surface: str(w?.surface).toLowerCase(),
        ru: str(w?.ru),
        example: str(w?.example),
      }))
      .filter((w) => w.en && !["a", "an", "the"].includes(w.en))
      .filter((w, i, all) => all.findIndex((x) => (x.pattern || x.en) === (w.pattern || w.en)) === i),
  };
  gptCache.set(cacheKey, result);
  return result;
}

// Chat models available to the user's key (for the model dropdown).
// Cached for a day; "force" refreshes.
async function listModels(force) {
  const cached = await chrome.storage.local.get({ modelList: [], modelListAt: 0 });
  if (!force && cached.modelList.length && Date.now() - cached.modelListAt < 24 * 3600 * 1000) return cached.modelList;

  const { openaiKey } = await getConfig();
  if (!openaiKey) throw new Error("No OpenAI API key.");
  const res = await fetch("https://api.openai.com/v1/models", { headers: { Authorization: `Bearer ${openaiKey}` } });
  if (!res.ok) throw new Error(`OpenAI: HTTP ${res.status}`);
  const ids = ((await res.json())?.data || []).map((m) => m.id);
  const models = ids
    .filter((id) => /^(gpt-|chatgpt-|o\d)/.test(id))
    // Not chat-completion text models, or dated snapshots of ones already listed.
    .filter((id) => !/(audio|realtime|tts|transcribe|image|search|embedding|instruct|codex|moderation|computer-use)/.test(id))
    .filter((id) => !/-\d{4}-\d{2}-\d{2}$/.test(id))
    .sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
  await chrome.storage.local.set({ modelList: models, modelListAt: Date.now() });
  return models;
}

// ---------- Google Sheet ----------

async function saveToSheet(entry) {
  const { sheetUrl } = await getConfig();
  if (!sheetUrl) throw new Error("Google Sheet is not set up. Open the extension settings.");
  const res = await fetch(sheetUrl, {
    method: "POST",
    // text/plain keeps Apps Script happy (no preflight); body is JSON.
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({
      en: entry.en,
      ru: entry.ru,
      type: entry.type,
      example: entry.example,
      context: entry.context,
      contextRu: entry.contextRu,
    }),
  });
  if (!res.ok) throw new Error(`Google Sheet: HTTP ${res.status}`);
  const body = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(body);
  } catch {}
  if (!parsed?.ok) {
    throw new Error(
      "Google Sheet did not confirm the save. Check the web app URL and that it is deployed with access \"Anyone\"."
    );
  }
}

// ---------- Messages ----------

function reply(promise, sendResponse) {
  promise
    .then((result) => sendResponse({ ok: true, result }))
    .catch((e) => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true; // async response
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const sl = msg?.sl || "en";
  const tl = msg?.tl || "ru";
  switch (msg?.type) {
    case "translate-words":
      return reply(googleTranslateMany(msg.words || [], sl, tl), sendResponse);
    case "list-models":
      return reply(listModels(!!msg.force), sendResponse);
    case "lookup-words":
      return reply(lookupMany(msg.words || []), sendResponse);
    case "translate-text":
      return reply(googleTranslate(msg.text || "", sl, tl), sendResponse);
    case "gpt-translate":
      return reply(gptTranslate(msg.text || ""), sendResponse);
    case "save-word":
      return reply(saveToSheet(msg.entry || {}), sendResponse);
  }
});

// Keyboard shortcut (default Alt+T, configurable at chrome://extensions/shortcuts).
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command !== "translate-subtitles") return;
  const target = tab?.id ? tab : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  if (target?.id) chrome.tabs.sendMessage(target.id, { type: "toggle-translation" }).catch(() => {});
});
