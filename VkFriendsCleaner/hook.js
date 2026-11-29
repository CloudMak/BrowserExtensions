// Работает в контексте страницы VK (world: MAIN).
// Следит за ответами VK API, которые делает сам сайт, и сообщает плагину об ошибках
// (например, error 29 «Rate limit reached» у friends.delete), которых в интерфейсе не видно.
(() => {
  if (window.__vkfcHook) return;
  window.__vkfcHook = true;

  const methodOf = (url) => {
    const m = String(url || "").match(/\/method\/([\w.]+)/);
    return m ? m[1] : null;
  };

  // ищем ошибки на любом уровне ответа (в т.ч. внутри batch.call / execute)
  const collect = (node, out, depth = 0) => {
    if (!node || typeof node !== "object" || depth > 6) return;
    if (typeof node.error_code === "number") { out.push(node); return; }
    for (const v of Array.isArray(node) ? node : Object.values(node)) collect(v, out, depth + 1);
  };

  const report = (urlMethod, body) => {
    try {
      const data = typeof body === "string" ? JSON.parse(body) : body;
      const errs = [];
      collect(data, errs);
      // успешное удаление — сообщаем отдельно, чтобы не ждать перепроверки по странице
      if (!errs.length && urlMethod === "friends.delete" && data && data.response) {
        window.postMessage({ source: "vkfc-hook", type: "api_ok", method: urlMethod, response: data.response, at: Date.now() }, "*");
      }
      for (const err of errs) {
        const p = (err.request_params || []).find((x) => x.key === "method");
        window.postMessage({
          source: "vkfc-hook", type: "api_error", method: p ? p.value : urlMethod,
          code: err.error_code, msg: err.error_msg, at: Date.now(),
        }, "*");
      }
    } catch { /* не JSON — пропускаем */ }
  };

  // --- шаблон запроса friends.delete, который отправил сам сайт (токен остаётся внутри браузера) ---
  const bodyToString = (b) => {
    if (b == null) return "";
    if (typeof b === "string") return b;
    if (b instanceof URLSearchParams) return b.toString();
    if (b instanceof FormData) {
      const p = new URLSearchParams();
      for (const [k, v] of b) if (typeof v === "string") p.append(k, v);
      return p.toString();
    }
    return null;
  };
  const captureTemplate = (url, init) => {
    const body = bodyToString(init && init.body);
    if (body == null) return;
    const headers = {};
    try { new Headers((init && init.headers) || {}).forEach((v, k) => { headers[k] = v; }); } catch {}
    window.postMessage({ source: "vkfc-hook", type: "tpl",
      tpl: { url: String(url), method: (init && init.method) || "POST", headers,
             credentials: (init && init.credentials) || "include", body } }, location.origin);
  };

  const origFetch = window.fetch;
  let base = null; // { origin, v, client_id, token, headers, credentials }

  const captureBase = (url, init) => {
    try {
      const body = bodyToString(init && init.body);
      if (!body) return;
      const token = new URLSearchParams(body).get("access_token");
      if (!token) return;
      const u = new URL(url, location.href);
      const headers = {};
      try { new Headers((init && init.headers) || {}).forEach((v, k) => { headers[k] = v; }); } catch {}
      base = { origin: u.origin, v: u.searchParams.get("v") || "5.199", client_id: u.searchParams.get("client_id"),
               token, headers, credentials: (init && init.credentials) || "include" };
    } catch {}
  };

  // --- токен: сайт держит актуальный в localStorage («<client_id>:web_token:login:auth») и обновляет его
  // при загрузке любой своей страницы. Токен живёт недолго — берём оттуда свежий, если наш устарел. ---
  const storedToken = () => {
    try {
      const keys = Object.keys(localStorage).filter((k) => /^\d+:web_token:login:auth$/.test(k));
      const own = base && base.client_id && keys.find((k) => k.startsWith(base.client_id + ":"));
      for (const k of own ? [own] : keys) {
        const v = JSON.parse(localStorage.getItem(k) || "null");
        if (v && v.access_token && (!v.expires || v.expires * 1000 > Date.now() + 30000)) return v.access_token;
      }
    } catch {}
    return null;
  };
  // true — токен сменился на более свежий
  const syncToken = () => {
    const t = storedToken();
    if (base && t && t !== base.token) { base.token = t; return true; }
    return false;
  };

  const callApi = async (method, params) => {
    const u = new URL(`${base.origin}/method/${method}`);
    u.searchParams.set("v", base.v);
    if (base.client_id) u.searchParams.set("client_id", base.client_id);
    const p = new URLSearchParams();
    for (const [k, v] of Object.entries(params || {})) p.set(k, String(v));
    p.set("access_token", base.token);
    const headers = { ...base.headers };
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type"))
      headers["content-type"] = "application/x-www-form-urlencoded";
    const res = await origFetch(u.toString(), { method: "POST", headers, credentials: base.credentials, body: p.toString() });
    return res.json();
  };

  // произвольный метод VK API от имени клиента сайта
  window.addEventListener("message", async (e) => {
    const d = e.data;
    if (e.source !== window || !d || d.source !== "vkfc-cs" || d.type !== "api_call") return;
    const reply = (x) => window.postMessage({ source: "vkfc-hook", type: "api_call_result", reqId: d.reqId, ...x }, location.origin);
    if (!base) return reply({ error: "нет данных сайта — обновите страницу и подождите пару секунд" });
    try {
      syncToken();
      let data = await callApi(d.method, d.params);
      // error 5 «access_token has expired»: если сайт уже получил новый токен — повторяем с ним
      if (data && data.error && data.error.error_code === 5 && syncToken()) data = await callApi(d.method, d.params);
      reply({ data });
    } catch (err) {
      reply({ error: String(err && err.message || err) });
    }
  });

  // плагин просит подхватить свежий токен (после того как вкладка ВК его обновила)
  window.addEventListener("message", (e) => {
    const d = e.data;
    if (e.source !== window || !d || d.source !== "vkfc-cs" || d.type !== "sync_token") return;
    const changed = syncToken();
    window.postMessage({ source: "vkfc-hook", type: "sync_token_result", reqId: d.reqId, changed, has: !!storedToken() }, location.origin);
  });

  // выполнение friends.delete по шаблону для другого user_id
  window.addEventListener("message", async (e) => {
    const d = e.data;
    if (e.source !== window || !d || d.source !== "vkfc-cs" || d.type !== "api_delete") return;
    const reply = (x) => window.postMessage({ source: "vkfc-hook", type: "api_delete_result", reqId: d.reqId, ...x }, location.origin);
    try {
      const t = d.tpl;
      const u = new URL(t.url, location.href);
      const p = new URLSearchParams(t.body);
      if (u.searchParams.has("user_id")) u.searchParams.set("user_id", String(d.id));
      if (p.has("user_id") || !u.searchParams.has("user_id")) p.set("user_id", String(d.id));
      // токен в шаблоне со временем истекает — подставляем актуальный
      syncToken();
      if (base && base.token && p.has("access_token")) p.set("access_token", base.token);
      const headers = { ...t.headers };
      if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type"))
        headers["content-type"] = "application/x-www-form-urlencoded";
      const res = await origFetch(u.toString(), { method: t.method, headers, credentials: t.credentials,
                                                  body: t.method === "GET" ? undefined : p.toString() });
      reply({ data: await res.json() });
    } catch (err) {
      reply({ error: String(err && err.message || err) });
    }
  });

  window.fetch = async function (input, init) {
    const url = input instanceof Request ? input.url : String(input);
    if (methodOf(url) === "friends.delete" && !(input instanceof Request)) captureTemplate(url, init);
    if (methodOf(url) && !(input instanceof Request)) captureBase(url, init);
    const res = await origFetch.apply(this, arguments);
    const method = methodOf(url);
    if (method) res.clone().text().then((t) => report(method, t)).catch(() => {});
    return res;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, url) {
    this.__vkfcMethod = methodOf(url);
    return origOpen.apply(this, arguments);
  };
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    if (this.__vkfcMethod) {
      this.addEventListener("load", () => {
        try { report(this.__vkfcMethod, this.responseType === "json" ? this.response : this.responseText); } catch {}
      });
    }
    return origSend.apply(this, arguments);
  };
})();
