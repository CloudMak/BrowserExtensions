# YouTube Subtitle Word Translator (EN → RU)

Chrome extension. On request, takes the YouTube subtitles currently on screen and shows:

- the whole line translated;
- phrasal verbs, idioms and phrasal adjectives with their meaning;
- every word as `english - русский` (articles skipped, infinitives kept together: `to grab - схватить`).

Click any row to save it to your Google Sheet.

## Install

1. Open `chrome://extensions`, turn on **Developer mode**.
2. **Load unpacked** → choose this folder.
3. Open a YouTube video, turn on subtitles (CC), press **Alt+T** or the translate button in the player.
   Press again, Esc, or resume the video to close.

If Alt+T does nothing, set the shortcut at `chrome://extensions/shortcuts`.

## Translation engines

Choose in the extension's toolbar window.

| Engine | Cost | How it works |
|---|---|---|
| Google Translate | free, no key | Public Google endpoint (unofficial). Idioms / phrasal verbs come from the built-in dictionary `phrases.js`, grammar words from `function-words.js`. |
| ChatGPT | your OpenAI API key, pay per use | One request per translation. Translates every word in context and extracts phrasal verbs, idioms and phrasal adjectives. Falls back to Google if it fails. |

Set the key and model in **Settings** (toolbar window → Settings). The key is stored only in this browser
(`chrome.storage.local`) and sent only to `api.openai.com`.

## Saving words to Google Sheets

Uses a small Apps Script web app attached to your spreadsheet (`apps-script.gs`):

1. Open your Google Sheet → **Extensions → Apps Script**, paste `apps-script.gs`, save.
2. **Deploy → New deployment → Web app**, Execute as **Me**, Who has access **Anyone** → Deploy.
3. Paste the Web app URL (`.../exec`) into the extension's Settings and click **Add test row**.

Rows: `English | Russian | Type | Example | Context | Context (RU)`. Context is the whole subtitle line,
Context (RU) its translation. The example is the word with its related words from the subtitle
(ChatGPT picks the grammatically related words; the Google engine takes up to 3 words on each side).

If you already deployed an older version of the script, paste the new `apps-script.gs` and use
**Deploy → Manage deployments → ✏️ → Version: New version → Deploy** — the URL stays the same.

## Files

| File | Purpose |
|---|---|
| `content.js` | Panel, player button, word list, click-to-save |
| `background.js` | Google Translate, ChatGPT and Google Sheet requests, keyboard shortcut |
| `phrases.js` | Built-in idioms and phrasal verbs (one `english\|русский` per line) |
| `phrase-matcher.js` | Finds those phrases in any verb form; infinitive detection |
| `function-words.js` | Fixed translations for pronouns, prepositions, etc. |
| `options.html/js` | Settings page (OpenAI key, Google Sheet) |
| `popup.html/js` | Toolbar window (engine, toggles) |
| `apps-script.gs` | Code to paste into Google Apps Script |
