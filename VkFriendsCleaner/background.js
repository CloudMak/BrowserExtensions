// контент-скриптам нужен доступ к storage.session (шаблон запроса удаления хранится только в памяти)
const allowSession = () => chrome.storage.session.setAccessLevel({ accessLevel: "TRUSTED_AND_UNTRUSTED_CONTEXTS" }).catch(() => {});
allowSession();
chrome.runtime.onInstalled.addListener(allowSession);
chrome.runtime.onStartup.addListener(allowSession);

// Запасной путь: удаление со страницы профиля, если друг не нашёлся через поиск.
// Открывает профиль по domain, сверяет id (#profile_avatar_<id>) и domain (адрес страницы),
// удаляет через «Друзья → Удалить из друзей» или «Ещё → Удалить из друзей», закрывает вкладку.

function waitTabComplete(tabId, timeout = 20000) {
  return new Promise((resolve) => {
    const done = () => { chrome.tabs.onUpdated.removeListener(listener); clearTimeout(t); resolve(); };
    const listener = (id, info, tab) => {
      if (id === tabId && info.status === "complete" && /^https:\/\/vk\.(com|ru)\//.test(tab.url || "")) done();
    };
    const t = setTimeout(done, timeout);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

// новый документ профиля создан (navigation committed) — можно сразу внедрять скрипт
function waitTabCommitted(tabId, timeout = 15000) {
  return new Promise((resolve) => {
    const done = () => { chrome.webNavigation.onCommitted.removeListener(listener); clearTimeout(t); resolve(); };
    const listener = (d) => {
      if (d.tabId === tabId && d.frameId === 0 && /^https:\/\/vk\.(com|ru)\//.test(d.url || "")) done();
    };
    const t = setTimeout(done, timeout);
    chrome.webNavigation.onCommitted.addListener(listener);
  });
}

// выполняется внутри страницы профиля (внедряется сразу после начала загрузки страницы)
async function removeOnProfile(id, domain) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s) => document.querySelector(s);
  const waitFor = async (fn, timeout = 8000, step = 100) => {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(step); }
    return null;
  };
  const opts = (el) => {
    const r = el.getBoundingClientRect();
    return { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2,
             pointerType: "mouse", isPrimary: true, button: 0 };
  };
  const hover = (el) => {
    const o = opts(el);
    for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"])
      el.dispatchEvent(t.startsWith("pointer") ? new PointerEvent(t, o) : new MouseEvent(t, o));
  };
  const tap = (el) => {
    const o = opts(el);
    el.dispatchEvent(new PointerEvent("pointerdown", o)); el.dispatchEvent(new MouseEvent("mousedown", o));
    el.dispatchEvent(new PointerEvent("pointerup", o)); el.dispatchEvent(new MouseEvent("mouseup", o));
    el.dispatchEvent(new MouseEvent("click", o));
  };
  const escape = () => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  const text = (e) => (e.textContent || "").replace(/\s+/g, " ").trim();
  // пункт «Удалить из друзей»: старая разметка с data-testid или новая — div[role=button] без testid
  const removeItems = () => [
    ...document.querySelectorAll('[data-testid="profile-remove-friend-action"]'),
    ...[...document.querySelectorAll('[role="button"], [role="menuitem"]')]
      .filter((e) => !e.matches('[data-testid="profile-remove-friend-action"]') &&
                     /^Удалить из друзей$/i.test(text(e))),
  ].filter((e) => e.getClientRects().length > 0);
  // кнопки, под которыми может быть «Удалить из друзей»:
  // иконка статуса дружбы (aria-label «Друзья») и «Ещё» (старая — с data-testid, новая — без)
  const triggers = () => {
    const list = [
      ...document.querySelectorAll('button[aria-label="Друзья"][aria-expanded]'),
      ...document.querySelectorAll('[data-testid="profile_more_button"]'),
      ...[...document.querySelectorAll('button[aria-expanded]')].filter((b) => text(b) === "Ещё"),
    ].filter((b) => b.getClientRects().length > 0);
    return [...new Set(list)];
  };

  // ответы VK API от hook.js: ошибки и успешный friends.delete
  const api = [];
  const onMsg = (e) => {
    const d = e.data;
    if (d && d.source === "vkfc-hook" && (d.type === "api_error" || d.type === "api_ok")) api.push(d);
  };
  window.addEventListener("message", onMsg);
  const done = (r) => { window.removeEventListener("message", onMsg); return r; };

  // 1) ждём только кнопку «Ещё» (или заглушку удалённого профиля) — не всю страницу
  const DEAD = /Профиль удалён или не существует|Страница удалена|Страница заблокирована|Пользователь удалил свою страницу/i;
  const state = await waitFor(() => {
    if (triggers().length) return "ok";
    const main = $("#page_body, main, #content") || document.body;
    if (main && DEAD.test(main.innerText || "")) return "dead";
    return null;
  }, 15000);
  if (state === "dead") return done({ status: "skipped", msg: "профиль удалён" });
  if (!state) return done({ status: "skipped", msg: "профиль недоступен" });

  // уже не друг: подписчик / входящая или исходящая заявка («Подписан на вас», «… отправил вам заявку в друзья»).
  // Смотрим только блок кнопок шапки (поднимаемся от «Ещё», пока текст короткий), чтобы не зацепить
  // «Добавить в друзья» из блока «Возможные друзья». Пропуск безопасен — никого не удаляет.
  const NOT_FRIEND = /отправил[аи]?\s+вам\s+заявку\s+в\s+друзья|Подписан[аы]?\s+на\s+вас|Заявка\s+отправлена|Добавить\s+в\s+друзья/i;
  for (const b of triggers()) {
    let block = b;
    while (block.parentElement && (block.parentElement.innerText || "").length < 400) block = block.parentElement;
    if (NOT_FRIEND.test(block.innerText || "")) return done({ status: "not_found", msg: "уже не в друзьях" });
  }

  // 2) проверка личности: id по аватару, domain по адресу
  const avatar = await waitFor(() => $(`#profile_avatar_${id}`), 3000);
  if (!avatar) return done({ status: "error", msg: "id на странице не совпадает" });
  const path = location.pathname.replace(/^\/+|\/+$/g, "").toLowerCase();
  if (path !== domain && path !== `id${id}`) return done({ status: "error", msg: `domain не совпадает (${path})` });

  // шапка профиля: ближайший общий предок аватара и кнопок действий
  const btns = triggers();
  let header = $('[data-testid="profile-header"]');
  if (!header) {
    header = btns[0];
    while (header && !header.contains(avatar)) header = header.parentElement;
    header = header || document.body;
  }
  const own = btns.filter((b) => header.contains(b)); // только кнопки шапки, не чужие «Ещё»
  if (!own.length) return done({ status: "error", msg: "не найдена кнопка «Ещё» / «Друзья»" });

  // 3) уже не друг: подписчик / входящая или исходящая заявка
  const headerText = header.innerText || "";
  if (NOT_FRIEND.test(headerText))
    return done({ status: "not_found", msg: "уже не в друзьях" });

  // 4) меню «Друзья» или «Ещё» → «Удалить из друзей» (пробуем кнопки по очереди)
  const unhover = (el) => {
    const o = opts(el);
    for (const t of ["pointerout", "pointerleave", "mouseout", "mouseleave"])
      el.dispatchEvent(t.startsWith("pointer") ? new PointerEvent(t, o) : new MouseEvent(t, o));
  };
  const openMenu = async () => {
    for (const btn of own) {
      if (!btn.isConnected) continue;
      hover(btn);
      let items = await waitFor(() => { const v = removeItems(); return v.length ? v : null; }, 1500);
      if (!items) { tap(btn); items = await waitFor(() => { const v = removeItems(); return v.length ? v : null; }, 1500); }
      if (items) return items;
      escape(); unhover(btn);
      if (btn.getAttribute("aria-expanded") === "true") tap(btn); // закрыть меню без нужного пункта
      await waitFor(() => btn.getAttribute("aria-expanded") !== "true", 1000);
    }
    return null;
  };
  const items = await openMenu();
  if (!items) { escape(); return done({ status: "not_found", msg: "не в друзьях" }); }
  if (items.length !== 1) { escape(); return done({ status: "error", msg: "открыто несколько меню" }); }
  tap(items[0]);

  // 5) результат берём из ответа VK API; при необходимости жмём подтверждение
  const confirmBtn = () => [...document.querySelectorAll('[role="dialog"], [role="alertdialog"]')]
    .filter((d) => /друз/i.test(d.innerText))
    .flatMap((d) => [...d.querySelectorAll('button, [role="button"]')])
    .find((b) => /^(Удалить|Удалить из друзей)$/i.test(b.textContent.replace(/\s+/g, " ").trim()));
  let confirmed = false;
  const outcome = await waitFor(() => {
    const err = api.find((e) => e.type === "api_error" && (e.method === "friends.delete" || e.code === 29));
    if (err) return { err };
    const ok = api.find((e) => e.type === "api_ok" && e.method === "friends.delete");
    if (ok) return { ok };
    if (!confirmed) { const c = confirmBtn(); if (c) { confirmed = true; tap(c); } }
    if ($('[class*="captcha" i], [data-testid*="captcha" i], img[src*="captcha"]')) return { captcha: true };
    return null;
  }, 8000);
  escape();
  if (outcome?.err) return done({ status: "api_error", code: outcome.err.code, msg: outcome.err.msg });
  if (outcome?.captcha) return done({ status: "captcha" });
  if (outcome?.ok) {
    const r = outcome.ok.response || {};
    return done(r.friend_deleted || r.success ? { status: "deleted" } : { status: "not_found", msg: "не был в друзьях" });
  }

  // 6) ответа API не увидели — проверяем по меню
  await sleep(500);
  const again = await openMenu();
  escape();
  if (again) return done({ status: "error", msg: "после удаления всё ещё в друзьях" });
  return done({ status: "deleted" });
}

// блокировка картинок и видео только во вкладке профиля, которую открыл плагин
const ruleIdFor = (tabId) => (tabId % 2000000000) + 1;
async function setNoImages(tabId, on) {
  const id = ruleIdFor(tabId);
  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [id],
    addRules: on ? [{ id, priority: 1, action: { type: "block" },
                      condition: { tabIds: [tabId], resourceTypes: ["image", "media"] } }] : [],
  });
}

