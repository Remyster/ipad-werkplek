(function () {
  "use strict";
  // ℹ️ Werking & info: een eigen naslagnotitie per onderdeel (nu LWS), om te lezen én aan te vullen.
  // De tekst staat in Supabase (tabel werkplek_info, achter je login), niet in de code: de repo is
  // openbaar en deze notities zijn intern. Kopie op dit apparaat voor als je offline bent.
  // Elke opslag bewaart eerst de vorige versie in werkplek_info_versies: er gaat nooit iets verloren.
  const $ = id => document.getElementById(id);
  const H = () => window.WorkplaceWerkhub;
  const lokaalKey = sleutel => `remy-ipad-info-${sleutel}`;
  const leesLokaal = sleutel => { try { return JSON.parse(localStorage.getItem(lokaalKey(sleutel)) || "null"); } catch (e) { return null; } };
  const schrijfLokaal = (sleutel, rij) => { try { localStorage.setItem(lokaalKey(sleutel), JSON.stringify(rij)); } catch (e) { /* vol */ } };
  let huidig = null; // { sleutel, titel, tekst }

  const say = tekst => { $("info-status").textContent = tekst; };
  const isKop = regel => regel.length > 3 && /[A-Z]{3}/.test(regel) && regel === regel.toUpperCase();

  // Platte tekst leesbaar maken: HOOFDLETTERREGELS = kop, "- " = opsomming (ingesprongen regels
  // horen bij het vorige punt), lege regel = nieuwe alinea, "Let op:" = opvallend blok.
  function opmaak(tekst) {
    const vak = document.createDocumentFragment();
    const blokken = String(tekst || "").replace(/\r/g, "").split(/\n\s*\n/);
    for (const blok of blokken) {
      const regels = blok.split("\n").filter(r => r.trim());
      if (!regels.length) continue;
      let lijst = null, alinea = null;
      for (const ruw of regels) {
        const regel = ruw.trim();
        if (isKop(regel)) { vak.append(Object.assign(document.createElement("h4"), { textContent: regel })); lijst = alinea = null; continue; }
        if (/^[-•*]\s+/.test(regel)) {
          if (!lijst) { lijst = document.createElement("ul"); vak.append(lijst); }
          lijst.append(Object.assign(document.createElement("li"), { textContent: regel.replace(/^[-•*]\s+/, "") }));
          alinea = null; continue;
        }
        if (/^\s{2,}/.test(ruw) && lijst && lijst.lastChild) { lijst.lastChild.textContent += ` ${regel}`; continue; }
        if (alinea) { alinea.textContent += ` ${regel}`; continue; }
        alinea = Object.assign(document.createElement("p"), { textContent: regel });
        if (/^let op\b/i.test(regel)) alinea.className = "info-let";
        vak.append(alinea); lijst = null;
      }
    }
    return vak;
  }

  function toon() {
    $("info-titel").textContent = `ℹ️ ${huidig.titel || "Werking & info"}`;
    const lees = $("info-lees");
    lees.replaceChildren(huidig.tekst.trim() ? opmaak(huidig.tekst) : Object.assign(document.createElement("p"), { className: "info-leeg", textContent: "Nog niks. Tik op ✏️ Bewerken of zet hieronder een aanvulling." }));
    lees.hidden = false;
    $("info-bewerk").hidden = true;
    $("info-knop-bewerk").hidden = false;
    $("info-knop-opslaan").hidden = true;
  }

  async function laad(sleutel, titel) {
    const lokaal = leesLokaal(sleutel);
    huidig = lokaal || { sleutel, titel, tekst: "" };
    toon();
    say("");
    try {
      const rows = await H().call(`werkplek_info?sleutel=eq.${encodeURIComponent(sleutel)}&select=sleutel,titel,tekst,updated_at`);
      if (Array.isArray(rows) && rows[0]) {
        huidig = { sleutel, titel: rows[0].titel || titel, tekst: rows[0].tekst || "" };
        schrijfLokaal(sleutel, huidig);
        if (!$("info-bewerk").hidden) return; // niet onder je handen vandaan vervangen
        toon();
      }
    } catch (error) {
      say(lokaal ? "Offline: je ziet de kopie van dit apparaat." : "Niet ingelogd bij WerkHub of offline: log in op Vandaag om de notitie te zien.");
    }
  }

  async function bewaar(nieuweTekst) {
    const vorige = huidig.tekst;
    if (nieuweTekst === vorige) { toon(); return; }
    huidig = { ...huidig, tekst: nieuweTekst };
    schrijfLokaal(huidig.sleutel, huidig);
    toon();
    say("Opslaan…");
    try {
      if (vorige.trim()) await H().call("werkplek_info_versies", { method: "POST", headers: { Prefer: "return=minimal" },
        body: JSON.stringify([{ sleutel: huidig.sleutel, tekst: vorige }]) });
      await H().call("werkplek_info?on_conflict=sleutel", { method: "POST", headers: { Prefer: "resolution=merge-duplicates,return=minimal" },
        body: JSON.stringify([{ sleutel: huidig.sleutel, titel: huidig.titel || "", tekst: nieuweTekst, updated_at: new Date().toISOString() }]) });
      say("✓ Opgeslagen. De vorige versie is bewaard.");
    } catch (error) {
      say(`Bewaard op dit apparaat; cloud lukte niet (${error.message || error}). Probeer later opnieuw.`);
    }
  }

  function open(sleutel, titel) {
    const dialog = $("info-dialog");
    if (!dialog.open) dialog.showModal();
    laad(sleutel, titel);
  }

  function knop(sleutel, titel, label = "ℹ️ Werking & info") {
    const button = Object.assign(document.createElement("button"), { type: "button", className: "info-open", textContent: label });
    button.addEventListener("click", () => open(sleutel, titel));
    return button;
  }

  $("info-sluit").addEventListener("click", () => $("info-dialog").close());
  $("info-knop-bewerk").addEventListener("click", () => {
    $("info-tekst").value = huidig.tekst;
    $("info-lees").hidden = true;
    $("info-bewerk").hidden = false;
    $("info-knop-bewerk").hidden = true;
    $("info-knop-opslaan").hidden = false;
    $("info-tekst").focus();
  });
  $("info-knop-opslaan").addEventListener("click", () => bewaar($("info-tekst").value));
  $("info-aanvul-form").addEventListener("submit", event => {
    event.preventDefault();
    const regel = $("info-aanvul").value.trim();
    if (!regel) { $("info-aanvul").focus(); return; }
    const d = new Date();
    const datum = `${d.getDate()}-${d.getMonth() + 1}-${d.getFullYear()}`;
    let tekst = !$("info-bewerk").hidden ? $("info-tekst").value : huidig.tekst;
    if (!/\n\s*AANVULLINGEN\s*\n/.test(`\n${tekst}\n`)) tekst = `${tekst.replace(/\s+$/, "")}\n\n\nAANVULLINGEN\n`;
    tekst = `${tekst.replace(/\s+$/, "")}\n- ${datum}: ${regel}\n`;
    $("info-aanvul").value = "";
    bewaar(tekst);
  });

  window.WorkplaceInfo = { open, knop };
})();
