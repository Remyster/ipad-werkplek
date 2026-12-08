(function () {
  "use strict";
  // 💬 Vraag het (v83): Claude en Gemini bovenaan Vandaag in plaats van verstopt in een eigen tab.
  // Twee standen, of de app kiest zelf:
  //   💬 Snel uitleg  -> Claude, kort en praktisch ("hoe zit dit", "wat betekent dat")
  //   🔎 Uitzoeken    -> Gemini met Google Search, met bronnen (prijzen, normen, actueel, "zoek uit")
  // Doorvragen kan: de laatste beurten gaan mee. Gesprekken staan op dit apparaat (laatste 20).
  const $ = id => document.getElementById(id);
  const card = $("vraag-card");
  if (!card) return;
  const ENDPOINT = window.AiChat?.ENDPOINT || "https://mdslvdrsggpksqrbtwci.supabase.co/functions/v1/werkplek-ai";
  const OPSLAG = "remy-ipad-vraag-v1";
  const OK_KEY = "remy-ipad-vraag-ok";
  const MODUS_KEY = "remy-ipad-vraag-modus";
  const NAAM = { snel: "💬 Claude", onderzoek: "🔎 Gemini + Google" };

  const lees = () => { try { return JSON.parse(localStorage.getItem(OPSLAG) || "null") || { huidig: null, eerder: [] }; } catch (e) { return { huidig: null, eerder: [] }; } };
  let staat = lees();
  const bewaar = () => { try { localStorage.setItem(OPSLAG, JSON.stringify(staat)); } catch (e) { /* vol: alleen gemak */ } };
  let modus = (() => { try { return localStorage.getItem(MODUS_KEY) || "auto"; } catch (e) { return "auto"; } })();
  let bezig = false;

  // Zoekwoorden die om actuele of controleerbare informatie vragen -> uitzoeken met Google.
  const ONDERZOEK_RE = /\b(zoek|uitzoeken|opzoeken|onderzoek|actueel|nieuws|prijs|prijzen|kost|kosten|waar koop|bestellen|leverancier|norm|normen|wet|regelgeving|richtlijn|drinkwaterbesluit|rivm|vib|sds|datasheet|handleiding|artikelnummer|vergelijk|beste|review|2025|2026|2027|bron|bronnen|link)\b/i;
  const kiesModus = vraag => modus !== "auto" ? modus : ONDERZOEK_RE.test(vraag) ? "onderzoek" : "snel";

  // ---------- tekst netjes tonen (geen innerHTML met modeltekst) ----------
  function inline(el, tekst) {
    String(tekst).split(/(\*\*[^*]+\*\*)/g).forEach(stuk => {
      if (/^\*\*[^*]+\*\*$/.test(stuk)) el.append(Object.assign(document.createElement("strong"), { textContent: stuk.slice(2, -2) }));
      else if (stuk) el.append(stuk.replace(/^#{1,4}\s+/, ""));
    });
  }
  function opmaak(tekst) {
    const vak = document.createDocumentFragment();
    let lijst = null;
    for (const ruw of String(tekst || "").replace(/\r/g, "").split("\n")) {
      const regel = ruw.trim();
      if (!regel) { lijst = null; continue; }
      const punt = regel.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
      if (punt) {
        if (!lijst) { lijst = document.createElement("ul"); vak.append(lijst); }
        const li = document.createElement("li"); inline(li, punt[1]); lijst.append(li);
        continue;
      }
      lijst = null;
      const p = document.createElement(/^#{1,4}\s/.test(regel) ? "h4" : "p");
      inline(p, regel);
      vak.append(p);
    }
    return vak;
  }

  // ---------- versturen ----------
  async function stuur(vraag, stand, geschiedenis) {
    const connections = window.WorkplaceConnections;
    let token;
    try { token = await connections.freshSession(localStorage); }
    catch (error) { throw new Error("Log eerst in bij WerkHub (hieronder op Vandaag), dan kun je vragen stellen."); }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 70000);
    let response;
    try {
      response = await fetch(ENDPOINT, { method: "POST", cache: "no-store", credentials: "omit", signal: controller.signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ mode: stand, prompt: vraag, history: geschiedenis }) });
    } catch (error) {
      throw new Error(error.name === "AbortError" ? "Duurde te lang. Probeer het nog eens of maak de vraag korter." : "Geen verbinding met de AI. Controleer je internet.");
    } finally { clearTimeout(timer); }
    if (response.status === 401) throw new Error("WerkHub-login is verlopen. Log opnieuw in via WerkHub op Vandaag.");
    if (response.status === 429) throw new Error("Even te veel vragen achter elkaar. Over een minuut weer.");
    if (response.status === 503) throw new Error("Deze AI is nog niet ingesteld op de server.");
    if (!response.ok) throw new Error(`De AI gaf een fout (HTTP ${response.status}). Probeer het nog eens of kies de andere AI.`);
    const data = await response.json();
    if (!data || typeof data.answer !== "string") throw new Error("Onverwacht antwoord van de AI.");
    return { tekst: data.answer, bronnen: Array.isArray(data.sources) ? data.sources : [] };
  }

  function geschiedenisVan(gesprek) {
    const turns = [];
    for (const b of (gesprek?.beurten || []).slice(-6)) {
      if (!b.antwoord) continue;
      turns.push({ role: "user", text: b.vraag }, { role: "assistant", text: b.antwoord });
    }
    return turns;
  }

  async function vraag(tekst, gedwongenStand) {
    tekst = String(tekst || "").trim();
    if (!tekst || bezig) return;
    if (tekst.length > 6000) { zeg("Te lang: maximaal 6000 tekens."); return; }
    let ok = false;
    try { ok = localStorage.getItem(OK_KEY) === "1"; } catch (e) { /* */ }
    if (!ok) {
      if (!window.confirm("Je vraag gaat naar Claude of Gemini, buiten PWN.\nZet er geen vertrouwelijke PWN-gegevens of persoonsgegevens in.\n\nAkkoord? (Dit vraag ik maar één keer.)")) return;
      try { localStorage.setItem(OK_KEY, "1"); } catch (e) { /* */ }
    }
    const stand = gedwongenStand || kiesModus(tekst);
    if (!staat.huidig) staat.huidig = { id: Date.now(), beurten: [] };
    const geschiedenis = geschiedenisVan(staat.huidig);
    const beurt = { vraag: tekst, stand, at: Date.now() };
    staat.huidig.beurten.push(beurt);
    bezig = true;
    $("vraag-tekst").value = "";
    render();
    zeg(stand === "onderzoek" ? "🔎 Gemini zoekt het op… (kan 10 tot 30 s duren)" : "💬 Claude denkt na…");
    try {
      const uit = await stuur(tekst, stand, geschiedenis);
      beurt.antwoord = uit.tekst;
      beurt.bronnen = uit.bronnen;
      zeg("");
    } catch (error) {
      beurt.fout = error.message || String(error);
      zeg("");
    } finally {
      bezig = false;
      bewaar();
      render();
    }
  }

  function nieuwGesprek() {
    if (staat.huidig?.beurten?.some(b => b.antwoord)) {
      staat.eerder.unshift(staat.huidig);
      staat.eerder = staat.eerder.slice(0, 20);
    }
    staat.huidig = null;
    bewaar(); render();
    $("vraag-tekst").focus();
  }

  const zeg = tekst => { $("vraag-status").textContent = tekst; };

  function knop(label, titel, actie, klasse = "") {
    const b = Object.assign(document.createElement("button"), { type: "button", textContent: label, title: titel, className: klasse });
    b.addEventListener("click", actie);
    return b;
  }

  function beurtBlok(b, laatste) {
    const blok = document.createElement("div");
    blok.className = "vraag-beurt";
    blok.append(Object.assign(document.createElement("p"), { className: "vraag-ik", textContent: b.vraag }));
    const antwoord = document.createElement("div");
    antwoord.className = "vraag-antwoord";
    const label = Object.assign(document.createElement("small"), { className: "vraag-door", textContent: NAAM[b.stand] || "" });
    antwoord.append(label);
    if (b.antwoord) antwoord.append(opmaak(b.antwoord));
    else if (b.fout) antwoord.append(Object.assign(document.createElement("p"), { className: "vraag-fout", textContent: `⚠️ ${b.fout}` }));
    else antwoord.append(Object.assign(document.createElement("p"), { className: "vraag-wacht", textContent: "…" }));
    if (b.bronnen?.length) {
      const lijst = document.createElement("ol");
      lijst.className = "vraag-bronnen";
      for (const bron of b.bronnen) {
        if (!/^https:\/\//.test(bron.url)) continue;
        const li = document.createElement("li");
        li.append(Object.assign(document.createElement("a"), { href: bron.url, target: "_blank", rel: "noopener noreferrer", textContent: bron.title || bron.url }));
        lijst.append(li);
      }
      antwoord.append(Object.assign(document.createElement("small"), { className: "vraag-door", textContent: "Bronnen" }), lijst);
    }
    if (laatste && (b.antwoord || b.fout) && !bezig) {
      const rij = document.createElement("div");
      rij.className = "vraag-acties";
      const ander = b.stand === "onderzoek" ? "snel" : "onderzoek";
      rij.append(knop(ander === "onderzoek" ? "🔎 Zoek het op met Google" : "💬 Vraag het Claude",
        "Dezelfde vraag aan de andere AI", () => { staat.huidig.beurten.pop(); vraag(b.vraag, ander); }));
      if (b.antwoord) rij.append(knop("📋 Kopieer", "Antwoord kopiëren", async () => {
        try { await navigator.clipboard.writeText(b.antwoord); zeg("Gekopieerd."); } catch (e) { zeg("Kopiëren lukte niet."); }
      }));
      antwoord.append(rij);
    }
    blok.append(antwoord);
    return blok;
  }

  function render() {
    $("vraag-modus").querySelectorAll("button[data-modus]").forEach(b => b.setAttribute("aria-pressed", String(b.dataset.modus === modus)));
    const beurten = staat.huidig?.beurten || [];
    $("vraag-gesprek").replaceChildren(...beurten.map((b, i) => beurtBlok(b, i === beurten.length - 1)));
    $("vraag-gesprek").hidden = !beurten.length;
    $("vraag-nieuw").hidden = !beurten.length;
    $("vraag-tekst").placeholder = beurten.length ? "Vraag door…" : "Wat wil je weten? bv. \"hoe kalibreer ik de nitraatsonde\" of \"zoek de prijs van Hach LCK 303\"";
    $("vraag-verstuur").disabled = bezig;
    const eerder = staat.eerder || [];
    $("vraag-eerder").hidden = !eerder.length;
    $("vraag-eerder-aantal").textContent = eerder.length ? ` (${eerder.length})` : "";
    $("vraag-eerder-lijst").replaceChildren(...eerder.map((gesprek, i) => {
      const li = document.createElement("li");
      const eerste = gesprek.beurten[0];
      li.append(knop(`${eerste?.vraag.slice(0, 90) || "Gesprek"}${gesprek.beurten.length > 1 ? ` (+${gesprek.beurten.length - 1})` : ""}`, "Verder met dit gesprek", () => {
        if (staat.huidig?.beurten?.some(b => b.antwoord)) staat.eerder.unshift(staat.huidig);
        staat.eerder = staat.eerder.filter(g => g !== gesprek);
        staat.huidig = gesprek;
        bewaar(); render();
        card.scrollIntoView({ behavior: "smooth", block: "start" });
      }, "vraag-eerder-knop"));
      li.append(Object.assign(document.createElement("small"), { textContent: new Date(gesprek.id).toLocaleDateString("nl-NL", { day: "numeric", month: "short" }) }));
      return li;
    }));
  }

  $("vraag-form").addEventListener("submit", event => { event.preventDefault(); vraag($("vraag-tekst").value); });
  // Eén regel hoog, groeit mee als je meer typt (v85: compacte rij onder de tabs).
  const groei = () => { const t = $("vraag-tekst"); t.style.height = "auto"; t.style.height = Math.min(t.scrollHeight, 180) + "px"; };
  $("vraag-tekst").addEventListener("input", groei);
  $("vraag-form").addEventListener("submit", () => setTimeout(groei, 0));
  $("vraag-tekst").addEventListener("keydown", event => {
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) { event.preventDefault(); vraag($("vraag-tekst").value); }
  });
  $("vraag-modus").addEventListener("click", event => {
    const b = event.target.closest("button[data-modus]");
    if (!b) return;
    modus = b.dataset.modus;
    try { localStorage.setItem(MODUS_KEY, modus); } catch (e) { /* */ }
    render();
  });
  $("vraag-nieuw").addEventListener("click", nieuwGesprek);
  render();
  window.WorkplaceVraag = { vraag, kiesModus, opmaak };
})();