// заход на обычную страницу ВК: открыть, «побыть» 3–8 с, немного прокрутить, закрыть
async function visitPage(url, openerTabId) {
  let tab;
  try {
    const opener = await chrome.tabs.get(openerTabId);
    tab = await chrome.tabs.create({ url, active: true, windowId: opener.windowId, index: opener.index + 1 });
    await waitTabComplete(tab.id);
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async (ms) => {
        const sleep = (t) => new Promise((r) => setTimeout(r, t));
        const end = Date.now() + ms;
        while (Date.now() < end) {
          window.scrollBy({ top: 200 + Math.random() * 500, behavior: "smooth" });
          await sleep(800 + Math.random() * 1500);
        }
      },
      args: [3000 + Math.floor(Math.random() * 5000)],
    }).catch(() => {});
  } finally {
    if (tab) await chrome.tabs.remove(tab.id).catch(() => {});
    await chrome.tabs.update(openerTabId, { active: true }).catch(() => {});
  }
}

// обновление токена: страница ВК при загрузке сама получает свежий токен и кладёт его в localStorage
// (общий для всех вкладок сайта). Открываем неактивную вкладку без картинок, ждём, закрываем.
async function refreshToken(url, openerTabId) {
  let tab;
  try {
    const opener = await chrome.tabs.get(openerTabId);
    tab = await chrome.tabs.create({ url: "about:blank", active: false, windowId: opener.windowId, index: opener.index + 1 });
    await setNoImages(tab.id, true);
    await chrome.tabs.update(tab.id, { url });
    await waitTabComplete(tab.id, 20000);
    await new Promise((r) => setTimeout(r, 4000)); // сайт запрашивает токен уже после загрузки документа
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (tab) { await setNoImages(tab.id, false).catch(() => {}); await chrome.tabs.remove(tab.id).catch(() => {}); }
  }
}

