// Finds phrasal verbs and idioms (from phrases.js) inside caption text.
// Exposes self.YWT_tokenize(text) and self.YWT_findPhrases(tokens).

(() => {
  const IRREGULAR = {
    went: "go", gone: "go", goes: "go", got: "get", gotten: "get", gave: "give", given: "give",
    took: "take", taken: "take", came: "come", ran: "run", made: "make", broke: "break",
    broken: "break", brought: "bring", found: "find", kept: "keep", held: "hold", fell: "fall",
    fallen: "fall", threw: "throw", thrown: "throw", thought: "think", wrote: "write",
    written: "write", spoke: "speak", spoken: "speak", stood: "stand", sat: "sit", saw: "see",
    seen: "see", did: "do", done: "do", does: "do", is: "be", am: "be", are: "be", was: "be",
    were: "be", been: "be", being: "be", has: "have", had: "have", told: "tell", said: "say",
    hung: "hang", woke: "wake", woken: "wake", blew: "blow", blown: "blow", caught: "catch",
    left: "leave", laid: "lay", grew: "grow", grown: "grow", wore: "wear", worn: "wear",
    tore: "tear", torn: "tear", paid: "pay", sold: "sell", bought: "buy", felt: "feel",
    meant: "mean", knew: "know", known: "know", drove: "drive", driven: "drive", ate: "eat",
    eaten: "eat", fought: "fight", beaten: "beat", slept: "sleep", spent: "spend",
    stuck: "stick", shook: "shake", shaken: "shake", won: "win", lost: "lose", heard: "hear",
    dealt: "deal", sent: "send", built: "build", dug: "dig", stole: "steal", stolen: "steal",
    froze: "freeze", frozen: "freeze", chose: "choose", chosen: "choose", forgot: "forget",
    forgotten: "forget", began: "begin", begun: "begin", flew: "fly", flown: "fly", bit: "bite",
    bitten: "bite", hid: "hide", hidden: "hide", rode: "ride", ridden: "ride", drew: "draw",
    drawn: "draw", swore: "swear", sworn: "swear", led: "lead", met: "meet", sang: "sing",
    sung: "sing", rang: "ring", rung: "ring", shot: "shoot", struck: "strike", taught: "teach",
    understood: "understand", lit: "light", burnt: "burn", spilt: "spill",
  };

  const POSSESSIVE = new Set(["my", "your", "his", "her", "its", "our", "their"]);
  const REFLEXIVE = new Set([
    "myself", "yourself", "himself", "herself", "itself", "ourselves", "yourselves", "themselves", "oneself",
  ]);
  // Words that may sit between a verb and its particle: "turn it off".
  const OBJECT_PRONOUNS = new Set([
    "me", "you", "him", "her", "it", "us", "them", "this", "that", "something", "someone",
    "somebody", "everything", "everyone", "everybody", "anything", "anyone",
  ]);
  // "pick the box up": determiner + one noun between verb and particle.
  const DETERMINERS = new Set([
    "the", "a", "an", "my", "your", "his", "her", "its", "our", "their", "this", "that",
    "these", "those", "some",
  ]);
  const SEPARABLE = new Set([
    "up", "down", "out", "off", "in", "on", "away", "back", "over", "around", "through", "together",
  ]);

  // Possible dictionary forms of an inflected word ("giving" -> give, "stopped" -> stop).
  function lemmas(w) {
    const out = [w];
    const add = (x) => {
      if (x && x.length > 1 && !out.includes(x)) out.push(x);
    };
    if (IRREGULAR[w]) add(IRREGULAR[w]);
    if (w.length > 3) {
      if (w.endsWith("ies")) add(w.slice(0, -3) + "y");
      else if (w.endsWith("es")) {
        add(w.slice(0, -2));
        add(w.slice(0, -1));
      } else if (w.endsWith("s") && !w.endsWith("ss")) add(w.slice(0, -1));

      if (w.endsWith("ied")) add(w.slice(0, -3) + "y");
      else if (w.endsWith("ed")) {
        const b = w.slice(0, -2);
        add(b);
        add(b + "e");
        if (/([^aeiou])\1$/.test(b)) add(b.slice(0, -1));
      }
      if (w.endsWith("ing") && w.length > 4) {
        const b = w.slice(0, -3);
        add(b);
        add(b + "e");
        if (/([^aeiou])\1$/.test(b)) add(b.slice(0, -1));
        if (b.endsWith("y")) add(b.slice(0, -1) + "ie");
      }
    }
    return out;
  }

  function tokenMatches(tok, pat) {
    if (pat === "one's") return POSSESSIVE.has(tok) || (tok.endsWith("'s") && tok.length > 2);
    if (pat === "oneself") return REFLEXIVE.has(tok);
    return tok === pat || lemmas(tok).includes(pat);
  }

  const INDEX = new Map(); // first pattern word -> entries
  for (const p of self.YWT_PHRASES || []) {
    p.tokens = p.en.toLowerCase().split(/\s+/);
    const k = p.tokens[0];
    if (!INDEX.has(k)) INDEX.set(k, []);
    INDEX.get(k).push(p);
  }

  // Returns end index (exclusive) of the match starting at i, or -1.
  function matchAt(words, i, p) {
    const P = p.tokens;
    let j = i;
    let ok = true;
    for (const pt of P) {
      if (j >= words.length || !tokenMatches(words[j], pt)) {
        ok = false;
        break;
      }
      j++;
    }
    if (ok) return j;

    if (P.length === 2 && SEPARABLE.has(P[1])) {
      if (OBJECT_PRONOUNS.has(words[i + 1]) && words[i + 2] === P[1]) return i + 3;
      if (DETERMINERS.has(words[i + 1]) && words[i + 2] && words[i + 3] === P[1]) return i + 4;
    }
    return -1;
  }

  function tokenize(text) {
    const raw = text.replace(/[’‘`]/g, "'").match(/[A-Za-z]+(?:['-][A-Za-z]+)*/g) || [];
    return raw;
  }

  // tokens: original words. Returns [{en, ru, surface, start, end}] in caption order.
  function findPhrases(tokens) {
    const words = tokens.map((t) => t.toLowerCase());
    const found = [];
    for (let i = 0; i < words.length; i++) {
      for (const l of lemmas(words[i])) {
        for (const p of INDEX.get(l) || []) {
          const end = matchAt(words, i, p);
          if (end > 0) found.push({ p, start: i, end });
        }
      }
    }
    // Prefer longer matches: drop matches fully covered by a longer one.
    found.sort((a, b) => b.end - b.start - (a.end - a.start) || a.start - b.start);
    const kept = [];
    for (const m of found) {
      if (kept.some((k) => k.start <= m.start && m.end <= k.end)) continue;
      kept.push(m);
    }
    kept.sort((a, b) => a.start - b.start);

    const seen = new Set();
    const result = [];
    for (const m of kept) {
      if (seen.has(m.p.en)) continue;
      seen.add(m.p.en);
      result.push({
        en: m.p.en,
        ru: m.p.ru,
        surface: tokens.slice(m.start, m.end).join(" "),
        start: m.start,
        end: m.end,
      });
    }
    return result;
  }

  // ---- Infinitives ("to grab") and articles ----

  const ARTICLES = new Set(["a", "an", "the"]);

  // Words after "to" that mean it is a preposition, not an infinitive marker.
  const NOT_VERB_AFTER_TO = new Set([
    ...DETERMINERS, ...OBJECT_PRONOUNS, ...POSSESSIVE, ...REFLEXIVE,
    "i", "we", "they", "he", "she", "what", "which", "who", "whom", "where", "when", "here",
    "there", "now", "then", "today", "tomorrow", "yesterday", "tonight", "home", "school",
    "work", "bed", "church", "town", "class", "lunch", "dinner", "breakfast", "death", "date",
    "and", "or", "but", "any", "all", "every", "each", "no", "none", "one", "two", "three",
    "many", "much", "more", "most", "less", "both", "other", "another", "such", "very",
    "too", "so", "not", "also",
  ]);

  // Returns Map(tokenIndex of "to" -> "to verb") for possible infinitives.
  // They still have to be confirmed by the translation (see isInfinitive).
  function findInfinitiveCandidates(tokens) {
    const result = new Map();
    for (let i = 0; i < tokens.length - 1; i++) {
      if (tokens[i].toLowerCase() !== "to") continue;
      const next = tokens[i + 1];
      const lower = next.toLowerCase();
      if (NOT_VERB_AFTER_TO.has(lower)) continue;
      if (/^[A-Z]/.test(next) && next !== next.toUpperCase()) continue; // "to London"
      result.set(i, "to " + lower);
    }
    return result;
  }

  // Russian infinitives end in -ть/-ти/-чь (+ся/сь). A leading preposition
  // ("в кровать") means it was translated as a place, not a verb.
  const RU_PREPOSITIONS = new Set(["в", "во", "на", "к", "ко", "до", "для", "с", "со", "по", "за", "у", "о", "об", "от", "из", "при"]);
  function isInfinitive(ru) {
    if (!ru) return false;
    const parts = ru.toLowerCase().replace(/[.,!?;:«»"]/g, "").trim().split(/\s+/);
    if (!parts[0] || RU_PREPOSITIONS.has(parts[0]) || parts.length > 3) return false;
    return parts.some((w) => /(ть|ти|чь)(ся|сь)?$/.test(w));
  }

  self.YWT_IRREGULAR = IRREGULAR;
  self.YWT_lemmas = lemmas;
  self.YWT_tokenize = tokenize;
  self.YWT_findPhrases = findPhrases;
  self.YWT_ARTICLES = ARTICLES;
  self.YWT_findInfinitiveCandidates = findInfinitiveCandidates;
  self.YWT_isInfinitive = isInfinitive;
})();
