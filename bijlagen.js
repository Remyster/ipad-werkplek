(function () {
  "use strict";
  // 📎 Bijlagen (v79; sinds v82 in de tab 📘 Werkdocumenten): WIK's, sondegidsen en testkit-overzichten.
  // Bron: tabel werkplek_bijlagen (eigenaar_only). Bij het openen van de tab wordt elke bijlage die
  // nog niet in de PDF-bibliotheek staat daar één keer in gezet, in de map "Bijlagen". Daarna leest hij
  // als elke andere PDF: eigen lezer, offline, en via de sync op je andere apparaten.
  // De rijen in werkplek_bijlagen blijven staan; hier wordt niets gewist.
  const $ = id => document.getElementById(id);
  if (!$("werk")) return;
  const FOLDER = "Bijlagen";
  const W = () => window.WorkplaceWriting;
  const L = () => window.WorkplaceLibrary;
  const H = () => window.WorkplaceWerkhub;
  const say = text => { $("wb-status").textContent = text; };
  const norm = value => String(value || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const ready = () => W() && typeof W().libraryList === "function";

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

  const render = () => window.WorkplaceWerkbeschrijvingen?.render?.();

  document.addEventListener("werkplek-tab", event => { if (event.detail === "werk") importeer(); });
  window.WorkplaceBijlagen = { importeer };
})();