async function profileRemove(id, domain, openerTabId, noImages) {
  let tab;
  try {
    const opener = await chrome.tabs.get(openerTabId);
    // сначала пустая вкладка → правило блокировки → переход на профиль
    tab = await chrome.tabs.create({ url: "about:blank", active: true,
                                     windowId: opener.windowId, index: opener.index + 1 });
    if (noImages) await setNoImages(tab.id, true);
    // не ждём полной загрузки: внедряемся, как только документ профиля начал грузиться
    const committed = waitTabCommitted(tab.id);
    await chrome.tabs.update(tab.id, { url: `https://vk.ru/${domain}` });
    await committed;
    let res;
    try {
      [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, func: removeOnProfile, args: [id, domain], injectImmediately: true,
      });
    } catch { /* документ сменился (редирект) — попробуем после загрузки */ }
    if (!res?.result) {
      const t = await chrome.tabs.get(tab.id);
      if (t.status !== "complete") await waitTabComplete(tab.id, 15000);
      [res] = await chrome.scripting.executeScript({
        target: { tabId: tab.id }, func: removeOnProfile, args: [id, domain],
      });
    }
    const result = res?.result || { status: "error", msg: "нет ответа со страницы" };
    if (result.status === "captcha") { // вкладку оставляем с картинками — ввести капчу
      if (noImages) await setNoImages(tab.id, false);
      return result;
    }
    if (noImages) await setNoImages(tab.id, false);
    await chrome.tabs.remove(tab.id);
    await chrome.tabs.update(openerTabId, { active: true });
    return result;
  } catch (e) {
    if (tab) { setNoImages(tab.id, false).catch(() => {}); chrome.tabs.remove(tab.id).catch(() => {}); }
    return { status: "error", msg: e.message };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  // не давать компьютеру уснуть, пока идёт удаление (экран при этом может гаснуть)
  if (msg?.cmd === "keepAwake") {
    if (msg.on) chrome.power.requestKeepAwake("system"); else chrome.power.releaseKeepAwake();
    sendResponse({ ok: true });
    return;
  }
  if (msg?.cmd === "visit") {
    visitPage(String(msg.url), sender.tab.id).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.cmd === "refreshToken") {
    refreshToken(String(msg.url), sender.tab.id).then(sendResponse);
    return true;
  }
  if (msg?.cmd === "profileRemove") {
    profileRemove(Number(msg.id), String(msg.domain).toLowerCase(), sender.tab.id, msg.noImages !== false).then(sendResponse);
    return true; // асинхронный ответ
  }
});
