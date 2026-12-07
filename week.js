(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const iso = date => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
  const plusDays = (date, n) => { const d = new Date(date); d.setDate(d.getDate() + n); return d; };

  // ---- Vandaag: WerkHub, AI Hub of allebei onder elkaar ----
  // Eerder stonden ze altijd naast elkaar en waren ze op een iPad allebei te smal.
  // De keuze blijft per apparaat bewaard; de AI Hub laadt pas als je hem echt kiest.
  const HUB_KEY = "remy-ipad-hub-keuze";
  const AI_HUB_URL = "https://remyster.github.io/ai-hub-remy/";
  function showHub(choice) {
    if (!["werkhub", "aihub", "beide"].includes(choice)) choice = "werkhub";
    $("hub-panel-werkhub").hidden = choice === "aihub";
    $("hub-panel-aihub").hidden = choice === "werkhub";
    if (choice !== "werkhub") {
      const frame = $("hub-frame");
      if (frame && !frame.getAttribute("src")) frame.src = AI_HUB_URL;
    }
    document.querySelectorAll("[data-hub]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.hub === choice)));
    try { localStorage.setItem(HUB_KEY, choice); } catch (error) { /* alleen gemak */ }
  }
  document.querySelectorAll("[data-hub]").forEach(button => button.addEventListener("click", () => showHub(button.dataset.hub)));
  let savedHub = "werkhub";
  try { savedHub = localStorage.getItem(HUB_KEY) || "werkhub"; } catch (error) { /* standaard WerkHub */ }
  showHub(savedHub);

  // ⛶ Volledig scherm: het hub-paneel over het hele scherm, met ✕ Sluiten (en Esc) om terug te gaan.
  // Gewoon een vaste laag in de pagina, geen browser-fullscreen: die werkt op de iPad niet overal
  // en zou je uit de Werkplek-app gooien. De iframe blijft dezelfde, dus WerkHub herlaadt niet.
  function volScherm(id, aan) {
    const paneel = $(id);
    if (!paneel) return;
    document.querySelectorAll(".task-panel.hub-vol").forEach(p => { if (p !== paneel) { p.classList.remove("hub-vol"); } });
    paneel.classList.toggle("hub-vol", aan);
    document.body.classList.toggle("hub-vol-open", aan);
    paneel.querySelectorAll(".hub-vol-knop").forEach(knop => { knop.textContent = aan ? "✕ Sluiten" : "⛶ Volledig scherm"; });
    if (aan) paneel.hidden = false;
  }
  document.querySelectorAll(".hub-vol-knop").forEach(knop => knop.addEventListener("click", () => {
    const paneel = $(knop.dataset.vol);
    if (knop.dataset.vol === "hub-panel-aihub") { const frame = $("hub-frame"); if (frame && !frame.getAttribute("src")) frame.src = AI_HUB_URL; }
    volScherm(knop.dataset.vol, !paneel.classList.contains("hub-vol"));
  }));
  document.addEventListener("keydown", event => {
    const open = document.querySelector(".task-panel.hub-vol");
    if (event.key === "Escape" && open) volScherm(open.id, false);
  });
  document.addEventListener("werkplek-tab", () => { const open = document.querySelector(".task-panel.hub-vol"); if (open) volScherm(open.id, false); });

  // "Je week" is weg (v79): Remy keek er nooit naar. Op die plek staat nu 📎 Bijlagen (bijlagen.js).
  window.WorkplaceWeek = { showHub };
})();
