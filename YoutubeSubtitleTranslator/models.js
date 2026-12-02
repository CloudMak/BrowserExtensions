// Shared by the settings page and the toolbar window: fills a <select> with
// the chat models your OpenAI key can use, and saves the choice.

const DEFAULT_MODEL = "gpt-4o-mini";
// Shown when the list can't be loaded (no key yet, offline).
const FALLBACK_MODELS = ["gpt-4o-mini", "gpt-4.1-mini", "gpt-4.1", "gpt-4o"];
const MODEL_HINTS = {
  "gpt-4o-mini": "cheapest, may miss idioms",
  "gpt-4.1-mini": "cheap, better with idioms",
  "gpt-4o": "high quality, several times pricier",
  "gpt-4.1": "high quality, several times pricier",
};

async function currentModel() {
  const { openaiModel } = await chrome.storage.local.get({ openaiModel: "" });
  if (openaiModel) return openaiModel;
  const file = await fetch(chrome.runtime.getURL("config.local.json"))
    .then((r) => (r.ok ? r.json() : {}))
    .catch(() => ({}));
  return file.openaiModel || DEFAULT_MODEL;
}

// Returns {models, error}. error is set when the fallback list is used.
async function loadModels(force) {
  let resp = null;
  try {
    resp = await chrome.runtime.sendMessage({ type: "list-models", force: !!force });
  } catch {}
  if (resp?.ok && resp.result.length) return { models: resp.result, error: "" };
  return { models: FALLBACK_MODELS, error: resp?.error || "Could not load the model list." };
}

async function fillModelSelect(select, force) {
  const [{ models, error }, current] = await Promise.all([loadModels(force), currentModel()]);
  const list = models.includes(current) ? models : [current, ...models];
  select.replaceChildren();
  for (const id of list) {
    const opt = document.createElement("option");
    opt.value = id;
    opt.textContent = MODEL_HINTS[id] ? `${id} — ${MODEL_HINTS[id]}` : id;
    select.append(opt);
  }
  select.value = current;
  return error;
}

function watchModelSelect(select) {
  select.addEventListener("change", () => chrome.storage.local.set({ openaiModel: select.value }));
}
