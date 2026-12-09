(function () {
  "use strict";
  // 🕒 Mijn dag: een lijstje voor vandaag met kleine klusjes (en grote taken uit Wat nu),
  // elk met een timer. ▶ Start → grote klok, ⏸, +5, ✓ Klaar. Tijd op = trillen + piep + vraag.
  // Opslag: tabel werkplek_dag (één rij per datum, items als JSON), plus een kopie op dit apparaat
  // zodat het ook zonder internet werkt. De lopende timer staat per apparaat (localStorage).
  const $ = id => document.getElementById(id);
  const card = $("dag-card");
  if (!card) return;
  const H = () => window.WorkplaceWerkhub;
  const LOKAAL = "remy-ipad-dag-v1";
  const TIMER = "remy-ipad-dag-timer-v1";
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const vandaag = () => iso(new Date());
  const nieuwId = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now() + Math.random()));
  const say = text => { $("dag-status").textContent = text; };

  let dag = { datum: vandaag(), items: [] };
  let timer = null;      // { id, eindAt, rest (ms, bij pauze), totaal }
  let tik = null, piepGedaan = false;

  // ---------- opslag ----------
  const leesLokaal = () => { try { return JSON.parse(localStorage.getItem(LOKAAL) || "null"); } catch (e) { return null; } };
  const schrijfLokaal = () => { try { localStorage.setItem(LOKAAL, JSON.stringify(dag)); } catch (e) { /* vol: cloud heeft hem */ } };
  const leesTimer = () => { try { return JSON.parse(localStorage.getItem(TIMER) || "null"); } catch (e) { return null; } };
  const schrijfTimer = () => { try { timer ? localStorage.setItem(TIMER, JSON.stringify(timer)) : localStorage.removeItem(TIMER); } catch (e) { /* */ } };

  // Sync tussen apparaten (v81): elk item heeft een eigen tijdstempel (t). Bij elk ophalen en vóór elk
  // wegschrijven worden lokaal en cloud per item samengevoegd; de nieuwste versie van een item wint.
  // Weghalen is een markering (weg: true), anders zou een ander apparaat hem terugzetten.
  const nu = () => Date.now();
  const raak = item => { item.t = nu(); return item; };
  const zichtbaar = item => !item.weg;
  function voegSamen(lokaal, cloud) {
    const perId = new Map();
    for (const item of cloud || []) perId.set(item.id, item);
    const uit = [];
    for (const item of lokaal || []) {
      const ander = perId.get(item.id);
      uit.push(ander && (Number(ander.t) || 0) > (Number(item.t) || 0) ? ander : item);
      perId.delete(item.id);
    }
    for (const item of cloud || []) if (perId.has(item.id)) uit.push(item);
    return uit;
  }
  const vingerafdruk = d => JSON.stringify([d.items, d.soort || null]);
  function neemCloud(rij) {
    const voor = vingerafdruk(dag);
    dag.items = voegSamen(dag.items, rij.items || []);
    if ((Number(rij.soortT) || 0) > (Number(dag.soortT) || 0)) { dag.soort = rij.soort || null; dag.soortT = rij.soortT; }
    else if (dag.soortT == null && rij.soort && !dag.soort) dag.soort = rij.soort;
    return vingerafdruk(dag) !== voor;
  }
  async function haalCloud() {
    const rows = await H().call(`werkplek_dag?datum=eq.${dag.datum}&select=items,soort,updated_at`);
    if (!Array.isArray(rows) || !rows[0]) return null;
    const items = rows[0].items || [];
    // soortT reist mee als meta-item, zodat er geen kolom bij hoeft
    const meta = items.find(i => i.id === "__meta__");
    return { items: items.filter(i => i.id !== "__meta__"), soort: rows[0].soort || null, soortT: meta?.soortT || 0 };
  }

  let bewaarTimer = null;
  function bewaar() {
    dag.bijgewerkt = nu();
    schrijfLokaal();
    clearTimeout(bewaarTimer);
    bewaarTimer = setTimeout(async () => {
      try {
        const cloud = await haalCloud();
        if (cloud && neemCloud(cloud)) { schrijfLokaal(); render(); }
        const items = [...dag.items, { id: "__meta__", soortT: dag.soortT || 0 }];
        await H().call("werkplek_dag?on_conflict=datum", { method: "POST",
          headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
          body: JSON.stringify([{ datum: dag.datum, items, soort: dag.soort || null, updated_at: new Date().toISOString() }]) });
        say("");
      } catch (error) { say("Bewaard op dit apparaat; cloud lukte nog niet."); }
    }, 600);
  }

  let ophalen = false;
  async function ververs() {
    if (ophalen || document.visibilityState === "hidden") return;
    if (dag.datum !== vandaag()) return laad();
    ophalen = true;
    try { const cloud = await haalCloud(); if (cloud && neemCloud(cloud)) { schrijfLokaal(); render(); } }
    catch (error) { /* offline of niet ingelogd */ }
    finally { ophalen = false; }
  }

  async function laad() {
    const lokaal = leesLokaal();
    dag = lokaal && lokaal.datum === vandaag() ? lokaal : { datum: vandaag(), items: [] };
    // Klusjes die gisteren niet af kwamen, schuiven mee naar vandaag (grote taken staan toch in Wat nu).
    if (lokaal && lokaal.datum !== vandaag()) {
      dag.items = (lokaal.items || []).filter(item => zichtbaar(item) && !item.klaar && !item.taskId).map(item => ({ ...item, vanGisteren: true }));
    }
    render();
    try {
      const cloud = await haalCloud();
      if (cloud) { if (neemCloud(cloud)) { schrijfLokaal(); render(); } }
      else if (dag.items.length) bewaar();
    } catch (error) { /* niet ingelogd of offline: lokale lijst blijft */ }
  }

  // ---------- lijst ----------
  function voegToe(titel, min, taskId = null) {
    titel = String(titel || "").trim().slice(0, 200);
    if (!titel) { say("Wat ga je doen? Typ het eerst."); $("dag-titel").focus(); return; }
    if (taskId && dag.items.some(item => item.taskId === taskId && !item.klaar && zichtbaar(item))) { say("Die staat al in je dag."); return; }
    dag.items.push({ id: nieuwId(), titel, min: Number(min) || 15, taskId, klaar: false, t: nu() });
    bewaar();
    render();
    say(`＋ ${titel} (${Number(min) || 15} min)`);
  }

  // Meerdere regels in één keer: elke regel een klus; "15 min …" ervoor of "… 10 min" erachter = eigen duur.
  function voegLijstToe(tekst, min) {
    const regels = String(tekst || "").split(/\r?\n/).map(r => r.replace(/^\s*(?:[-*•·]|\d+[.)])\s*/, "").trim()).filter(Boolean);
    if (!regels.length) { voegToe("", min); return false; }
    if (regels.length === 1) { const p = leesDuur(regels[0], min); voegToe(p.titel, p.min); return true; }
    regels.forEach(regel => { const p = leesDuur(regel, min); const t = p.titel.slice(0, 200); if (t) dag.items.push({ id: nieuwId(), titel: t, min: p.min, taskId: null, klaar: false, t: nu() }); });
    bewaar(); render();
    say(`＋ ${regels.length} dingen in je dag gezet.`);
    return true;
  }
  // Duur mag vóór of achter: "15 min mail Kinney", "mail Kinney 15 min", "60m rapport", "1 uur overleg",
  // "1,5 uur meten", "overleg 1u". Zonder duur telt de gekozen tijd.
  const EENHEID = String.raw`(min(?:uten|uut|\.)?|m|uur|u|h)`;
  const VOOR = new RegExp(String.raw`^(\d{1,3}(?:[.,]\d)?)\s*${EENHEID}(?![a-z])[\s:,.\-–]*(.+)$`, "i");
  const ACHTER = new RegExp(String.raw`^(.*?)[\s,(:\-–]*(\d{1,3}(?:[.,]\d)?)\s*${EENHEID}\)?\.?\s*$`, "i");
  function naarMin(getal, eenheid) {
    const n = Number(String(getal).replace(",", "."));
    return Math.round(/^(uur|u|h)$/i.test(eenheid) ? n * 60 : n);
  }
  function leesDuur(regel, min) {
    let m = regel.match(VOOR);
    if (m && m[3].trim()) { const d = naarMin(m[1], m[2]); if (d > 0 && d <= 480) return { titel: m[3].trim(), min: d }; }
    m = regel.match(ACHTER);
    if (m && m[1].trim()) { const d = naarMin(m[2], m[3]); if (d > 0 && d <= 480) return { titel: m[1].trim(), min: d }; }
    return { titel: regel, min: Number(min) || 15 };
  }

  const SOORTEN = { thuis: "🏠 Thuisdag", admin: "📑 Admindag", buiten: "🚐 Buitendag", kantoor: "🏢 Kantoor" };
  function renderSoort() {
    $("dag-soort")?.querySelectorAll("button[data-soort]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.soort === dag.soort)));
  }

  function render() {
    renderSoort();
    const lijst = $("dag-lijst");
    const open = dag.items.filter(item => zichtbaar(item) && !item.klaar), klaar = dag.items.filter(item => zichtbaar(item) && item.klaar);
    const minuten = open.reduce((som, item) => som + (Number(item.min) || 0), 0);
    $("dag-samen").textContent = open.length ? `${open.length} te doen · ±${minuten >= 60 ? `${Math.floor(minuten / 60)} u ${minuten % 60} min` : `${minuten} min`}${klaar.length ? ` · ${klaar.length} klaar` : ""}` : (klaar.length ? `Alles af! ${klaar.length} gedaan 🎉` : "");
    // Klaar = weg uit de lijst (v80). Ze blijven wel bewaard en tellen mee in "x klaar".
    if (!open.length) {
      lijst.replaceChildren(Object.assign(document.createElement("li"), { className: "dag-leeg", textContent: klaar.length ? "Alles af. Zet er nog iets in als je wilt." : "Nog leeg. Zet hieronder een klein klusje erin, of tik 🕒 bij een taak in Wat nu." }));
    } else {
      lijst.replaceChildren(...open.map(item => {
        const li = document.createElement("li");
        li.className = "dag-item" + (item.klaar ? " klaar" : "") + (timer && timer.id === item.id ? " loopt" : "");
        const vink = Object.assign(document.createElement("button"), { type: "button", className: "dag-vink", title: item.klaar ? "Toch niet klaar" : "Klaar", ariaLabel: `Klaar: ${item.titel}`, textContent: item.klaar ? "✓" : "" });
        vink.addEventListener("click", () => item.klaar ? heropen(item) : afvinken(item));
        const tekst = Object.assign(document.createElement("span"), { className: "dag-tekst", textContent: item.titel });
        tekst.append(Object.assign(document.createElement("small"), { textContent: `${item.min} min${item.taskId ? " · WerkHub" : ""}${item.vanGisteren ? " · van gisteren" : ""}` }));
        li.append(vink, tekst);
        if (!item.klaar) {
          const start = Object.assign(document.createElement("button"), { type: "button", className: "dag-start", textContent: timer && timer.id === item.id ? "⏱" : "▶ Start", title: "Timer starten" });
          start.addEventListener("click", () => startTimer(item));
          li.append(start);
        }
        const omhoog = Object.assign(document.createElement("button"), { type: "button", className: "dag-mini", textContent: "▲", title: "Eerder" });
        omhoog.addEventListener("click", () => schuif(item, -1));
        const weg = Object.assign(document.createElement("button"), { type: "button", className: "dag-mini", textContent: "✕", title: "Weg uit je dag" });
        weg.addEventListener("click", () => verwijder(item));
        li.append(omhoog, weg);
        return li;
      }));
    }
    renderTimer();
  }

  function schuif(item, richting) {
    const rij = dag.items.filter(x => zichtbaar(x) && !x.klaar);
    const k = rij.indexOf(item), buur = rij[k + richting];
    if (!buur) return;
    const i = dag.items.indexOf(item), j = dag.items.indexOf(buur);
    [dag.items[i], dag.items[j]] = [dag.items[j], dag.items[i]];
    bewaar(); render();
  }
  function verwijder(item) {
    item.weg = true; raak(item);
    if (timer && timer.id === item.id) stopTimer();
    bewaar(); render();
    window.WorkplaceWriting?.notify?.(`Weg uit je dag: ${item.titel}`, "Ongedaan", () => { delete item.weg; raak(item); bewaar(); render(); });
  }
  async function afvinken(item) {
    item.klaar = true;
    item.klaarOp = Date.now();
    raak(item);
    if (timer && timer.id === item.id) stopTimer();
    bewaar(); render();
    say("");
    window.WorkplaceWriting?.notify?.(`✓ ${item.titel}. Lekker bezig.`, "Ongedaan", () => heropen(item));
    if (item.taskId && window.confirm(`"${item.titel}" ook in WerkHub op klaar zetten?`)) {
      try { await H().setTaskStatus(item.taskId, "klaar"); window.WorkplaceNu?.load(); }
      catch (error) { say(`WerkHub afvinken mislukt: ${error.message || error}`); }
    }
  }
  function heropen(item) { item.klaar = false; delete item.klaarOp; raak(item); bewaar(); render(); }

  // ---------- timer ----------
  const fmt = ms => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`; };
  const restVan = () => !timer ? 0 : timer.rest != null ? timer.rest : timer.eindAt - Date.now();

  function startTimer(item) {
    if (timer && timer.id !== item.id && !window.confirm("Er loopt al een timer. Overstappen?")) return;
    if (!timer || timer.id !== item.id) timer = { id: item.id, eindAt: Date.now() + item.min * 60000, rest: null, totaal: item.min * 60000 };
    piepGedaan = false;
    schrijfTimer();
    vraagMeldingen();
    geluidKlaar();   // iOS: geluid moet in een tik vrijgegeven worden, anders blijft de wekker stil
    render();
    $("dag-timer").scrollIntoView({ behavior: "smooth", block: "nearest" });
  }
  function pauze() {
    if (!timer) return;
    if (timer.rest == null) timer.rest = Math.max(0, timer.eindAt - Date.now());
    else { timer.eindAt = Date.now() + timer.rest; timer.rest = null; geluidKlaar(); }
    schrijfTimer(); renderTimer();
  }
  function plus(min) {
    if (!timer) return;
    if (timer.rest != null) timer.rest += min * 60000;
    else timer.eindAt = Math.max(timer.eindAt, Date.now()) + min * 60000;
    timer.totaal += min * 60000;
    piepGedaan = false;
    const item = dag.items.find(i => i.id === timer.id);
    if (item) { item.min = Math.round(timer.totaal / 60000); raak(item); bewaar(); }
    schrijfTimer(); render();
  }
  function stopTimer() { stopBel(); timer = null; schrijfTimer(); document.title = "Werkplek"; renderTimer(); }

  function renderTimer() {
    const vak = $("dag-timer");
    const item = timer && dag.items.find(i => i.id === timer.id && zichtbaar(i) && !i.klaar);
    if (!timer || !item) { vak.hidden = true; if (timer && !item) stopTimer(); clearInterval(tik); tik = null; wakker(false); stopBel(); return; }
    vak.hidden = false;
    $("dag-timer-titel").textContent = item.titel;
    const rest = restVan();
    $("dag-timer-klok").textContent = rest > 0 ? fmt(rest) : "0:00";
    $("dag-timer-balk").style.width = `${Math.min(100, Math.max(0, 100 - (rest / timer.totaal) * 100))}%`;
    $("dag-pauze").textContent = timer.rest != null ? "▶ Verder" : "⏸ Pauze";
    vak.classList.toggle("op", rest <= 0);
    $("dag-timer-vraag").hidden = rest > 0;
    document.title = rest > 0 ? `${fmt(rest)} · ${item.titel}` : `⏰ ${item.titel}`;
    wakker(timer.rest == null || rest <= 0);   // scherm aan zolang de timer loopt of de wekker gaat
    if (rest > 0) stopBel();
    if (rest <= 0 && !piepGedaan) { piepGedaan = true; signaal(item); }
    if (!tik) tik = setInterval(renderTimer, 1000);
  }

  // ---------- scherm wakker + wekker (v86) ----------
  // Op de iPad viel het scherm uit tijdens de timer, en dan bevriest Safari de pagina: geen wekker.
  // Wake Lock houdt het scherm aan zolang de timer loopt (iOS 16.4+, in de beginscherm-app 18.4+).
  // Het geluid: iOS speelt alleen af via een AudioContext die in een tik is aangezet, dus die maken
  // we bij ▶ Start (en Verder) en bewaren hem. De wekker belt elke 3 s tot je iets aantikt, max 2 min.
  let slot = null, vraagt = false, wilWakker = false, ctx = null, bel = null;
  async function wakker(aan) {
    wilWakker = aan;
    try {
      if (aan && !slot && !vraagt && navigator.wakeLock && document.visibilityState === "visible") {
        vraagt = true;
        try { slot = await navigator.wakeLock.request("screen"); } finally { vraagt = false; }
        slot.addEventListener("release", () => { slot = null; });
        if (!wilWakker) { slot.release(); slot = null; }
      } else if (!aan && slot) { const s = slot; slot = null; await s.release(); }
    } catch (e) { slot = null; }
  }
  function geluidKlaar() {
    try {
      if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state !== "running") ctx.resume();
      const o = ctx.createOscillator(), g = ctx.createGain(); g.gain.value = 0.0001;   // stil tikje: ontgrendelt iOS
      o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.05);
    } catch (e) { /* geen geluid */ }
  }
  function piep() {
    try {
      if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (ctx.state !== "running") ctx.resume();
      [0, 0.3, 0.6, 1.0].forEach((t, i) => { const o = ctx.createOscillator(), g = ctx.createGain(); o.type = "square"; o.frequency.value = i === 3 ? 1320 : 880; g.gain.value = 0.25;
        o.connect(g); g.connect(ctx.destination); o.start(ctx.currentTime + t); o.stop(ctx.currentTime + t + 0.22); });
    } catch (e) { /* geen geluid */ }
    try { navigator.vibrate?.([300, 150, 300, 150, 600]); } catch (e) { /* */ }
  }
  function stopBel() { if (bel) { clearInterval(bel); bel = null; } }
  document.addEventListener("pointerdown", () => { if (bel) stopBel(); if (ctx && ctx.state !== "running") ctx.resume(); }, true);

  function signaal(item) {
    piep();
    stopBel();
    let n = 0;
    bel = setInterval(() => { if (++n >= 40 || !timer) return stopBel(); piep(); }, 3000);
    try { if (window.Notification && Notification.permission === "granted") new Notification("⏰ Tijd om", { body: `${item.titel}: klaar, of nog 5 minuten?` }); } catch (e) { /* */ }
  }
  function vraagMeldingen() { try { if (window.Notification && Notification.permission === "default") Notification.requestPermission(); } catch (e) { /* */ } }

  // ---------- grote taak uit Wat nu ----------
  function decorate(li, task) {
    const knop = Object.assign(document.createElement("button"), { type: "button", className: "prio-dag", textContent: "🕒", title: "In mijn dag zetten (met timer)" });
    knop.addEventListener("click", () => { voegToe(task.titel, 25, task.id); card.scrollIntoView({ behavior: "smooth", block: "nearest" }); });
    li.append(knop);
  }

  // ---------- bedrading ----------
  let gekozenMin = 15;
  $("dag-duur").addEventListener("click", event => {
    const knop = event.target.closest("button[data-min]");
    if (!knop) return;
    gekozenMin = Number(knop.dataset.min);
    $("dag-duur").querySelectorAll("button").forEach(b => b.setAttribute("aria-pressed", String(b === knop)));
  });
  $("dag-form").addEventListener("submit", event => { event.preventDefault(); if (voegLijstToe($("dag-titel").value, gekozenMin)) $("dag-titel").value = ""; });
  $("dag-soort")?.addEventListener("click", event => {
    const knop = event.target.closest("button[data-soort]");
    if (!knop) return;
    dag.soort = dag.soort === knop.dataset.soort ? null : knop.dataset.soort;
    dag.soortT = nu();
    bewaar(); renderSoort();
    say(dag.soort ? `Vandaag: ${SOORTEN[dag.soort]}` : "");
  });
  $("dag-pauze").addEventListener("click", pauze);
  $("dag-plus").addEventListener("click", () => plus(5));
  $("dag-nog5").addEventListener("click", () => plus(5));
  $("dag-klaar").addEventListener("click", () => { const item = timer && dag.items.find(i => i.id === timer.id); if (item) afvinken(item); });
  $("dag-klaar2").addEventListener("click", () => { const item = timer && dag.items.find(i => i.id === timer.id); if (item) afvinken(item); });
  $("dag-stop").addEventListener("click", stopTimer);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") { slot = null; ververs(); renderTimer(); } });
  window.addEventListener("focus", ververs);
  window.addEventListener("online", ververs);
  setInterval(ververs, 30000);   // wat je op een ander apparaat doet, staat hier binnen een halve minuut

  timer = leesTimer();
  setTimeout(laad, 200);
  window.WorkplaceDag = { decorate, laad, voegToe };
})();
