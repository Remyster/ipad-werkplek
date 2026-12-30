(function () {
  "use strict";
  // 🔎 Zoeken in 📝 Notities (v96). Alles gebeurt op dit apparaat: geen AI, werkt ook offline.
  // - meerdere woorden in willekeurige volgorde, ze moeten er allemaal in staan;
  // - lange woorden mogen een kleine leesfout hebben (handschrift), die staan apart onder "Lijkt erop";
  // - getallen moeten altijd precies kloppen: 7,2 is nooit 7,3.
  const $ = id => document.getElementById(id);
  const DATUM_KEY = "remy-ipad-notitie-datums";
  const DUMP_MAP = "📥 Uit de Dump";

  // Zonder hoofdletters en accenten. "plek" onthoudt waar elke letter in de echte tekst stond.
  // Onthouden, anders wordt bij elke letter die je typt alles opnieuw omgezet.
  const onthouden = new Map();
  function vouw(tekst) {
    tekst = String(tekst || "");
    let klaar = onthouden.get(tekst);
    if (!klaar) {
      klaar = vouwNu(tekst);
      if (onthouden.size > 3000) onthouden.clear();
      onthouden.set(tekst, klaar);
    }
    return klaar;
  }
  function vouwNu(tekst) {
    let uit = ""; const plek = []; let i = 0;
    for (const teken of tekst) {
      const code = teken.charCodeAt(0);
      if (code < 128) { uit += code === 44 ? "." : code < 32 ? " " : teken.toLowerCase(); plek.push(i); i++; continue; }
      const kaal = teken.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/,/g, ".").replace(/\s/g, " ");
      for (let k = 0; k < kaal.length; k++) { uit += kaal[k]; plek.push(i); }
      i += teken.length;
    }
    plek.push(i);
    return { uit, plek };
  }
  const woorden = vraag => [...new Set(vouw(vraag).uit.split(" ").map(w => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean))].slice(0, 8);

  // Kleinste aantal fouten tussen het zoekwoord en het begin van een woord ("monster" past ook op "monstemame").
  function fouten(zoek, woord, max) {
    let rij = Array.from({ length: woord.length + 1 }, (_, i) => i);
    for (let i = 1; i <= zoek.length; i++) {
      const nieuw = [i]; let laagst = i;
      for (let j = 1; j <= woord.length; j++) {
        nieuw[j] = Math.min(rij[j] + 1, nieuw[j - 1] + 1, rij[j - 1] + (zoek[i - 1] === woord[j - 1] ? 0 : 1));
        if (nieuw[j] < laagst) laagst = nieuw[j];
      }
      if (laagst > max) return null;
      rij = nieuw;
    }
    let beste = 0;
    for (let j = 1; j < rij.length; j++) if (rij[j] <= rij[beste]) beste = j;
    return rij[beste] <= max ? beste : null;   // tot waar het past
  }
  // Een getal telt alleen als het helemaal klopt: 7,2 past niet op 17,2 of 7,25, en 3 niet op 13.
  // In een datum als 30.12.2026 mag een los deel wel.
  const cijfer = teken => teken >= "0" && teken <= "9";
  function heelGetal(tekst, van, tot) {
    let a = van, b = tot;
    while (a > 0 && (cijfer(tekst[a - 1]) || tekst[a - 1] === ".")) a--;
    while (b < tekst.length && (cijfer(tekst[b]) || tekst[b] === ".")) b++;
    const datum = tekst.slice(a, b).split(".").filter(Boolean).length > 2;
    if (cijfer(tekst[van]) && (cijfer(tekst[van - 1]) || (!datum && tekst[van - 1] === "." && cijfer(tekst[van - 2])))) return false;
    return !(cijfer(tekst[tot - 1]) && (cijfer(tekst[tot]) || (!datum && tekst[tot] === "." && cijfer(tekst[tot + 1]))));
  }
  // Waar staat dit woord? [van, tot] in de gevouwen tekst, precies of bijna.
  function vind(gevouwen, woord) {
    const plekken = [];
    for (let i = gevouwen.indexOf(woord); i >= 0 && plekken.length < 50; i = gevouwen.indexOf(woord, i + woord.length)) if (heelGetal(gevouwen, i, i + woord.length)) plekken.push([i, i + woord.length]);
    if (plekken.length) return { plekken, bijna: false };
    if (woord.length < 5 || !/^\p{L}+$/u.test(woord)) return null;
    const max = woord.length >= 8 ? 2 : 1;
    for (const m of gevouwen.matchAll(/\p{L}+/gu)) {
      if (m[0].length < woord.length - max) continue;
      const lang = fouten(woord, m[0].slice(0, woord.length + max), max);
      if (lang) plekken.push([m.index, m.index + lang]);
      if (plekken.length >= 50) break;
    }
    return plekken.length ? { plekken, bijna: true } : null;
  }
  // delen: stukken tekst van één notitie, de belangrijkste eerst. Geeft null als er een woord ontbreekt.
  function zoek(delen, vraag) {
    const termen = woorden(vraag);
    if (!termen.length) return null;
    const gevouwen = delen.map(deel => vouw(deel).uit);
    let bijna = false;
    for (const term of termen) {
      const treffers = gevouwen.map(deel => vind(deel, term)).filter(Boolean);
      if (!treffers.length) return null;
      if (treffers.every(t => t.bijna)) bijna = true;
    }
    return { bijna };
  }
  // De tekst met gekleurde treffers, als knopen: nooit als HTML, want de tekst komt van buiten.
  function kleur(tekst, vraag, rond = 0) {
    tekst = String(tekst || "");
    const { uit, plek } = vouw(tekst);
    let plekken = woorden(vraag).flatMap(term => vind(uit, term)?.plekken || []).map(([a, b]) => [plek[a], plek[b]]).sort((a, b) => a[0] - b[0] || b[1] - a[1]);
    let van = 0, tot = tekst.length;
    if (rond && plekken.length) {
      van = Math.max(0, plekken[0][0] - Math.round(rond / 3)); tot = Math.min(tekst.length, van + rond);
      if (van) { const spatie = tekst.slice(van, plekken[0][0]).search(/\s/); if (spatie >= 0) van += spatie + 1; }
    }
    const uitvoer = document.createDocumentFragment();
    if (van) uitvoer.append("…");
    let nu = van;
    for (const [a, b] of plekken) {
      if (a < nu || b > tot) continue;
      uitvoer.append(tekst.slice(nu, a), Object.assign(document.createElement("mark"), { textContent: tekst.slice(a, b) }));
      nu = b;
    }
    uitvoer.append(tekst.slice(nu, tot));
    if (tot < tekst.length) uitvoer.append("…");
    return { knoop: uitvoer, raak: plekken.length > 0 };
  }

  // ---- datum van een notitie ----
  // Nieuwe notities onthouden zelf wanneer ze gemaakt zijn (doc.gemaakt). Voor oudere vragen we het de
  // cloud. Dat staat los van de notitie: er verandert niets aan wat je geschreven hebt.
  let datums = {};
  try { datums = JSON.parse(localStorage.getItem(DATUM_KEY) || "{}") || {}; } catch (error) { datums = {}; }
  const datumVan = doc => Number(doc.gemaakt) || Date.parse(datums[doc.id] || "") || 0;
  function datumTekst(ms) {
    if (!ms) return "";
    const d = new Date(ms), nu = new Date();
    if (d.toDateString() === nu.toDateString()) return `Vandaag ${d.toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })}`;
    return d.toLocaleDateString("nl-NL", { weekday: "short", day: "numeric", month: "short", ...(d.getFullYear() === nu.getFullYear() ? {} : { year: "numeric" }) });
  }
  let laatst = 0;
  async function haalDatums() {
    if (Date.now() - laatst < 60000 || !navigator.onLine) return;
    laatst = Date.now();
    try {
      const c = window.WorkplaceConnections, token = await c.freshSession(localStorage), s = await c.config();
      const antwoord = await c.metLimiet(fetch, `${s.url}/rest/v1/werkplek_documents?select=id,created_at&folder_title=eq.${encodeURIComponent(DUMP_MAP)}&deleted=is.false&order=created_at.desc&limit=1000`,
        { cache: "no-store", credentials: "omit", headers: { apikey: s.key, Authorization: `Bearer ${token}` } }, 15000);
      if (!antwoord.ok) return;
      const nieuw = { ...datums };
      for (const rij of JSON.parse(antwoord.text || "[]")) if (rij.id && rij.created_at) nieuw[rij.id] = rij.created_at;
      if (JSON.stringify(nieuw) === JSON.stringify(datums)) return;
      datums = nieuw;
      try { localStorage.setItem(DATUM_KEY, JSON.stringify(datums)); } catch (error) { /* volgende keer opnieuw */ }
      window.WorkplaceWriting?.renderNotities?.();
    } catch (error) { /* niet ingelogd of geen bereik: dan zonder datum */ }
  }

  // ---- filter ----
  let periode = "alles";
  function vanaf() {
    const d = new Date(); d.setHours(0, 0, 0, 0);
    if (periode === "week") d.setDate(d.getDate() - (d.getDay() + 6) % 7);
    else if (periode === "maand") d.setDate(1);
    else return 0;
    return d.getTime();
  }
  // Geeft de notities die getoond moeten worden, nieuwste eerst; bijna-treffers onderaan.
  // Een notitie zonder bekende datum is net binnen: die telt als nieuw.
  function kies(docs, altijd) {
    const vraag = $("notitie-zoek")?.value.trim() || "", grens = vanaf();
    const rijen = [];
    docs.forEach((doc, nr) => {
      const datum = datumVan(doc), open = doc.id === altijd;
      if (!open && grens && datum && datum < grens) return;
      const treffer = vraag ? zoek([doc.title, doc.text, ...(doc.textBlocks || []).map(blok => blok.text), doc.transcript], vraag) : null;
      if (vraag && woorden(vraag).length && !treffer && !open) return;
      rijen.push({ doc, datum, nr, bijna: !!treffer?.bijna });
    });
    rijen.sort((a, b) => a.bijna - b.bijna || (b.datum || Infinity) - (a.datum || Infinity) || a.nr - b.nr);
    return { rijen, vraag: woorden(vraag).length ? vraag : "", gefilterd: !!grens };
  }
  function wis() {
    stop();
    if ($("notitie-zoek")) $("notitie-zoek").value = "";
    zetPeriode("alles", false);
  }
  function zetPeriode(nieuw, teken = true) {
    periode = nieuw;
    document.querySelectorAll("#notitie-periode button").forEach(knop => knop.setAttribute("aria-pressed", String(knop.dataset.periode === periode)));
    if (teken) window.WorkplaceWriting?.zoekNotities?.();
  }
  // Een zoekopdracht die nog klaarstaat zou een net geopende notitie weer dichtklappen.
  let wacht = null;
  const stop = () => clearTimeout(wacht);
  $("notitie-zoek")?.addEventListener("input", () => { clearTimeout(wacht); wacht = setTimeout(() => window.WorkplaceWriting?.zoekNotities?.(), 120); });
  $("notitie-zoek")?.addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); event.target.blur(); } });
  document.querySelectorAll("#notitie-periode button").forEach(knop => knop.addEventListener("click", () => zetPeriode(knop.dataset.periode)));
  document.addEventListener("werkplek-tab", event => { if (event.detail === "dumpnotes") haalDatums(); });

  window.WorkplaceZoek = { kies, kleur, zoek, wis, stop, datumTekst, haalDatums };
})();
