"use strict";
const CACHE = "remy-ipad-werkplek-shell-v98";
const PREFIX = "remy-ipad-werkplek-shell-";
const ASSETS = ["./", "./index.html", "./style.css", "./model.js", "./store.js", "./config.js", "./app.js", "./pdf.js", "./drive.js", "./connections.js", "./ai.js", "./werkhub.js", "./sync.js", "./library.js", "./dictate.js", "./agenda.js", "./slim.js", "./nu.js", "./ontleed.js", "./notitieblad.js", "./zoek.js", "./dag.js", "./plan.js", "./info.js", "./week.js", "./bijlagen.js", "./vraag.js", "./thuis.js", "./woord.js", "./werkbeschrijvingen.js", "./kluis.js", "./meetdata.js", "./lock.js", "./seizoen.js", "./manifest.json", "./icon.svg",
  "./vendor/package/legacy/build/pdf.mjs", "./vendor/package/legacy/build/pdf.worker.mjs"];
const allowed = new Set(ASSETS.map(path => new URL(path, self.registration.scope).href));

self.addEventListener("install", event => {
  event.waitUntil(self.skipWaiting());
});
self.addEventListener("activate", event => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter(key => key.startsWith(PREFIX) && key !== CACHE).map(key => caches.delete(key)));
    let failure = "";
    try {
      const cache = await caches.open(CACHE);
      for (const path of ASSETS) {
        const url = new URL(path, self.registration.scope);
        const response = await fetch(url, { cache: "no-store" });
        if (!response.ok) throw new Error(`${path} gaf HTTP ${response.status}`);
        await cache.put(url.href, response);
      }
    } catch (error) {
      failure = error.message || String(error);
      await caches.delete(CACHE);
    }
    await self.clients.claim();
    const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const client of clients) client.postMessage(failure
      ? { type: "offline-error", message: failure }
      : { type: "offline-ready" });
  })());
});
// Eigen app-bestanden: eerst van internet (dan heb je altijd de nieuwste versie), offline uit de cache.
// De grote pdf-bibliotheek (vendor) blijft cache-eerst.
self.addEventListener("fetch", event => {
  const vendor = event.request.url.startsWith(new URL("./vendor/package/", self.registration.scope).href);
  if (event.request.method !== "GET" || (!allowed.has(event.request.url) && !vendor)) return;
  event.respondWith((async () => {
    let cache = null;
    try { cache = await caches.open(CACHE); } catch (error) { cache = null; }
    if (vendor) {
      const cached = cache ? await cache.match(event.request) : null;
      if (cached) return cached;
      const response = await fetch(event.request);
      if (response.ok && cache) {
        try { await cache.put(event.request, response.clone()); }
        catch (error) { console.warn("Werkplek offline-cache:", error.message); }
      }
      return response;
    }
    try {
      const response = await fetch(event.request, { cache: "no-cache" });
      if (response.ok && cache) {
        try { await cache.put(event.request, response.clone()); } catch (error) { /* cache optioneel */ }
      }
      return response;
    } catch (error) {
      const cached = cache ? await cache.match(event.request) : null;
      if (cached) return cached;
      throw error;
    }
  })());
});
