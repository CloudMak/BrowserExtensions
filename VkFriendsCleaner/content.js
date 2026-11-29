// VK Friends Cleaner — панель на странице vk.com/friends
(() => {
  if (window.__vkfc) return;
  window.__vkfc = true;

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const store = {
    get: (k) => chrome.storage.local.get(k).then((o) => o[k]),
    set: (k, v) => chrome.storage.local.set({ [k]: v }),
  };

  let rows = [];        // [{id, name}] из выгрузки
  let apiErrors = [];   // ошибки VK API, пойманные hook.js

  // шаблон запроса удаления, пойманный на любой вкладке VK, хранится только в памяти браузера (storage.session)
  window.addEventListener("message", (e) => {
    const d = e.data;
    if (e.source === window && d && d.source === "vkfc-hook" && d.type === "tpl")
      chrome.storage.session.set({ tpl: d.tpl }).catch(() => {});
  });

  // вызов VK API; при error 5 (токен истёк) — обновляем токен и повторяем один раз
  async function apiCall(method, params, timeout) {
    let r = await apiCallRaw(method, params, timeout);
    if (r.data?.error?.error_code === 5) {
      await refreshToken();
      r = await apiCallRaw(method, params, timeout);
    }
    return r;
  }

  // попросить hook.js подхватить токен из localStorage; true — токен сменился
  function syncToken() {
    const reqId = Math.random().toString(36).slice(2);
    return new Promise((resolve) => {
      const h = (e) => {
        const d = e.data;
        if (e.source === window && d && d.source === "vkfc-hook" && d.type === "sync_token_result" && d.reqId === reqId) {
          window.removeEventListener("message", h); clearTimeout(t); resolve(!!d.changed);
        }
      };
      window.addEventListener("message", h);
      const t = setTimeout(() => { window.removeEventListener("message", h); resolve(false); }, 3000);
      window.postMessage({ source: "vkfc-cs", type: "sync_token", reqId }, location.origin);
    });
  }

  // обновление токена: сначала смотрим, не обновил ли его уже сайт; если нет — фоновая вкладка ВК
  // (при загрузке сайт сам получает свежий токен). Параллельные вызовы ждут одно обновление.
  let refreshing = null;
  function refreshToken() {
    if (refreshing) return refreshing;
    refreshing = (async () => {
      if (await syncToken()) { log("Токен обновлён (взят свежий у сайта)."); return true; }
      log("Токен истёк — обновляю через фоновую вкладку ВК…");
      await chrome.runtime.sendMessage({ cmd: "refreshToken", url: `${location.origin}/feed` }).catch(() => {});
      const ok = await syncToken();
      log(ok ? "Токен обновлён." : "Новый токен не получен — продолжаю со старым.");
      return ok;
    })().finally(() => { refreshing = null; });
    return refreshing;
  }

  // вызов VK API от имени клиента сайта (через hook.js), без сторонних токенов
  function apiCallRaw(method, params, timeout = 30000) {
    const reqId = Math.random().toString(36).slice(2);
    return new Promise((resolve) => {
      const h = (e) => {
        const d = e.data;
        if (e.source === window && d && d.source === "vkfc-hook" && d.type === "api_call_result" && d.reqId === reqId) {
          window.removeEventListener("message", h); clearTimeout(t); resolve(d);
        }
      };
      window.addEventListener("message", h);
      const t = setTimeout(() => { window.removeEventListener("message", h); resolve({ error: "нет ответа" }); }, timeout);
      window.postMessage({ source: "vkfc-cs", type: "api_call", method, params, reqId }, location.origin);
    });
  }

  // выгрузка: до 1000 недавно добавленных друзей (новые → старые) с domain
  async function makeExport() {
    log("Выгрузка: запрашиваю недавно добавленных друзей…");
    const r1 = await apiCall("friends.getRecent", { count: 1000 });
    if (r1.error) return log("Выгрузка не удалась: " + r1.error);
    if (r1.data?.error) return showAlert(`Выгрузка: ВК вернул ошибку ${r1.data.error.error_code} «${r1.data.error.error_msg}»`);
    const ids = Array.isArray(r1.data?.response) ? r1.data.response : (r1.data?.response?.items || []);
    if (!ids.length) return log("Выгрузка: список пуст.");

    const users = new Map();
    for (let i = 0; i < ids.length; i += 500) {
      const r2 = await apiCall("users.get", { user_ids: ids.slice(i, i + 500).join(","), fields: "domain" });
      if (r2.error || r2.data?.error) {
        return log("Выгрузка: не удалось получить имена — " + (r2.error || `${r2.data.error.error_code} ${r2.data.error.error_msg}`));
      }
      for (const u of r2.data.response || []) users.set(u.id, u);
      await sleep(400);
    }
    const items = ids.map((id) => users.get(id) || { id, first_name: "", last_name: "", domain: `id${id}` });

    const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, "");
    const fileName = `recent_${stamp}.json`;
    rows = parseExport(JSON.stringify({ response: items }));
    await store.set("rows", rows);
    await store.set("rowsName", fileName);
    await store.set("cursor", null);

    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([JSON.stringify({ response: items })], { type: "application/json" }));
    a.download = fileName;
    a.click();
    log(`Выгрузка готова: ${rows.length} человек, сохранена как ${fileName} и уже загружена в плагин.`);
    updateStats();
  }

  async function apiDelete(id) {
    let tpl;
    try { tpl = (await chrome.storage.session.get("tpl")).tpl; } catch { return null; }
    if (!tpl) return null;
    const reqId = Math.random().toString(36).slice(2);
    return new Promise((resolve) => {
      const h = (e) => {
        const d = e.data;
        if (e.source === window && d && d.source === "vkfc-hook" && d.type === "api_delete_result" && d.reqId === reqId) {
          window.removeEventListener("message", h); clearTimeout(t); resolve(d);
        }
      };
      window.addEventListener("message", h);
      const t = setTimeout(() => { window.removeEventListener("message", h); resolve({ error: "timeout" }); }, 15000);
      window.postMessage({ source: "vkfc-cs", type: "api_delete", id, reqId, tpl }, location.origin);
    });
  }

  window.addEventListener("message", (e) => {
    const d = e.data;
    if (e.source !== window || !d || d.source !== "vkfc-hook" || d.type !== "api_error") return;
    apiErrors.push(d);
    if (apiErrors.length > 50) apiErrors.shift();
    if (/^friends\./.test(d.method) || d.code === 29) {
      showAlert(`VK API: ${d.method} → error ${d.code} «${d.msg}»`);
      log(`VK API ошибка: ${d.method} → ${d.code} ${d.msg}`);
    }
  });

  // ошибка friends.delete после момента since
  function deleteErrorSince(since) {
    return apiErrors.find((e) => e.at >= since && (e.method === "friends.delete" || e.code === 29));
  }
  let running = false;
  let ui = {};

  // ---------- выгрузка ----------
  function parseExport(raw) {
    const start = raw.indexOf("{");
    const data = JSON.parse(raw.slice(start, raw.lastIndexOf("}") + 1));
    let items = data.response ?? data;
    if (!Array.isArray(items)) items = items.items || [];
    return items.map((it) =>
      typeof it === "object"
        ? { id: Number(it.id), domain: (it.domain || "").toLowerCase(), deactivated: it.deactivated || "",
            name: `${it.first_name || ""} ${it.last_name || ""}`.trim() }
        : { id: Number(it), domain: "", name: "" }
    );
  }

  // короткое имя из ссылки профиля: https://vk.ru/durov -> durov
  function linkDomain(a) {
    try { return new URL(a.href, location.href).pathname.replace(/^\/+|\/+$/g, "").toLowerCase(); }
    catch { return ""; }
  }

  function toId(v) {
    v = String(v || "").trim().split("/").pop();
    if (/^id\d+$/.test(v)) v = v.slice(2);
    return /^\d+$/.test(v) ? Number(v) : null;
  }

  // приоритет статусов: «удалён» никогда не затирается более слабым
  const RANK = { deleted: 3, not_friend: 2, skipped: 1 };
  function better(a, b) { return (RANK[a?.status] || 0) >= (RANK[b?.status] || 0) ? a : b; }

  async function markDone(id, rec) {
    const done = (await store.get("done")) || {};
    done[id] = done[id] ? better(done[id], rec) : rec;
    await store.set("done", done);
  }

  async function buildQueue() {
    const stopAt = toId(ui.stop.value);
    const done = (await store.get("done")) || {};
    const cursor = await store.get("cursor"); // id последнего обработанного в этой выгрузке
    const after = [], before = [];
    let reached = false, passedCursor = !rows.some((r) => r.id === cursor);
    for (const r of rows) {
      if (r.id === stopAt) { reached = true; break; }
      const st = done[r.id]?.status;
      const pending = st !== "deleted" && st !== "not_friend" && st !== "skipped";
      if (pending) (passedCursor ? after : before).push(r);
      if (r.id === cursor) passedCursor = true;
    }
    // продолжаем с места остановки; пропущенные из-за ошибок — в конце очереди
    // all — поле границы пустое: удаляем весь список
    return { q: [...after, ...before], reached, stopAt, all: !ui.stop.value.trim() };
  }

  // ---------- действия на странице ----------
  async function waitFor(fn, timeout = 8000, step = 200) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      const v = fn();
      if (v) return v;
      await sleep(step);
    }
    return null;
  }

  function searchInput() {
    const el = $('[data-testid="friends_search_input"]');
    if (!el) return null;
    return el.tagName === "INPUT" ? el : $("input", el);
  }

  function setSearch(text) {
    const input = searchInput();
    if (!input) return false;
    input.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  // строка друга, у которой совпадают И id, И domain
  function findRow(id, domain) {
    for (const a of $$(`[data-testid="friends_user_link"][data-user-id="${id}"]`)) {
      const row = a.closest('[data-testid="userrichcell"]');
      if (!row || !$('[data-testid="friends_friend_actions_button"]', row)) continue;
      if (Number(a.getAttribute("data-user-id")) !== id) continue;
      if (domain && linkDomain(a) !== domain) continue;
      return row;
    }
    return null;
  }

  // повторная проверка строки непосредственно перед удалением
  function verifyRow(row, id, domain) {
    if (!row.isConnected) return false;
    const links = $$('[data-testid="friends_user_link"]', row);
    return links.length > 0 && links.every((a) =>
      Number(a.getAttribute("data-user-id")) === id && (!domain || linkDomain(a) === domain));
  }

  function visibleDeleteButtons() {
    return $$('[data-testid="friends_friend_delete_button"]').filter((e) => e.getClientRects().length > 0);
  }

  function evOpts(el) {
    const r = el.getBoundingClientRect();
    return { bubbles: true, cancelable: true, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2,
             pointerType: "mouse", isPrimary: true, button: 0 };
  }

  // меню действий в списке друзей открывается по наведению
  function hover(el) {
    const o = evOpts(el);
    for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"])
      el.dispatchEvent(t.startsWith("pointer") ? new PointerEvent(t, o) : new MouseEvent(t, o));
  }

  function tap(el) {
    const o = evOpts(el);
    el.dispatchEvent(new PointerEvent("pointerdown", o));
    el.dispatchEvent(new MouseEvent("mousedown", o));
    el.dispatchEvent(new PointerEvent("pointerup", o));
    el.dispatchEvent(new MouseEvent("mouseup", o));
    el.dispatchEvent(new MouseEvent("click", o));
  }

  // открывает меню именно этой строки; возвращает пункт удаления только если он однозначный
  async function openMenu(row) {
    closeMenus();
    await waitFor(() => visibleDeleteButtons().length === 0, 2000);
    if (visibleDeleteButtons().length) return { error: "не закрылось чужое меню" };

    const btn = $('[data-testid="friends_friend_actions_button"]', row);
    hover(btn);
    let items = await waitFor(() => { const v = visibleDeleteButtons(); return v.length ? v : null; }, 2000);
    if (!items) {
      btn.click();
      items = await waitFor(() => { const v = visibleDeleteButtons(); return v.length ? v : null; }, 2000);
    }
    if (!items) return { item: null };
    if (items.length !== 1) return { error: "открыто несколько меню" };
    if (btn.getAttribute("aria-expanded") !== "true") return { error: "меню открыто не у этой строки" };
    return { item: items[0] };
  }

  function captchaShown() {
    return !!$('[class*="captcha" i], [data-testid*="captcha" i], img[src*="captcha"]');
  }

  function closeMenus() {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  }

  async function removeOne({ id, name, domain, deactivated }) {
    // удалённые/заблокированные по выгрузке — пропускаем сразу, без поиска и открытия страницы
    if (deactivated) return { status: "skipped", msg: deactivated === "banned" ? "заблокирован" : "профиль удалён" };
    if (!domain) return { status: "error", msg: "в выгрузке нет domain" };

    // быстрый путь: тот же запрос friends.delete, что отправляет сайт, но без открытия страниц
    if (ui.apiMode.checked) {
      let r = await apiDelete(id);
      // токен в шаблоне истёк — обновляем токен и пробуем ещё раз, прежде чем идти через страницу
      if (r?.data?.error?.error_code === 5) { await refreshToken(); r = await apiDelete(id); }
      if (r && !r.error && r.data) {
        const d = r.data;
        if (d.response) {
          return d.response.friend_deleted ? { status: "deleted", via: "API" } : { status: "not_friend", via: "API" };
        }
        if (d.error) {
          const code = d.error.error_code;
          if (code === 5 || code === 15 || code === 17) {
            await chrome.storage.session.remove("tpl").catch(() => {}); // шаблон устарел — поймаем новый
            log("Шаблон запроса устарел — удаляю через страницу, он обновится.");
          } else {
            return { status: "api_error", code, msg: d.error.error_msg, via: "API" };
          }
        }
      } else if (r && r.error) {
        log("Быстрое удаление не сработало (" + r.error + ") — удаляю через страницу.");
      }
    }

    const useSearch = ui.useSearch.checked;
    if (useSearch && !searchInput()) return { status: "error", msg: "нет поиска — откройте vk.com/friends" };

    let row = null;
    if (useSearch) {
      setSearch(name || String(id));
      row = await waitFor(() => findRow(id, domain), 6000);
    }
    if (!row) {
      // поиск выключен или не нашёл — удаляем со страницы профиля (там свои проверки id и domain)
      if (useSearch) setSearch("");
      const res = await chrome.runtime.sendMessage({ cmd: "profileRemove", id, domain, noImages: ui.noImages.checked });
      if (res?.status === "not_found") return { status: "not_friend", via: "профиль" };
      return { ...res, via: "профиль" };
    }

    const { item: del, error } = await openMenu(row);
    if (error) { closeMenus(); return { status: "error", msg: error }; }
    if (!del) { closeMenus(); return { status: "error", msg: "не открылось меню «Удалить из друзей»" }; }

    // последняя проверка: строка та же, id и domain совпадают
    if (!verifyRow(row, id, domain)) {
      closeMenus();
      return { status: "error", msg: "строка изменилась перед удалением — пропущено" };
    }
    const clickedAt = Date.now();
    tap(del);
    await sleep(900);

    // окно подтверждения, если появилось
    const confirmBtn = $$('[role="dialog"], [role="alertdialog"]')
      .filter((d) => /друз/i.test(d.innerText))
      .flatMap((d) => $$('button, [role="button"]', d))
      .find((b) => /^(Удалить|Удалить из друзей)$/i.test(b.textContent.replace(/\s+/g, " ").trim()));
    if (confirmBtn) { tap(confirmBtn); await sleep(900); }

    await sleep(400);
    const apiErr = deleteErrorSince(clickedAt);
    if (apiErr) { closeMenus(); return { status: "api_error", code: apiErr.code, msg: apiErr.msg }; }

    if (captchaShown()) return { status: "captcha" };

    // проверка: у строки больше нет пункта удаления (или строка исчезла)
    closeMenus();
    await sleep(800);
    const still = findRow(id, domain);
    if (still) {
      const { item: again } = await openMenu(still);
      closeMenus();
      if (again) return { status: "error", msg: "после удаления всё ещё в друзьях" };
    }
    return { status: "deleted" };
  }

  // убрать из подписчиков, если человек подписан на нас (friend_status 2 — входящая заявка / подписчик).
  // "removed" | "none" | текст ошибки
  async function dropSubscriber(id) {
    const st = await apiCall("friends.areFriends", { user_ids: id });
    const fs = st.data?.response?.[0]?.friend_status;
    if (fs !== undefined && fs !== 2) return "none";
    // небольшая пауза, чтобы ВК успел перевести бывшего друга в подписчики
    await sleep(500 + Math.floor(Math.random() * 500));
    const r = await apiCall("friends.deleteSubscriber", { subscriber_id: id });
    if (r.error) return r.error;
    if (r.data?.error) return `${r.data.error.error_code} ${r.data.error.error_msg}`;
    return "removed";
  }

  // ---------- цикл ----------
  async function run(maxCount) {
    if (running) return;
    if (!rows.length) return log("Сначала выберите файл выгрузки.");
    if (rows.some((r) => !r.domain))
      return log("В выгрузке нет поля domain. Сделайте новую выгрузку (ссылка с fields:\"domain\").");
    const { q, reached, stopAt, all } = await buildQueue();
    const cur = await store.get("cursor");
    if (cur && rows.some((r) => r.id === cur)) log(`Продолжаю после ${cur} (место прошлой остановки).`);
    if (all) log(`Граница не указана — удаляю весь список (${q.length}).`);
    else if (!stopAt) return log("Не понял id в поле «Остановиться на id». Укажите число / id123 / ссылку или очистите поле, чтобы удалить всех.");
    else if (!reached) log(`Внимание: ${stopAt} нет в этой выгрузке — будут удалены все ${q.length}.`);
    const limit = Math.min(maxCount, q.length);
    if (!limit) return log("Удалять нечего.");

    running = true; setButtons();
    chrome.runtime.sendMessage({ cmd: "keepAwake", on: true }).catch(() => {});
    const al = document.getElementById("vkfc-alert"); if (al) al.style.display = "none";
    const done = (await store.get("done")) || {};
    const delay = Math.max(1, Number(ui.delay.value) || 1) * 1000;
    let ok = 0, fails = 0, prevId = null, keepCursor = false, refreshedFor = null;
    const retryMin = Math.max(0, Number(ui.retry.value) || 0);
    log(`Старт: ${limit} из ${q.length}.`);

    for (let i = 0; i < limit && running; i++) {
      const r = q[i];
      const prevBefore = prevId;
      if (prevId) await store.set("cursor", prevId); // предыдущий обработан полностью
      prevId = r.id;
      const prev = ((await store.get("done")) || {})[r.id];
      if (prev && ["deleted", "not_friend", "skipped"].includes(prev.status)) {
        log(`[${i + 1}/${limit}] уже обработан ранее (${prev.status}${prev.at ? ", " + prev.at.slice(0, 10) : ""}): ${r.id} ${r.name}`);
        continue;
      }
      let res;
      try { res = await removeOne(r); } catch (e) { res = { status: "error", msg: e.message }; }

      const via = res.via ? ` (через ${res.via})` : "";
      if (res.status === "skipped") {
        await markDone(r.id, { name: r.name, status: "skipped", at: new Date().toISOString() });
        fails = 0;
        log(`[${i + 1}/${limit}] пропущен (${res.msg})${via}: ${r.id} ${r.domain} ${r.name}`);
        updateStats();
        continue; // без паузы — сразу к следующему
      } else if (res.status === "deleted" || res.status === "not_friend") {
        await markDone(r.id, { name: r.name, status: res.status, at: new Date().toISOString() });
        if (res.status === "deleted") {
          ok++;
          // обычная активность: каждые N удалений — заход на случайный раздел ВК
          const every = Math.max(1, Number(ui.humanN.value) || 3);
          if (ui.human.checked && ok % every === 0 && running) {
            const page = randomPage();
            log(`Обычная активность: открываю «${page.name}»…`);
            await chrome.runtime.sendMessage({ cmd: "visit", url: page.url }).catch(() => {});
          }
        }
        fails = 0;
        // после удаления человек становится подписчиком; если был подписчиком раньше — тоже убираем
        let sub = "";
        if (ui.dropSubs.checked) {
          const s = await dropSubscriber(r.id);
          sub = s === "removed" ? ", удалён из подписчиков" : s === "none" ? "" : `, из подписчиков не удалён (${s})`;
        }
        log(`[${i + 1}/${limit}] ${res.status === "deleted" ? "удалён" : "уже не в друзьях"}${via}${sub}: ${r.id} ${r.domain} ${r.name}`);
        if (res.status === "not_friend") { updateStats(); continue; } // без паузы — сразу к следующему
      } else if (res.status === "api_error" && (res.code === 29 || res.code === 5) && refreshedFor !== r.id) {
        // лимит / истёкший токен: часто помогает свежий токен — обновляем и сразу повторяем этого же человека
        refreshedFor = r.id;
        log(`VK error ${res.code}${via} на ${r.id} ${r.name} — обновляю токен и повторяю.`);
        await refreshToken();
        hideAlert();
        prevId = prevBefore;
        i--;
        continue;
      } else if (res.status === "api_error" && res.code === 29 && retryMin > 0) {
        // лимит ВК и после обновления токена — ждём и повторяем этого же человека
        const at = new Date(Date.now() + retryMin * 60000);
        log(`Лимит ВК (error 29)${via} на ${r.id} ${r.name}. Повтор в ${at.toLocaleTimeString()}.`);
        const waited = await waitRetry(at);
        if (!waited) { keepCursor = true; break; } // нажали «Стоп»
        hideAlert();
        prevId = prevBefore;
        i--; // тот же пользователь ещё раз
        continue;
      } else if (res.status === "api_error") {
        const text = res.code === 29
          ? "ВК ограничил удаление друзей: error 29 «Rate limit reached». Друг НЕ удалён. Остановлено — продолжите позже (через несколько часов или на следующий день)."
          : `ВК вернул ошибку ${res.code} «${res.msg}». Друг НЕ удалён. Остановлено.`;
        showAlert(text);
        log(text + `${via} ${r.id} ${r.name}`);
        keepCursor = true;
        break;
      } else if (res.status === "captcha") {
        log("Капча. Введите её на открытой странице и нажмите «Старт» снова.");
        keepCursor = true; // этот пользователь не обработан — начнём с него
        break;
      } else {
        fails++;
        log(`[${i + 1}/${limit}] ошибка${via} ${r.id} ${r.domain} ${r.name}: ${res.msg}`);
        if (fails >= 3) { log("3 ошибки подряд — остановлено."); break; }
      }
      updateStats();
      await sleep(delay + Math.floor(Math.random() * 1001)); // пауза + случайные 0–1000 мс
    }

    if (prevId && !keepCursor) await store.set("cursor", prevId);
    setSearch("");
    chrome.runtime.sendMessage({ cmd: "keepAwake", on: false }).catch(() => {});
    running = false; setButtons(); updateStats();
    log(`Готово. Удалено за запуск: ${ok}.`);
  }

  // ---------- массовые операции через API: исходящие заявки и подписчики ----------
  // out: список из friends.getRequests(out=1), отмена friends.delete — снимает и заявку на рассмотрении
  //      («Отменить заявку»), и подписку после отклонения («Отписаться»)
  // subs: список из users.getFollowers, удаление friends.deleteSubscriber — как пункт «Удалить из подписчиков»
  const BULK = {
    out: {
      title: "Исходящие заявки", what: "исходящих заявок / подписок",
      list: (offset) => apiCall("friends.getRequests", { out: 1, count: 1000, offset }),
      act: (id) => apiCall("friends.delete", { user_id: id }),
      isDone: (res) => res.out_request_deleted || res.success,
      okText: "заявка отменена", noneText: "заявки уже нет", doneText: "отменено",
    },
    subs: {
      title: "Подписчики", what: "подписчиков",
      list: (offset) => apiCall("users.getFollowers", { count: 1000, offset }),
      act: (id) => apiCall("friends.deleteSubscriber", { subscriber_id: id }),
      isDone: (res) => res !== 0 && res !== false, // ответ без ошибки = удалён
      okText: "удалён из подписчиков", noneText: "уже не подписчик", doneText: "удалено",
    },
  };

  async function bulkCount(kind) {
    const r = await BULK[kind].list(0);
    return r.data?.response?.count ?? null;
  }

  async function runBulk(kind, maxCount) {
    if (running) return;
    const cfg = BULK[kind], u = ui[kind];
    log(`${cfg.title}: получаю список…`);
    const ids = [];
    for (let offset = 0; ; offset += 1000) {
      const r = await cfg.list(offset);
      if (r.error) return log(`${cfg.title}: не удалось получить список — ${r.error}`);
      if (r.data?.error) return showAlert(`${cfg.title}: ВК вернул ошибку ${r.data.error.error_code} «${r.data.error.error_msg}»`);
      const items = r.data?.response?.items || [];
      ids.push(...items);
      if (!items.length || ids.length >= (r.data.response.count || 0)) break;
      await sleep(400);
    }
    if (!ids.length) return log(`${cfg.title}: список пуст.`);
    const limit = Math.min(maxCount, ids.length);
    if (limit > 1 && !confirm(`${cfg.title}: обработать ${limit} ${cfg.what}?`)) return log(`${cfg.title}: не запущено.`);

    // имена — только для лога
    const names = new Map();
    for (let i = 0; i < limit; i += 500) {
      const r = await apiCall("users.get", { user_ids: ids.slice(i, Math.min(i + 500, limit)).join(",") });
      for (const u of r.data?.response || []) names.set(u.id, `${u.first_name} ${u.last_name}`.trim());
      await sleep(300);
    }

    running = true; setButtons();
    chrome.runtime.sendMessage({ cmd: "keepAwake", on: true }).catch(() => {});
    hideAlert();
    const delay = Math.max(1, Number(u.delay.value) || 1) * 1000;
    const jitter = Math.max(0, Number(u.jitter.value) || 0) * 1000;
    const retryMin = Math.max(0, Number(u.retry.value) || 0);
    let ok = 0, fails = 0, refreshedFor = null;
    log(`${cfg.title}: обрабатываю ${limit} из ${ids.length}.`);

    for (let i = 0; i < limit && running; i++) {
      const id = ids[i], who = `${id} ${names.get(id) || ""}`.trim();
      const r = await cfg.act(id);
      const err = r.data?.error;
      if (r.error) {
        fails++;
        log(`[${i + 1}/${limit}] ошибка ${who}: ${r.error}`);
        if (fails >= 3) { log("3 ошибки подряд — остановлено."); break; }
      } else if ((err?.error_code === 29 || err?.error_code === 5) && refreshedFor !== id) {
        // сначала пробуем со свежим токеном
        refreshedFor = id;
        log(`VK error ${err.error_code} на ${who} — обновляю токен и повторяю.`);
        await refreshToken();
        i--;
        continue;
      } else if (err?.error_code === 29 && retryMin > 0) {
        const at = new Date(Date.now() + retryMin * 60000);
        log(`Лимит ВК (error 29) на ${who}. Повтор в ${at.toLocaleTimeString()}.`);
        if (!await waitRetry(at)) break;
        hideAlert();
        i--; // эту же заявку ещё раз
        continue;
      } else if (err) {
        const text = err.error_code === 29
          ? `${cfg.title}: ВК ограничил действия, error 29 «Rate limit reached». Остановлено — продолжите позже.`
          : err.error_code === 14
            ? "ВК запросил капчу. Остановлено — подождите и запустите снова."
            : `ВК вернул ошибку ${err.error_code} «${err.error_msg}». Остановлено.`;
        showAlert(text);
        log(`${text} (${who})`);
        break;
      } else {
        fails = 0;
        if (cfg.isDone(r.data?.response ?? {})) { ok++; log(`[${i + 1}/${limit}] ${cfg.okText}: ${who}`); }
        else log(`[${i + 1}/${limit}] ${cfg.noneText}: ${who}`);
      }
      if (i + 1 < limit && running) await sleep(delay + Math.floor(Math.random() * (jitter + 1)));
    }

    chrome.runtime.sendMessage({ cmd: "keepAwake", on: false }).catch(() => {});
    running = false; setButtons();
    log(`${cfg.title}: готово, ${cfg.doneText} за запуск ${ok}.`);
    u.stats.textContent = `${cfg.doneText[0].toUpperCase() + cfg.doneText.slice(1)} за запуск: ${ok}. Осталось примерно: ${ids.length - ok}.`;
  }

  // разметка вкладки массовой операции (одинаковая для заявок и подписчиков)
  function bulkTabHtml(kind, intro, actLabel) {
    return `
      <div class="vkfc-page" data-page="${kind}" style="display:none">
      <label style="color:#000">${intro}</label>
      <label>Пауза между действиями, сек</label><input type="number" data-k="delay" value="2" min="1">
      <label>Случайная добавка к паузе, сек (0 — без неё)</label><input type="number" data-k="jitter" value="1" min="0">
      <label>Автоповтор при лимите ВК (error 29), мин — 0 выключает</label><input type="number" data-k="retry" value="5" min="0">
      <label>Сколько обработать за запуск (пусто — все)</label><input type="number" data-k="max" min="1" placeholder="все">
      <div data-k="stats" style="margin-top:8px;color:#626d7a"></div>
      <button data-k="test" class="sec">Тест: 1</button><button data-k="all">${actLabel}</button><button data-k="stop" class="sec">Стоп</button>
      <button data-k="count" class="sec">Сколько?</button>
      </div>`;
  }

  function bindBulkTab(kind, box) {
    const page = $(`.vkfc-page[data-page="${kind}"]`, box);
    const u = {};
    for (const el of $$("[data-k]", page)) u[el.dataset.k] = el;
    ui[kind] = u;
    // настройки запоминаются отдельно для каждой вкладки
    for (const k of ["delay", "jitter", "retry", "max"]) {
      const key = `${kind}_${k}`;
      u[k].onchange = () => store.set(key, u[k].value);
      store.get(key).then((v) => { if (v !== undefined && v !== null) u[k].value = v; });
    }
    u.test.onclick = () => runBulk(kind, 1);
    u.all.onclick = () => runBulk(kind, Number(u.max.value) > 0 ? Number(u.max.value) : Infinity);
    u.stop.onclick = () => { running = false; log("Остановка после текущего…"); };
    u.count.onclick = async () => {
      const n = await bulkCount(kind);
      u.stats.textContent = n == null ? "Не удалось узнать — обновите страницу" : `${BULK[kind].title}: ${n}`;
    };
  }

  // ---------- панель ----------
  // ожидание до момента at с обратным отсчётом; false — если нажали «Стоп»
  async function waitRetry(at) {
    while (Date.now() < at.getTime()) {
      if (!running) return false;
      const s = Math.ceil((at.getTime() - Date.now()) / 1000);
      showAlert(`Лимит ВК (error 29). Автоповтор через ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")} (в ${at.toLocaleTimeString()}). «Стоп» — отменить.`, true);
      await sleep(1000);
    }
    return running;
  }

  // свой профиль, музыка, видео, сообщения, лента
  function randomPage() {
    const own = [...document.querySelectorAll('[data-testid="leftmenuitem"] a[href], [data-testid="leftmenu"] a[href]')]
      .find((a) => /Профиль|Моя страница/i.test(a.textContent));
    const pages = [
      { name: "Профиль", url: own ? new URL(own.getAttribute("href"), location.origin).href : `${location.origin}/feed` },
      { name: "Музыка", url: `${location.origin}/audio` },
      { name: "Видео", url: `${location.origin}/video` },
      { name: "Сообщения", url: `${location.origin}/im` },
      { name: "Лента", url: `${location.origin}/feed` },
    ];
    return pages[Math.floor(Math.random() * pages.length)];
  }

  function hideAlert() {
    const el = document.getElementById("vkfc-alert");
    if (el) el.style.display = "none";
  }

  function showAlert(t) {
    const el = document.getElementById("vkfc-alert");
    if (!el) return;
    el.textContent = `${new Date().toLocaleTimeString()} ${t}`;
    el.style.display = "";
  }

  function log(t) {
    if (!ui.log) return;
    ui.log.textContent = `${new Date().toLocaleTimeString()} ${t}\n` + ui.log.textContent;
  }

  async function updateStats() {
    const done = (await store.get("done")) || {};
    const n = Object.values(done).filter((d) => d.status === "deleted").length;
    const [logName, rowsName] = await Promise.all([store.get("logName"), store.get("rowsName")]);
    let line = `Лог: ${logName || "текущий"} (${Object.keys(done).length} записей, удалено ${n})`;
    line += `\nВыгрузка: ${rows.length ? `${rowsName || "загружена"} (${rows.length})` : "не загружена"}`;
    if (rows.length) {
      const { q, reached, all } = await buildQueue();
      line += ` · в очереди: ${q.length}${all ? " (все — граница не указана)" : reached ? "" : " (граница не найдена)"}`;
    }
    ui.stats.textContent = line;
  }

  function setButtons() {
    ui.start.disabled = running; ui.test.disabled = running; ui.stopBtn.disabled = !running;
    for (const k of Object.keys(BULK)) {
      if (!ui[k]) continue;
      ui[k].test.disabled = running; ui[k].all.disabled = running; ui[k].stop.disabled = !running;
    }
  }

  async function importLog(text, fileName) {
    const done = (await store.get("done")) || {};
    let added = 0;
    for (const line of text.replace(/^\ufeff/, "").split(/\r?\n/)) {
      const m = line.match(/^\s*(\d+)\s*,/);
      if (!m) continue;
      const id = Number(m[1]);
      const status = (line.match(/,(deleted|not_friend|skipped|not_found),/) || [])[1] || "deleted";
      if (status === "not_found") continue; // таких стоит проверить заново
      const name = (line.split(",")[1] || "").replace(/^"|"$/g, "");
      const rec = { name, status, at: (line.match(/(\d{4}-\d{2}-\d{2}T[^,\s]*)/) || [])[1] || "" };
      const merged = done[id] ? better(done[id], rec) : rec;
      if (merged !== done[id]) { done[id] = merged; added++; }
    }
    await store.set("done", done);
    await store.set("logName", fileName);
    return added;
  }

  async function downloadLog() {
    const done = (await store.get("done")) || {};
    const csv = "id,name,status,at\n" + Object.entries(done)
      .map(([id, d]) => `${id},"${(d.name || "").replace(/"/g, '""')}",${d.status},${d.at}`).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob(["﻿" + csv], { type: "text/csv" }));
    a.download = "vk_deleted.csv";
    a.click();
  }

  function buildPanel() {
    const box = document.createElement("div");
    box.id = "vkfc-panel";
    box.innerHTML = `
      <style>
        #vkfc-panel{position:fixed;right:16px;bottom:16px;z-index:999999;width:320px;background:#fff;
          border:1px solid #d3d9de;border-radius:10px;box-shadow:0 4px 20px rgba(0,0,0,.15);
          font:13px/1.4 -apple-system,Segoe UI,Arial,sans-serif;color:#000;padding:12px}
        #vkfc-panel b{font-size:14px}
        #vkfc-panel label{display:block;margin-top:8px;color:#626d7a}
        #vkfc-panel input[type=text],#vkfc-panel input[type=number]{width:100%;box-sizing:border-box;padding:5px;border:1px solid #d3d9de;border-radius:6px}
        #vkfc-panel button{margin:8px 4px 0 0;padding:6px 10px;border:0;border-radius:6px;background:#2688eb;color:#fff;cursor:pointer}
        #vkfc-panel button.sec{background:#edf0f3;color:#2688eb}
        #vkfc-panel button:disabled{opacity:.5;cursor:default}
        #vkfc-log{height:140px;overflow:auto;white-space:pre-wrap;background:#f7f8fa;border-radius:6px;padding:6px;margin-top:8px;font-size:11px}
        #vkfc-panel .vkfc-tabs{display:flex;gap:4px;margin-top:8px;border-bottom:1px solid #e7e8ec}
        #vkfc-panel .vkfc-tabs button{margin:0;border-radius:6px 6px 0 0;background:transparent;color:#626d7a;padding:6px 8px}
        #vkfc-panel .vkfc-tabs button.on{background:#edf0f3;color:#000;font-weight:600}
        #vkfc-panel .vkfc-page{max-height:60vh;overflow:auto}
      </style>
      <b>VK Friends Cleaner</b>
      <div class="vkfc-tabs"><button data-tab="friends" class="on">Друзья</button><button data-tab="out">Исходящие заявки</button><button data-tab="subs">Подписчики</button></div>
      <div class="vkfc-page" data-page="friends">
      <label>Файл выгрузки (JSON) — запоминается, повторно выбирать не нужно</label><input type="file" id="vkfc-file" accept=".json,.txt,.html">
      <label>Остановиться на id (он и более ранние останутся; пусто — удалить всех)</label><input type="text" id="vkfc-stop">
      <label>Пауза между удалениями, сек</label><input type="number" id="vkfc-delay" value="1" min="1">
      <label>Автоповтор при лимите ВК (error 29), мин — 0 выключает</label><input type="number" id="vkfc-retry" value="5" min="0">
      <label style="color:#000"><input type="checkbox" id="vkfc-human" checked> Обычная активность: каждые <input type="number" id="vkfc-human-n" value="3" min="1" style="width:48px;display:inline-block"> удаления открывать профиль / музыку / видео / сообщения</label>
      <label style="color:#000"><input type="checkbox" id="vkfc-usesearch"> Сначала искать в списке друзей (иначе сразу страница профиля)</label>
      <label style="color:#000"><input type="checkbox" id="vkfc-noimages" checked> Не загружать картинки и видео на страницах профилей</label>
      <label style="color:#000"><input type="checkbox" id="vkfc-apimode" checked> Быстрое удаление без открытия страниц (после первого удаления через страницу)</label>
      <label style="color:#000"><input type="checkbox" id="vkfc-dropsubs" checked> Также удалять из подписчиков (после удаления из друзей или если уже был подписчиком)</label>
      <div id="vkfc-stats" style="margin-top:8px;color:#626d7a;white-space:pre-line"></div>
      <button id="vkfc-test">Тест: 1</button><button id="vkfc-start">Старт</button><button id="vkfc-stopbtn" class="sec">Стоп</button>
      <button id="vkfc-dl" class="sec">Лог CSV</button>
      <button id="vkfc-export" class="sec">Сделать выгрузку</button>
      <label>Добавить записи из другого лога (CSV) — текущий лог сохраняется</label><input type="file" id="vkfc-logfile" accept=".csv,.txt">
      </div>
      ${bulkTabHtml("out", "Отмена исходящих заявок: «Отменить заявку» и «Отписаться» (если заявку отклонили и вы остались подписчиком).", "Отменить")}
      ${bulkTabHtml("subs", "Удаление всех подписчиков — как пункт «Удалить из подписчиков» на странице профиля. Друзей не затрагивает.", "Удалить подписчиков")}
      <div id="vkfc-alert" style="display:none;margin-top:8px;padding:8px;border-radius:6px;background:#ffe9e9;color:#c00;font-weight:600"></div>
      <div id="vkfc-log"></div>`;
    document.body.appendChild(box);

    ui = {
      file: $("#vkfc-file", box), stop: $("#vkfc-stop", box), delay: $("#vkfc-delay", box), retry: $("#vkfc-retry", box), human: $("#vkfc-human", box), humanN: $("#vkfc-human-n", box), useSearch: $("#vkfc-usesearch", box), noImages: $("#vkfc-noimages", box), apiMode: $("#vkfc-apimode", box), dropSubs: $("#vkfc-dropsubs", box),
      stats: $("#vkfc-stats", box), log: $("#vkfc-log", box),
      test: $("#vkfc-test", box), start: $("#vkfc-start", box), stopBtn: $("#vkfc-stopbtn", box),
    };
    for (const k of Object.keys(BULK)) bindBulkTab(k, box);

    // вкладки; на странице исходящих заявок / подписчиков сразу открываем нужную
    const showTab = (name) => {
      for (const b of $$(".vkfc-tabs button", box)) b.classList.toggle("on", b.dataset.tab === name);
      for (const p of $$(".vkfc-page", box)) p.style.display = p.dataset.page === name ? "" : "none";
      store.set("tab", name);
    };
    for (const b of $$(".vkfc-tabs button", box)) b.onclick = () => showTab(b.dataset.tab);
    store.get("tab").then((t) => showTab(
      /out_requests/.test(location.search) ? "out" : /section=requests|followers|subscribers/.test(location.search) ? "subs" : t || "friends"));

    ui.file.onchange = async (e) => {
      try {
        rows = parseExport(await e.target.files[0].text());
        await store.set("cursor", null); // новая выгрузка — позиция с начала
        await store.set("rows", rows);
        await store.set("rowsName", e.target.files[0].name);
        log(`Загружено из файла: ${rows.length}`);
      } catch (err) { log("Не удалось прочитать файл: " + err.message); }
      updateStats();
    };
    ui.stop.onchange = () => { store.set("stopAt", ui.stop.value); updateStats(); };
    ui.useSearch.onchange = () => store.set("useSearch", ui.useSearch.checked);
    ui.retry.onchange = () => store.set("retryMin", ui.retry.value);
    ui.human.onchange = () => store.set("human", ui.human.checked);
    ui.humanN.onchange = () => store.set("humanN", ui.humanN.value);
    store.get("human").then((v) => { ui.human.checked = v !== false; });
    store.get("humanN").then((v) => { if (v) ui.humanN.value = v; });
    store.get("retryMin").then((v) => { if (v !== undefined && v !== null && v !== "") ui.retry.value = v; });
    ui.noImages.onchange = () => store.set("noImages", ui.noImages.checked);
    ui.apiMode.onchange = () => store.set("apiMode", ui.apiMode.checked);
    store.get("apiMode").then((v) => { ui.apiMode.checked = v !== false; });
    ui.dropSubs.onchange = () => store.set("dropSubs", ui.dropSubs.checked);
    store.get("dropSubs").then((v) => { ui.dropSubs.checked = v !== false; }); // по умолчанию включено
    store.get("noImages").then((v) => { ui.noImages.checked = v !== false; }); // по умолчанию включено
    store.get("useSearch").then((v) => { ui.useSearch.checked = v === true; }); // по умолчанию выключено
    ui.test.onclick = () => run(1);
    ui.start.onclick = () => run(1000);
    ui.stopBtn.onclick = () => { running = false; log("Остановка после текущего…"); };
    $("#vkfc-dl", box).onclick = downloadLog;
    $("#vkfc-export", box).onclick = async (e) => {
      if (running) return log("Сначала остановите удаление.");
      e.target.disabled = true;
      try { await makeExport(); } finally { e.target.disabled = false; }
    };
    $("#vkfc-logfile", box).onchange = async (e) => {
      try {
        const f = e.target.files[0];
        const n = await importLog(await f.text(), f.name);
        log(`Лог ${f.name} объединён с текущим: добавлено/обновлено ${n} записей.`);
      } catch (err) { log("Не удалось прочитать лог: " + err.message); }
      updateStats();
    };

    (async () => {
      const backup = await store.get("done_backup");
      if (backup && Object.keys(backup).length) {
        const done = (await store.get("done")) || {};
        let restored = 0;
        for (const [id, rec] of Object.entries(backup)) {
          const m = done[id] ? better(done[id], rec) : rec;
          if (m !== done[id]) { done[id] = m; restored++; }
        }
        await store.set("done", done);
        await store.set("done_backup", null);
        if (restored) log(`Восстановлено записей лога после версии 1.7: ${restored}.`);
        updateStats();
      }
    })();

    Promise.all([store.get("rows"), store.get("stopAt")]).then(([r, s]) => {
      if (r) rows = r;
      if (s) ui.stop.value = s;
      setButtons(); updateStats();
    });
  }

  // панель только на странице друзей (VK — SPA, следим за адресом)
  setInterval(() => {
    const onFriends = location.pathname.startsWith("/friends");
    const panel = document.getElementById("vkfc-panel");
    if (onFriends && !panel) buildPanel();
    if (panel) panel.style.display = onFriends ? "" : "none";
  }, 1000);
})();
