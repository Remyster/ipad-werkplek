// 📅 Plan: een Gepland-taak een dag (en eventueel een tijd) geven, hier in de Werkplek zelf.
// Schrijft deadline + begin_tijd in de WerkHub-taak. Bewust géén Google Agenda of Outlook:
// Remy's werk-Outlook is dicht, en in welke agenda iets komt bepaalt hij zelf.
(() => {
  const H = () => window.WorkplaceWerkhub;
  const $ = id => document.getElementById(id);
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const plus = n => { const d = new Date(); d.setDate(d.getDate() + n); return d; };
  const lang = s => new Date(s + "T12:00:00").toLocaleDateString("nl-NL", { weekday: "long", day: "numeric", month: "long" });
  let taak = null, klaar = null;

  function dagKnoppen() {
    const maandag = (() => { const d = new Date(); d.setDate(d.getDate() + ((8 - d.getDay()) % 7 || 7)); return d; })();
    const keuzes = [["Vandaag", plus(0)], ["Morgen", plus(1)], ["Overmorgen", plus(2)], ["Volgende week", maandag]];
    $("plan-dagen").replaceChildren(...keuzes.map(([label, d]) => {
      const b = Object.assign(document.createElement("button"), { type: "button", textContent: label, title: lang(iso(d)) });
      b.dataset.datum = iso(d);
      b.addEventListener("click", () => { $("plan-datum").value = iso(d); toon(); });
      return b;
    }));
  }

  function toon() {
    const d = $("plan-datum").value, t = $("plan-tijd").value;
    $("plan-samen").textContent = d ? `${lang(d)}${t ? " om " + t : ""}` : "Kies een dag.";
    $("plan-opslaan").disabled = !d;
    for (const b of $("plan-dagen").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.datum === d));
    for (const b of $("plan-tijden").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.tijd === t));
  }

  function open(task, onKlaar) {
    taak = task; klaar = onKlaar;
    $("plan-taak").textContent = task.titel;
    $("plan-datum").value = task.deadline || "";
    $("plan-datum").min = iso(new Date());
    $("plan-tijd").value = task.begin_tijd ? String(task.begin_tijd).slice(0, 5) : "";
    $("plan-fout").textContent = "";
    dagKnoppen(); toon();
    $("plan-dialog").showModal();
  }

  async function opslaan() {
    const deadline = $("plan-datum").value, tijd = $("plan-tijd").value || null;
    if (!taak || !deadline) return;
    $("plan-opslaan").disabled = true;
    try {
      await H().call(`work_tasks?id=eq.${encodeURIComponent(taak.id)}`, { method: "PATCH", headers: { Prefer: "return=minimal" },
        body: JSON.stringify({ deadline, begin_tijd: tijd, updated_at: new Date().toISOString() }) });
      $("plan-dialog").close();
      klaar?.(`📅 ${taak.titel}: ${lang(deadline)}${tijd ? " om " + tijd : ""}`);
    } catch (e) {
      $("plan-fout").textContent = `Opslaan lukte niet: ${e.message || e}`;
      $("plan-opslaan").disabled = false;
    }
  }

  $("plan-datum")?.addEventListener("input", toon);
  $("plan-tijd")?.addEventListener("input", toon);
  $("plan-tijden")?.addEventListener("click", e => {
    const b = e.target.closest("button[data-tijd]"); if (!b) return;
    $("plan-tijd").value = b.dataset.tijd; toon();
  });
  $("plan-datum")?.addEventListener("click", e => { try { e.target.showPicker?.(); } catch { /* niet overal */ } });
  $("plan-tijd")?.addEventListener("click", e => { try { e.target.showPicker?.(); } catch { /* niet overal */ } });
  $("plan-opslaan")?.addEventListener("click", opslaan);
  $("plan-sluit")?.addEventListener("click", () => $("plan-dialog").close());
  window.WorkplacePlan = { open };
})();
