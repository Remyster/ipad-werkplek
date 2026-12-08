(function () {
  "use strict";
  // 🏠 Uit je AI Hub (v84): de Werkplek, WerkHub en de AI Hub zijn één geheel met één login.
  // Deze kaart op Vandaag laat zien wat er in de AI Hub-weekplanner voor vandaag staat
  // (afvinken werkt, net als in de hub), en heeft een vak voor een snelle brain dump
  // (komt in de AI Hub en NotitieHub bij je dumps). Zelfde tabellen, zelfde account.
  // Hier wordt niets gewist: afvinken is een PATCH op klaar, een dump is een nieuwe rij.
  const $ = id => document.getElementById(id);
  const card = $("thuis-card");
  if (!card) return;
  const H = () => window.WorkplaceWerkhub;
  const LOKAAL = "remy-ipad-thuis-v1";
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const say = text => { $("thuis-status").textContent = text; };
  let items = [];

  try { const k = JSON.parse(localStorage.getItem(LOKAAL) || "null"); if (k && k.datum === iso(new Date())) items = k.items || []; } catch (e) { /* */ }

  function render() {
    const lijst = $("thuis-lijst");
    lijst.replaceChildren();
    if (!items.length) {
      lijst.append(Object.assign(document.createElement("li"), { className: "thuis-leeg", textContent: "Niks gepland in je AI Hub voor vandaag." }));
    }
    for (const item of items) {
      const li = document.createElement("li");
      li.className = item.klaar ? "klaar" : "";
      const label = document.createElement("label");
      const box = Object.assign(document.createElement("input"), { type: "checkbox", checked: !!item.klaar });
      box.addEventListener("change", () => vink(item, box.checked));
      const tekst = document.createElement("span");
      if (item.tijd) tekst.append(Object.assign(document.createElement("b"), { textContent: String(item.tijd).slice(0, 5) + " " }));
      tekst.append(document.createTextNode(item.tekst || ""));
      label.append(box, tekst);
      li.append(label);
      lijst.append(li);
    }
    const open = items.filter(i => !i.klaar).length;
    $("thuis-samen").textContent = items.length ? `${open} van ${items.length} open` : "";
  }

  async function laad() {
    try {
      const rijen = await H().call(`weekplanner_items?datum=eq.${iso(new Date())}&select=id,tijd,tekst,klaar,categorie&order=klaar,tijd.asc.nullslast,volgorde`);
      items = Array.isArray(rijen) ? rijen : [];
      try { localStorage.setItem(LOKAAL, JSON.stringify({ datum: iso(new Date()), items })); } catch (e) { /* */ }
      say("");
    } catch (error) {
      say(/login|Log/i.test(error.message) ? "Log in (WerkHub op Vandaag of de AI Hub) om je planning te zien." : error.message);
    }
    render();
  }

  async function vink(item, klaar) {
    const oud = item.klaar;
    item.klaar = klaar;
    render();
    try {
      await H().call(`weekplanner_items?id=eq.${encodeURIComponent(item.id)}`, { method: "PATCH", body: JSON.stringify({ klaar }), headers: { Prefer: "return=minimal" } });
    } catch (error) {
      item.klaar = oud;
      render();
      say("Afvinken lukte niet: " + error.message);
    }
  }

  $("thuis-dump-form").addEventListener("submit", async event => {
    event.preventDefault();
    const veld = $("thuis-dump");
    const tekst = veld.value.trim();
    if (!tekst) return;
    const knop = $("thuis-dump-knop");
    knop.disabled = true;
    say("💭 Opslaan…");
    try {
      await H().call("brain_dumps", { method: "POST", body: JSON.stringify({ tekst: tekst.slice(0, 4000), status: "nieuw" }), headers: { Prefer: "return=minimal" } });
      veld.value = "";
      say("💭 Staat bij je brain dumps in de AI Hub.");
      setTimeout(() => { if ($("thuis-status").textContent.startsWith("💭 Staat")) say(""); }, 4000);
    } catch (error) {
      say("Dump opslaan lukte niet, je tekst staat er nog: " + error.message);
    } finally { knop.disabled = false; }
  });

  render();
  // Even wachten tot de login (via WerkHub of de AI Hub) klaar is.
  setTimeout(laad, 1200);
  document.addEventListener("visibilitychange", () => { if (!document.hidden) laad(); });
  document.addEventListener("werkplek-tab", event => { if (event.detail === "today") laad(); });
  window.WorkplaceThuis = { laad };
})();
