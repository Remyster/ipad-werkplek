// 🛒 Werk kopen: dezelfde kooplijst als in WerkHub (work_items, categorie "kopen").
// Wat je inspreekt met "kopen werk" (horloge, NotitieHub) komt hier ook.
// ✓ Gekocht doet hetzelfde als in WerkHub: gesorteerd = true, er wordt niks gewist.
(() => {
  const H = () => window.WorkplaceWerkhub;
  const $ = id => document.getElementById(id);
  let items = [];
  let laatstGekocht = null;

  function esc(t) { return String(t ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
  function status(t) { const s = $("koop-status"); if (s) s.innerHTML = t; }

  function render() {
    const lijst = $("koop-lijst"); if (!lijst) return;
    $("koop-aantal").textContent = items.length ? String(items.length) : "";
    lijst.innerHTML = items.length
      ? items.map(it => `<li><span>${esc(it.tekst)}</span><button type="button" data-id="${esc(it.id)}" aria-label="Gekocht">✓ Gekocht</button></li>`).join("")
      : '<li class="koop-leeg">Niks te kopen.</li>';
  }

  async function laad() {
    if (!H()?.call) return;
    try {
      items = await H().call("work_items?select=id,tekst,created_at&categorie=eq.kopen&gesorteerd=eq.false&order=created_at.desc&limit=60") || [];
      render();
    } catch (e) { status(`Kooplijst laden lukte niet: ${esc(e.message)}`); }
  }

  async function gekocht(id) {
    const it = items.find(x => x.id === id); if (!it) return;
    items = items.filter(x => x.id !== id); render();
    try {
      await H().call(`work_items?id=eq.${encodeURIComponent(id)}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ gesorteerd: true }) });
      laatstGekocht = it;
      status(`✓ ${esc(it.tekst)} gekocht. <button type="button" id="koop-terug">Ongedaan</button>`);
    } catch (e) { items.unshift(it); render(); status(`Mislukt: ${esc(e.message)}`); }
  }

  async function terug() {
    const it = laatstGekocht; if (!it) return; laatstGekocht = null;
    try {
      await H().call(`work_items?id=eq.${encodeURIComponent(it.id)}`, { method: "PATCH", headers: { Prefer: "return=minimal" }, body: JSON.stringify({ gesorteerd: false }) });
      status(""); laad();
    } catch (e) { status(`Terugzetten mislukt: ${esc(e.message)}`); }
  }

  async function voegToe(tekst) {
    tekst = tekst.trim().slice(0, 1000); if (!tekst) return;
    try {
      await H().call("work_items", { method: "POST", headers: { Prefer: "return=minimal" },
        body: JSON.stringify([{ type: "tekst", tekst, urgent: false, categorie: "kopen", gesorteerd: false, verwerkt_als: "kopen" }]) });
      status(""); laad();
    } catch (e) { status(`Toevoegen mislukt: ${esc(e.message)}`); }
  }

  document.addEventListener("click", e => {
    const b = e.target.closest("#koop-lijst button[data-id]"); if (b) gekocht(b.dataset.id);
    if (e.target.id === "koop-terug") terug();
  });
  $("koop-form")?.addEventListener("submit", e => {
    e.preventDefault(); const v = $("koop-tekst"); voegToe(v.value); v.value = "";
  });
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") laad(); });
  setTimeout(laad, 300);
  window.WorkplaceKoop = { laad };
})();
