(function () {
  "use strict";
  // Opslag van de Werkplek: IndexedDB (ruimte voor grote borden) met localStorage als snelle
  // reservekopie zolang die past. Bij opstarten wint de nieuwste van de twee.
  const KEY = "remy-ipad-werkplek-v1";
  const SAVED_AT = "remy-ipad-werkplek-saved-at";
  const DB_NAME = "werkplek-docs-v1";
  let dbPromise = null;
  let pending = null;
  let writing = null;
  let lastError = null;
  let lastLocalOk = true;
  const listeners = new Set();

  // iOS Safari laat indexedDB.open soms eindeloos hangen (geen succes, geen fout). Dan bleef de
  // hele Werkplek op "Opslag controleren..." staan en startte de sync nooit. Daarom: tijdslimiet,
  // de bekende Safari-wekker (indexedDB.databases() aanroepen) en één nieuwe poging.
  const OPEN_TIMEOUT = 4000;
  const IO_TIMEOUT = 8000;
  function withTimeout(promise, ms, message) {
    let timer;
    return Promise.race([
      promise,
      new Promise((resolve, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(message), { timeout: true })), ms); })
    ]).finally(() => clearTimeout(timer));
  }
  async function wakeSafari() {
    if (!indexedDB.databases) return;
    for (let tries = 0; tries < 10; tries++) {
      const done = await Promise.race([indexedDB.databases().then(() => true, () => true), new Promise(r => setTimeout(() => r(false), 100))]);
      if (done) return;
    }
  }
  // Elke poging blijft meetellen, ook als hij te laat is: de eerste die lukt wint, de rest sluit.
  let attempts = [];
  function startOpen() {
    const attempt = new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains("state")) db.createObjectStore("state");
        if (!db.objectStoreNames.contains("versions")) {
          db.createObjectStore("versions", { keyPath: "key", autoIncrement: true }).createIndex("doc", "docId");
        }
      };
      request.onsuccess = () => {
        const db = request.result;
        if (!attempts.includes(attempt)) { db.close(); return; }   // een andere poging was eerder
        attempts = [];
        // Een nieuwere versie van de app (ander tabblad) wil upgraden: loslaten in plaats van blokkeren.
        db.onversionchange = () => { db.close(); dbPromise = null; };
        db.onclose = () => { dbPromise = null; };
        resolve(db);
      };
      request.onerror = () => { attempts = attempts.filter(item => item !== attempt); reject(new Error("Werkplek-opslag (IndexedDB) openen mislukt.")); };
      request.onblocked = () => console.warn("Werkplek: opslag wacht op een ander open tabblad van de Werkplek.");
    });
    attempt.catch(() => {});
    attempts.push(attempt);
  }
  async function openAny() {
    if (attempts.length < 10) startOpen();
    return withTimeout(Promise.race(attempts), OPEN_TIMEOUT, "Werkplek-opslag reageert niet.");
  }
  function openDb() {
    if (!("indexedDB" in window)) return Promise.reject(new Error("IndexedDB is niet beschikbaar in deze browser."));
    if (!dbPromise) {
      const mine = dbPromise = (async () => {
        await wakeSafari();
        try { return await openAny(); }
        catch (error) { await wakeSafari(); return openAny(); }
      })();
      mine.catch(() => { if (dbPromise === mine) dbPromise = null; });
    }
    return dbPromise;
  }

  async function idbGet() {
    const db = await openDb();
    return withTimeout(new Promise((resolve, reject) => {
      const request = db.transaction("state", "readonly").objectStore("state").get("doc");
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(new Error("Werkplek-opslag lezen mislukt."));
    }), IO_TIMEOUT, "Werkplek-opslag lezen duurt te lang.");
  }

  async function idbPut(value) {
    const db = await openDb();
    return withTimeout(new Promise((resolve, reject) => {
      const tx = db.transaction("state", "readwrite");
      tx.objectStore("state").put(value, "doc");
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error || new Error("Werkplek-opslag schrijven mislukt."));
    }), IO_TIMEOUT, "Werkplek-opslag schrijven duurt te lang.");
  }

  function lsSavedAt(storage) {
    try { return Number(storage.getItem(SAVED_AT) || 0); } catch (error) { return 0; }
  }

  // Geeft de JSON-tekst van de nieuwste kopie terug (of null).
  // onWait wordt aangeroepen zolang de opslag (iOS) nog niet wakker is.
  async function load(storage = localStorage, onWait = () => {}) {
    let local = null;
    try { local = storage.getItem(KEY); } catch (error) { local = null; }
    let stored = null;
    for (;;) {
      try { stored = await idbGet(); break; }
      catch (error) {
        // Met kopie in localStorage: die is de nieuwste (save() schrijft localStorage eerst en
        // haalt hem weg als hij niet past), dus daarmee verder.
        if (local) { console.warn("Werkplek: IndexedDB niet bereikbaar, verder met de kopie in localStorage.", error); break; }
        // Zonder kopie NIET leeg starten (dat zou de echte gegevens later overschrijven). Een trage
        // opslag wordt op de iPhone soms pas na een minuut of twee wakker: blijven proberen.
        // v92/v93 gaf het hier op en zette de app op slot tot je hem opnieuw opende.
        if (!error.timeout) throw error;
        onWait();
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
    if (stored && typeof stored.json === "string" && (!local || stored.savedAt >= lsSavedAt(storage))) return stored.json;
    return local;
  }

  async function flush() {
    while (pending) {
      const value = pending;
      pending = null;
      try {
        await idbPut(value);
        lastError = null;
      } catch (error) {
        lastError = error;
        // Staat de kopie in localStorage wel goed, dan is er niets kwijt: alleen loggen.
        if (lastLocalOk) console.warn("Werkplek: IndexedDB-kopie mislukt, localStorage is bijgewerkt.", error);
        else listeners.forEach(listener => listener(error));
      }
    }
  }

  // Synchroon aanroepbaar: localStorage direct (als het past), IndexedDB meteen erachteraan.
  function save(json, storage = localStorage) {
    const savedAt = Date.now();
    let localOk = false;
    try {
      storage.setItem(KEY, json);
      storage.setItem(SAVED_AT, String(savedAt));
      localOk = true;
    } catch (error) {
      // Te groot voor localStorage: oude kopie weghalen zodat die bij opstarten niet wint.
      try { storage.removeItem(KEY); storage.setItem(SAVED_AT, "0"); } catch (ignore) { /* niets aan te doen */ }
    }
    lastLocalOk = localOk;
    if (!localOk && !("indexedDB" in window)) throw new Error("Opslag is vol en IndexedDB ontbreekt. Download een back-up.");
    pending = { savedAt, json };
    if (!writing) writing = flush().finally(() => { writing = null; if (pending) save(pending.json, storage); });
    return { localOk };
  }

  async function saveNow(json, storage = localStorage) {
    save(json, storage);
    while (writing) await writing;
    if (lastError && !lastLocalOk) throw lastError;
  }

  function onError(listener) { listeners.add(listener); }

  // ---- Versies per document (vangnet): laatste 20 per document, in IndexedDB ----
  const MAX_VERSIONS = 20;
  async function saveVersion(docId, title, json) {
    const db = await openDb();
    const existing = await listVersions(docId);
    return new Promise((resolve, reject) => {
      const tx = db.transaction("versions", "readwrite");
      const store = tx.objectStore("versions");
      store.add({ docId, title, at: Date.now(), size: json.length, json });
      existing.slice(MAX_VERSIONS - 1).forEach(item => store.delete(item.key));
      tx.oncomplete = () => resolve();
      tx.onerror = tx.onabort = () => reject(tx.error || new Error("Versie bewaren mislukt."));
    });
  }
  // Nieuwste eerst, zonder de inhoud (die haal je op met getVersion).
  async function listVersions(docId) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const request = db.transaction("versions", "readonly").objectStore("versions").index("doc").getAll(docId);
      request.onsuccess = () => resolve((request.result || []).map(({ json, ...meta }) => meta).sort((a, b) => b.at - a.at));
      request.onerror = () => reject(new Error("Versies lezen mislukt."));
    });
  }
  async function getVersion(key) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
      const request = db.transaction("versions", "readonly").objectStore("versions").get(key);
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(new Error("Versie lezen mislukt."));
    });
  }

  if (navigator.storage && typeof navigator.storage.persist === "function") {
    navigator.storage.persist().catch(() => {});
  }

  window.WorkplaceStore = { KEY, load, save, saveNow, flush: () => writing || Promise.resolve(), onError, saveVersion, listVersions, getVersion };
})();
