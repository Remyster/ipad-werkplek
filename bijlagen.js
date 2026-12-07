(function () {
  "use strict";
  // 📎 Bijlagen (v79, vervangt "Je week"): WIK's, sondegidsen en testkit-overzichten.
  // Bron: tabel werkplek_bijlagen (eigenaar_only). Bij het openen van de tab wordt elke bijlage die
  // nog niet in de PDF-bibliotheek staat daar één keer in gezet, in de map "Bijlagen". Daarna leest hij
  // als elke andere PDF: eigen lezer, offline, en via de sync op je andere apparaten.
  // De rijen in werkplek_bijlagen blijven staan; hier wordt niets gewist.
  const $ = id => document.getElementById(id);
  if (!$("bijlagen")) return;
  const FOLDER = "Bijlagen";
  const W = () => window.WorkplaceWriting;
  const L = () => window.WorkplaceLibrary;
  const H = () => window.WorkplaceWerkhub;
  const say = text => { $("bl-status").textContent = text; };
  const norm = value => String(value || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const ready = () => W() && typeof W().libraryList === "function";

  const GROEPEN = [
    ["wik", "⚠️ Chemicaliën (WIK)", "Werkplekinstructiekaarten: gevaren, bescherming, eerste hulp, morsen."],
    ["sondes", "🔬 Sondes (Hach Intellical)", "Kalibreren, controleren, opslag en wat je moet kopen."],
    ["testkits", "🧪 Testkits", "Hach LCK-reagentia: gevaren per kit."],
    ["overig", "📎 Overig", ""]
  ];
  function groepVan(name) {
    const n = norm(name);
    if (/^wik\b/.test(n)) return "wik";
    if (/testkit|\blck\b/.test(n)) return "testkits";
    if (/sonde|\bise|ldo|phc|mtc|intellical/.test(n)) return "sondes";
    return "overig";
  }
  const schoon = name => String(name).replace(/\.pdf$/i, "").replace(/^WIK\s+/i, "");

  const items = () => W().libraryList().filter(item => item.folderTitle === FOLDER);

  // Eén keer per naam importeren, ook als twee tikken tegelijk komen.
  let bezig = false;
  async function importeer() {
    if (bezig || !ready()) return;
    bezig = true;
    try {
      let rijen;
      try { rijen = await H().call("werkplek_bijlagen?select=id,naam&order=naam.asc"); }
      catch (error) { say(/login|Log/i.test(error.message) ? "Log in bij WerkHub (op Vandaag) om je bijlagen op te halen." : error.message); return; }
      const aanwezig = new Set(items().map(item => norm(item.name)));
      const nieuw = (rijen || []).filter(rij => !aanwezig.has(norm(rij.naam)));
      if (!nieuw.length) { say(""); return; }
      const folderId = W().ensureFolder(FOLDER);
      const mis = [];
      for (const [index, rij] of nieuw.entries()) {
        say(`Bijlagen ophalen: ${index + 1} van ${nieuw.length} (${schoon(rij.naam)})…`);
        try {
          const [volledig] = await H().call(`werkplek_bijlagen?select=naam,mime,data&id=eq.${encodeURIComponent(rij.id)}`);
          const bytes = Uint8Array.from(atob(volledig.data), c => c.charCodeAt(0));
          await W().libraryAdd(new File([bytes], volledig.naam, { type: volledig.mime || "application/pdf" }), folderId);
          render();
        } catch (error) { mis.push(`${rij.naam}: ${error.message || error}`); }
      }
      say(mis.length ? `Niet gelukt: ${mis.join("; ")}` : `${nieuw.length} bijlage${nieuw.length === 1 ? "" : "n"} binnengehaald.`);
    } finally { bezig = false; render(); }
  }

  function render() {
    if (!ready()) return;
    const query = norm($("bl-search").value.trim());
    const gevonden = items().filter(item => !query || norm(item.name).includes(query))
      .sort((a, b) => a.name.localeCompare(b.name, "nl", { numeric: true }));
    const list = $("bl-list");
    if (!gevonden.length) {
      list.replaceChildren(Object.assign(document.createElement("p"), { className: "smart-empty",
        textContent: query ? "Niets gevonden." : "Nog geen bijlagen. Ze worden opgehaald zodra je bent ingelogd bij WerkHub." }));
      return;
    }
    const blokken = [];
    for (const [key, titel, uitleg] of GROEPEN) {
      const hier = gevonden.filter(item => groepVan(item.name) === key);
      if (!hier.length) continue;
      const blok = document.createElement("section");
      blok.className = "bl-groep";
      const kop = document.createElement("h3");
      kop.append(titel, Object.assign(document.createElement("span"), { className: "bl-aantal", textContent: ` ${hier.length}` }));
      blok.append(kop);
      if (uitleg) blok.append(Object.assign(document.createElement("p"), { className: "bl-uitleg", textContent: uitleg }));
      const raster = document.createElement("div");
      raster.className = "bl-raster";
      for (const item of hier) {
        const knop = Object.assign(document.createElement("button"), { type: "button", className: `bl-tegel bl-${key}`, title: "Lezen" });
        knop.append(Object.assign(document.createElement("strong"), { textContent: schoon(item.name) }));
        if (item.pages) knop.append(Object.assign(document.createElement("small"), { textContent: `${item.pages} p.` }));
        knop.addEventListener("click", () => L().read(item));
        raster.append(knop);
      }
      blok.append(raster);
      blokken.push(blok);
    }
    list.replaceChildren(...blokken);
  }

  async function voegToe(files) {
    if (!files.length) return;
    const folderId = W().ensureFolder(FOLDER);
    $("bl-add").disabled = true;
    const mis = [];
    try {
      for (const [index, file] of files.entries()) {
        say(`${files.length > 1 ? `${index + 1} van ${files.length}: ` : ""}${file.name} verwerken…`);
        try { await W().libraryAdd(file, folderId); } catch (error) { mis.push(`${file.name}: ${error.message}`); }
      }
      render();
      say(mis.length ? `Niet gelukt: ${mis.join("; ")}` : `Toegevoegd. Staat ook op je andere apparaten.`);
    } finally { $("bl-add").disabled = false; }
  }

  $("bl-add").addEventListener("click", () => { $("bl-file").value = ""; $("bl-file").click(); });
  $("bl-file").addEventListener("change", () => { const files = [...$("bl-file").files]; $("bl-file").value = ""; voegToe(files).catch(error => say(error.message)); });
  $("bl-search").addEventListener("input", render);
  document.addEventListener("library-changed", render);
  document.addEventListener("werkplek-tab", event => { if (event.detail === "bijlagen") { render(); importeer(); } });
  window.WorkplaceBijlagen = { render, importeer, groepVan };
})();
