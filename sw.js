/* guard-schedule service worker: offline copy of extended.html with validated, atomic updates. */
"use strict";
const VERSION = "2026-12-13.1";
const CACHE = "guard-schedule-" + VERSION;
const PAGE = "extended.html";
const CORE = [PAGE, "manifest.webmanifest", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png"];
const NET_TIMEOUT_MS = 4000;        /* page: fall back to the saved copy after this */
const FETCH_ABORT_MS = 20000;       /* any network fetch is aborted after this */
const FALLBACK_ABORT_MS = 8000;     /* last-chance raw fetch when no saved copy exists yet */
const abs = (p) => new URL(p, self.registration.scope).href;

/* A copy is accepted only if it is a real, complete schedule page (never an error or captive-portal page). */
async function isValid(url, res) {
  if (!res || !res.ok || res.status !== 200 || (res.type !== "basic" && res.type !== "default")) return false;
  if (!url.endsWith(PAGE)) return true;
  const ct = res.headers.get("content-type") || "";
  if (!ct.includes("text/html")) return false;
  const text = await res.text();
  return text.includes('name="guard-pwa"') && text.includes('id="extendedSheets"') && /<\/html>\s*$/.test(text);
}
/* Every network request in this worker is bounded: no request can hang a page. */
async function fetchBounded(url, init, ms) {
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), ms || FETCH_ABORT_MS);
  try {
    const net = await fetch(url, Object.assign({}, init, { signal: ctl.signal }));
    const body = await net.arrayBuffer();
    return new Response(body, { status: net.status, statusText: net.statusText, headers: net.headers });
  } finally { clearTimeout(t); }
}
async function fetchValid(url) {
  /* The whole download (headers AND body) must finish within FETCH_ABORT_MS, then it is validated from memory. */
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), FETCH_ABORT_MS);
  let res;
  try {
    const net = await fetch(url, { cache: "no-store", signal: ctl.signal });
    if (net.type !== "basic" && net.type !== "default") throw new Error("unexpected response type " + net.type);
    const body = await net.arrayBuffer();
    res = new Response(body, { status: net.status, statusText: net.statusText, headers: net.headers });
  } finally { clearTimeout(t); }
  if (!(await isValid(url, res.clone()))) throw new Error("invalid response for " + url);
  return res;
}
async function digest(res) {
  const buf = await res.clone().arrayBuffer();
  const h = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(h)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    const fresh = [];
    for (const p of CORE) fresh.push([abs(p), await fetchValid(abs(p))]);   // all or nothing
    const cache = await caches.open(CACHE);
    for (const [u, r] of fresh) await cache.put(u, r);
    await self.skipWaiting();
  })());
});
self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const old = (await caches.keys()).filter((k) => k.startsWith("guard-schedule-") && k !== CACHE);
    for (const k of old) await caches.delete(k);
    await self.clients.claim();
    if (old.length) await notifyAll({ type: "guard-update-ready", version: VERSION });   /* a newer version replaced an older one */
  })());
});

async function notifyAll(msg) {
  for (const c of await self.clients.matchAll({ type: "window" })) c.postMessage(msg);
}
/* Fetch a fresh page; replace the cached copy only if it is valid. Returns {res, changed}. */
/* Serialized: one refresh at a time, so an older response can never overwrite a newer one. */
let refreshChain = Promise.resolve();
function refreshPage() {
  const run = refreshChain.then(refreshPageNow, refreshPageNow);
  refreshChain = run.catch(() => {});
  return run;
}
async function refreshPageNow() {
  const key = abs(PAGE), cache = await caches.open(CACHE);
  const old = await cache.match(key);
  const res = await fetchValid(key);
  const changed = !old || (await digest(old)) !== (await digest(res));
  if (changed) await cache.put(key, res.clone());
  return { res, changed, hadOld: !!old };
}
async function handlePage(net) {
  const cache = await caches.open(CACHE), cached = await cache.match(abs(PAGE));
  if (!cached) {
    try { return (await net).res; }
    catch (e) { return fetchBounded(abs(PAGE), { cache: "no-store" }, FALLBACK_ABORT_MS).catch(() => new Response("", { status: 504, statusText: "offline" })); }
  }
  let timer;
  const timeout = new Promise((_, rej) => { timer = setTimeout(() => rej(new Error("timeout")), NET_TIMEOUT_MS); });
  try {
    const r = await Promise.race([net, timeout]);
    clearTimeout(timer);
    return r.res;
  } catch (e) {
    clearTimeout(timer);
    net.then((r) => { if (r.changed && r.hadOld) notifyAll({ type: "guard-update-ready", version: VERSION }); }).catch(() => {});
    return cached;   // offline, slow or invalid network copy: serve the last good copy
  }
}

/* Core assets: cache first; a missing entry is re-fetched (bounded), validated and saved again (self-healing). */
async function serveCore(rel) {
  const key = abs(rel), hit = await caches.match(key);
  if (hit) return hit;
  try {
    const res = await fetchValid(key);
    await (await caches.open(CACHE)).put(key, res.clone());
    return res;
  } catch (e) { return new Response("", { status: 504, statusText: "offline" }); }
}
/* Make sure every core asset is present. Runs beside the page response (never blocks it), one run at a time. */
let healing = null;
function healCore() {
  if (!healing) healing = healCoreNow().catch(() => {}).finally(() => { healing = null; });
  return healing;
}
async function healCoreNow() {
  const cache = await caches.open(CACHE);
  for (const p of CORE) if (p !== PAGE && !(await cache.match(abs(p)))) { try { await cache.put(abs(p), await fetchValid(abs(p))); } catch (e) {} }
}
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url), scope = new URL(self.registration.scope);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const rel = url.pathname.slice(scope.pathname.length);
  if (rel === PAGE) {
    const net = refreshPage();
    event.waitUntil(net.catch(() => {}));
    event.respondWith(handlePage(net));
    event.waitUntil(healCore());
    return;
  }
  if (CORE.includes(rel)) {
    event.respondWith(serveCore(rel));
  }
});

self.addEventListener("message", (event) => {
  const d = event.data || {};
  if (d.type === "guard-check-update") {
    event.waitUntil(healCore());
    event.waitUntil(refreshPage()
      .then((r) => { if (r.changed && r.hadOld) notifyAll({ type: "guard-update-ready", version: VERSION }); })
      .catch(() => {}));
  } else if (d.type === "guard-version" && event.source) {
    event.source.postMessage({ type: "guard-version", version: VERSION });
  }
});
