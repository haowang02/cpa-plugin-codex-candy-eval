"use strict";

const KEY_STORE = "cpa-codex-candy-eval.key";
const VIEW_STORE = "cpa-codex-candy-eval.view.v1.";

function preference(name, fallback) {
  try {
    const value = JSON.parse(localStorage.getItem(VIEW_STORE + name));
    return value !== null && typeof value === typeof fallback ? value : fallback;
  } catch (_) {
    return fallback;
  }
}

function savePreference(name, value) {
  try { localStorage.setItem(VIEW_STORE + name, JSON.stringify(value)); } catch (_) {}
}

// CPAMC and CPAMP share the v2 prefix but use different host-based keys.
function panelValue(name) {
  try {
    const raw = localStorage.getItem(name);
    const prefix = /^enc::v([12])::/.exec(raw);
    if (!prefix) return JSON.parse(raw);
    const scopes = {
      1: [location.host + "|" + navigator.userAgent],
      2: [location.host, "v2|" + location.host],
    }[prefix[1]];
    const bytes = Uint8Array.from(atob(raw.slice(prefix[0].length)), (c) => c.charCodeAt(0));
    for (const scope of scopes) {
      const secret = new TextEncoder().encode("cli-proxy-api-webui::secure-storage|" + scope);
      const decoded = bytes.map((byte, i) => byte ^ secret[i % secret.length]);
      try {
        return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(decoded));
      } catch (_) {}
    }
  } catch (_) {}
  return null;
}

function cpampHost() {
  try {
    const host = window.parent !== window ? window.parent.__CPAMP_PLUGIN_HOST__ : null;
    return host?.version === 1 && typeof host.getBridgeContext === "function" && typeof host.request === "function" ? host : null;
  } catch (_) {
    return null;
  }
}

function cpampBridge() {
  const host = cpampHost();
  if (!host) return null;
  try {
    const context = host.getBridgeContext(window);
    return context?.pluginRouteBase ? { host, context } : null;
  } catch (_) {
    return null;
  }
}

// OMC projects location.pathname onto CPA paths; href keeps the host mount.
const isOMCHost = () => new URL(location.href).pathname.includes("/api/v1/plugin-host/");

async function hostRequest(path, { method = "GET", body, signal, requestKey } = {}) {
  const bridge = cpampBridge();
  if (bridge) {
    const req = { target: "route", method, path, timeoutMs: 30000 };
    if (signal) req.signal = signal;
    if (body !== undefined) {
      req.headers = { "Content-Type": "application/json" };
      req.body = JSON.stringify(body);
    }
    let resp = await bridge.host.request(window, req);
    if (method === "GET" && resp.status === 409 && ["plugin_generation_mismatch", "runtime_changed"].includes(resp.errorCode) && typeof bridge.host.refreshBridge === "function") {
      const options = bridge.context.runtimeGeneration != null ? { observedGeneration: bridge.context.runtimeGeneration } : undefined;
      const refreshed = await bridge.host.refreshBridge(window, options);
      signal?.throwIfAborted();
      if (refreshed?.status === "updated" && refreshed.bridge?.pluginRouteBase) {
        resp = await bridge.host.request(window, req);
      }
    }
    return { ok: resp.ok, status: resp.status, text: resp.body || "" };
  }
  if (requestKey === null && !isOMCHost()) {
    throw Object.assign(new Error("Bridge unavailable"), { code: "unauthorized_caller" });
  }
  const timeout = AbortSignal.timeout(30000);
  const init = { method, cache: "no-store", signal: signal ? AbortSignal.any([signal, timeout]) : timeout, headers: {} };
  if (requestKey !== null) init.headers.Authorization = "Bearer " + requestKey;
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  const resp = await fetch(path, init);
  return { ok: resp.ok, status: resp.status, text: await resp.text() };
}

// null uses the host session or bridge; an empty string requires a management key.
function initialKey() {
  if (cpampBridge() || isOMCHost()) return null;
  const saved = panelValue("cli-proxy-auth")?.state?.managementKey;
  if (typeof saved === "string" && saved.trim()) return saved.trim();
  try { return sessionStorage.getItem(KEY_STORE) || ""; } catch (_) { return ""; }
}

function followPanelTheme() {
  const root = document.documentElement;
  const ancestors = [];
  let frame = window;
  try {
    while (frame.parent !== frame) {
      frame = frame.parent;
      ancestors.push(frame.document.documentElement);
    }
  } catch (_) {} // Cross-origin embedding keeps the local theme fallback.
  const media = matchMedia("(prefers-color-scheme: dark)");
  const tokens = ["bg", "surface", "elevated", "fg", "fg-2", "muted", "meta", "border", "hover", "accent",
    "success", "warn", "danger", "font-ui", "font-mono", "radius-surface", "shadow-float"];
  const sync = () => {
    const omc = ancestors.find((element) => {
      const style = element.ownerDocument.defaultView.getComputedStyle(element);
      return ["light", "dark"].includes(element.dataset.themeMode) && style.getPropertyValue("--fg").trim() && style.getPropertyValue("--font-ui").trim();
    });
    const themed = ancestors.find((element) => ["light", "white", "dark"].includes(element.dataset.theme));
    const theme = omc?.dataset.themeMode || themed?.dataset.theme || panelValue("cli-proxy-theme")?.state?.theme;
    root.dataset.host = omc ? "omc" : root.hasAttribute("data-cpamp-plugin-host") ? "cpamp" : "cpamc";
    root.dataset.theme = ["light", "white", "dark"].includes(theme) ? theme : media.matches ? "dark" : "white";
    const style = omc?.ownerDocument.defaultView.getComputedStyle(omc);
    for (const token of tokens) {
      const value = style?.getPropertyValue("--" + token).trim();
      if (value) root.style.setProperty("--omc-" + token, value);
      else root.style.removeProperty("--omc-" + token);
    }
    omc?.ownerDocument.fonts?.forEach((face) => document.fonts.add(face));
  };
  const observer = new MutationObserver(sync);
  for (const ancestor of ancestors) observer.observe(ancestor, { attributes: true, attributeFilter: ["data-theme", "data-theme-mode", "style", "class"] });
  observer.observe(root, { attributes: true, attributeFilter: ["data-cpamp-plugin-host"] });
  addEventListener("storage", sync);
  media.addEventListener("change", sync);
  sync();
}
