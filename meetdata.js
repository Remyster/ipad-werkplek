(function () {
  "use strict";
  // 📈 Meetdata: LWS-metingen met de Kor-sonde (YSI EXO) uit de private repo DatabricksData.
  // Alleen lezen. Het bestand komt via de Supabase-functie werkplek-meetdata (daar staat het
  // GitHub-token); deze app ziet het token nooit. Laatste versie blijft op dit apparaat
  // bewaard, zodat het scherm ook zonder internet iets laat zien.
  const $ = id => document.getElementById(id);
  const ENDPOINT = "https://mdslvdrsggpksqrbtwci.supabase.co/functions/v1/werkplek-meetdata";
  const CACHE_KEY = "remy-ipad-meetdata-v1";
  const FILTER_KEY = "remy-ipad-meetdata-filter-v1";

  const PARAMS = [
    ["temp_c", "Temperatuur", "°C"], ["ph", "pH", ""], ["ph_mv", "pH mV", "mV"], ["ec_us_cm", "EC", "µS/cm"],
    ["spec_ec_us_cm", "Spec. EC", "µS/cm"], ["nlf_ec_us_cm", "nLF EC", "µS/cm"], ["tds_mg_l", "TDS", "mg/L"],
    ["sal_psu", "Saliniteit", "PSU"], ["troebelheid_fnu", "Troebelheid", "FNU"], ["tss_mg_l", "TSS", "mg/L"],
    ["chlorofyl_rfu", "Chlorofyl", "RFU"], ["phycocyanine_rfu", "Phycocyanine", "RFU"],
    ["barometer_mmhg", "Barometer", "mmHg"], ["hoogte_m", "Hoogte", "m"]
  ];
  const PARAM = Object.fromEntries(PARAMS.map(([key, label, unit]) => [key, { label, unit }]));
  const TABLE = ["temp_c", "ph", "ec_us_cm", "spec_ec_us_cm", "tds_mg_l", "troebelheid_fnu", "chlorofyl_rfu", "phycocyanine_rfu"];
  const COLORS = ["#2a6f97", "#d1495b", "#2e8b57", "#b38600", "#7b4bb7", "#d9730d", "#00838f", "#8f1d17", "#5c6b73", "#c2185b"];

  let rows = [], meta = null, loading = false, filter = readFilter();
  const esc = value => String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const natural = (a, b) => a.localeCompare(b, "nl", { numeric: true, sensitivity: "base" });

  function readFilter() {
    try { return { locaties: null, van: "", tot: "", param: "temp_c", ...JSON.parse(localStorage.getItem(FILTER_KEY) || "{}") }; }
    catch (error) { return { locaties: null, van: "", tot: "", param: "temp_c" }; }
  }
  function saveFilter() { try { localStorage.setItem(FILTER_KEY, JSON.stringify(filter)); } catch (error) { /* alleen gemak */ } }

  // ---- CSV lezen: ";" als scheidingsteken, BOM eraf, komma of punt als decimaal ----
  function splitLine(line) {
    const out = [];
    let cell = "", quoted = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (quoted) {
        if (c === '"' && line[i + 1] === '"') { cell += '"'; i++; }
        else if (c === '"') quoted = false;
        else cell += c;
      } else if (c === '"') quoted = true;
      else if (c === ";") { out.push(cell); cell = ""; }
      else cell += c;
    }
    out.push(cell);
    return out;
  }
  function parse(csv) {
    const lines = String(csv || "").replace(/^\uFEFF/, "").split(/\r?\n/).filter(line => line.trim());
    if (!lines.length) return [];
    const head = splitLine(lines[0]).map(name => name.trim());
    return lines.slice(1).map(line => {
      const cells = splitLine(line);
      const row = {};
      head.forEach((name, i) => { row[name] = (cells[i] ?? "").trim(); });
      for (const key of [...Object.keys(PARAM), "lat", "lon"]) {
        const value = row[key] === "" || row[key] === undefined ? NaN : Number(String(row[key]).replace(",", "."));
        row[key] = Number.isFinite(value) ? value : null;
      }
      row.when = `${row.datum || ""}T${(row.tijd || "00:00:00").slice(0, 8)}`;
      row.gps = row.lat !== null && row.lon !== null;
      return row;
    }).filter(row => /^\d{4}-\d{2}-\d{2}$/.test(row.datum));
  }

  // ---- Ophalen ----
  function loadCache() {
    try {
      const saved = JSON.parse(localStorage.getItem(CACHE_KEY) || "null");
      // Werkdata: de kopie op dit apparaat telt hooguit 7 dagen, daarna eerst opnieuw ophalen.
      if (saved && typeof saved.csv === "string" && Date.now() - Date.parse(saved.fetched) < 7 * 24 * 3600 * 1000) { meta = saved; rows = parse(saved.csv); }
    } catch (error) { /* geen cache */ }
  }
  async function refresh() {
    if (loading) return;
    loading = true;
    status("Meetdata ophalen…");
    try {
      const connections = window.WorkplaceConnections;
      if (!connections?.freshSession) throw new Error("Log eerst in (WerkHub-login) om de meetdata te lezen.");
      let token;
      try { token = await connections.freshSession(); }
      catch (error) { throw new Error("Log eerst in (WerkHub-login) om de meetdata te lezen."); }
      const response = await fetch(ENDPOINT, { cache: "no-store", credentials: "omit", headers: { Authorization: "Bearer " + token } });
      let body = null;
      try { body = await response.json(); } catch (error) { /* hieronder */ }
      if (response.status === 401) throw new Error("Je login is verlopen. Log opnieuw in.");
      if (response.status === 403) throw new Error("Dit account mag de meetdata niet lezen.");
      if (response.status === 503) throw new Error("Het GitHub-token is nog niet ingesteld bij Supabase (GITHUB_METINGEN_TOKEN).");
      if (response.status === 404) throw new Error("metingen.csv niet gevonden. Klopt het token (alleen DatabricksData, Contents: read)?");
      if (body?.code === "TOKEN") throw new Error("GitHub weigert het token. Verlopen? Maak een nieuw en zet het in Supabase.");
      if (!response.ok || !body || typeof body.csv !== "string") throw new Error(`Ophalen mislukt (HTTP ${response.status}).`);
      meta = { csv: body.csv, updated: body.updated || null, fetched: body.fetched || new Date().toISOString() };
      rows = parse(meta.csv);
      try { localStorage.setItem(CACHE_KEY, JSON.stringify(meta)); } catch (error) { /* te groot: dan alleen deze sessie */ }
      status("");
    } catch (error) {
      status(error.message || String(error), true);
    } finally {
      loading = false;
      render();
    }
  }
  function status(text, bad = false) {
    const el = $("meetdata-status");
    if (!el) return;
    el.textContent = text;
    el.classList.toggle("fout", !!bad);
    el.hidden = !text;
  }

  // ---- Kor-export toevoegen ----
  // Het bestand gaat via de Supabase-functie naar exports/ in de repo. Daar draait een GitHub
  // Action verwerk.py en werkt metingen.csv bij; daarna halen we hem hier opnieuw op.
  let nakijkTimers = [];
  async function upload(file) {
    if (!file) return;
    if (!/\.csv$/i.test(file.name)) { status("Kies het .csv-bestand dat Kor exporteert (geen .xlsx).", true); return; }
    if (file.size > 5 * 1024 * 1024) { status("Bestand is te groot (max 5 MB).", true); return; }
    status(`${file.name} versturen…`);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      const token = await window.WorkplaceConnections.freshSession();
      const response = await fetch(ENDPOINT, { method: "POST", cache: "no-store", credentials: "omit",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ name: file.name, data: btoa(bin) }) });
      let body = null;
      try { body = await response.json(); } catch (error) { /* hieronder */ }
      if (response.status === 409) throw new Error(`${file.name} staat er al in. Er is niets dubbel toegevoegd.`);
      if (body?.code === "NOTKOR") throw new Error("Dit lijkt geen Kor-export. Kies het .csv-bestand dat Kor zelf maakt.");
      if (body?.code === "READONLY" || body?.code === "TOKEN") throw new Error("Het GitHub-token mag nog niet schrijven. Zet bij het token Contents op 'Read and write'.");
      if (response.status === 401) throw new Error("Je login is verlopen. Log opnieuw in.");
      if (!response.ok) throw new Error(body?.error || `Versturen mislukt (HTTP ${response.status}).`);
      status(`✓ ${body.name} staat in GitHub. Over ongeveer een minuut is metingen.csv bijgewerkt; ik kijk vanzelf.`);
      nakijkTimers.forEach(clearTimeout);
      nakijkTimers = [60, 120, 240].map(s => setTimeout(refresh, s * 1000));
    } catch (error) {
      status(error.message || String(error), true);
    }
  }

  // ---- Filter ----
  const allLocations = () => [...new Set(rows.map(row => row.locatie).filter(Boolean))].sort(natural);
  function visible() {
    const chosen = filter.locaties ? new Set(filter.locaties) : null;
    return rows.filter(row => (!chosen || chosen.has(row.locatie)) &&
      (!filter.van || row.datum >= filter.van) && (!filter.tot || row.datum <= filter.tot))
      .sort((a, b) => b.when.localeCompare(a.when));
  }
  const fmt = (value, key) => {
    if (value === null || value === undefined) return "–";
    const digits = key === "ph" || key === "sal_psu" ? 2 : Math.abs(value) >= 100 ? 0 : Math.abs(value) >= 10 ? 1 : 2;
    return value.toLocaleString("nl-NL", { minimumFractionDigits: 0, maximumFractionDigits: digits });
  };

  // ---- Grafieken (gewone SVG, geen bibliotheek) ----
  function barChart(list, key) {
    const groups = new Map();
    for (const row of list) if (row[key] !== null) (groups.get(row.locatie) || groups.set(row.locatie, []).get(row.locatie)).push(row[key]);
    const bars = [...groups.entries()].sort((a, b) => natural(a[0], b[0]))
      .map(([loc, values]) => ({ loc, value: values.reduce((s, v) => s + v, 0) / values.length, n: values.length }));
    if (!bars.length) return `<p class="meetdata-leeg">Geen waarden voor ${esc(PARAM[key].label)} in deze selectie.</p>`;
    const max = Math.max(...bars.map(b => b.value)), min = Math.min(0, ...bars.map(b => b.value));
    const span = max - min || 1, rowH = 26, labelW = 78, valueW = 70, width = 560;
    const inner = width - labelW - valueW;
    const zero = labelW + (0 - min) / span * inner;
    const svgRows = bars.map((bar, i) => {
      const y = i * rowH + 4;
      const x1 = labelW + (Math.min(0, bar.value) - min) / span * inner;
      const w = Math.max(2, Math.abs(bar.value) / span * inner);
      return `<text x="${labelW - 8}" y="${y + 15}" text-anchor="end" class="md-as">${esc(bar.loc)}</text>` +
        `<rect x="${x1}" y="${y + 2}" width="${w}" height="${rowH - 10}" rx="3" class="md-staaf"><title>${esc(bar.loc)}: ${fmt(bar.value, key)} ${esc(PARAM[key].unit)}${bar.n > 1 ? ` (gemiddelde van ${bar.n})` : ""}</title></rect>` +
        `<text x="${x1 + w + 6}" y="${y + 15}" class="md-waarde">${fmt(bar.value, key)}${bar.n > 1 ? ` <tspan class="md-n">(${bar.n}×)</tspan>` : ""}</text>`;
    }).join("");
    const height = bars.length * rowH + 8;
    return `<svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(PARAM[key].label)} per locatie">` +
      (min < 0 ? `<line x1="${zero}" x2="${zero}" y1="0" y2="${height}" class="md-nul"/>` : "") + svgRows + `</svg>`;
  }

  function lineChart(list, key) {
    const points = list.filter(row => row[key] !== null).map(row => ({ t: Date.parse(row.when), v: row[key], loc: row.locatie, row }))
      .filter(p => Number.isFinite(p.t)).sort((a, b) => a.t - b.t);
    const days = new Set(points.map(p => p.row.datum));
    if (days.size < 2) return "";
    const width = 560, height = 220, left = 48, right = 12, top = 12, bottom = 28;
    const tMin = points[0].t, tMax = points[points.length - 1].t;
    let vMin = Math.min(...points.map(p => p.v)), vMax = Math.max(...points.map(p => p.v));
    if (vMin === vMax) { vMin -= 1; vMax += 1; }
    const pad = (vMax - vMin) * .08; vMin -= pad; vMax += pad;
    const x = t => left + (t - tMin) / (tMax - tMin || 1) * (width - left - right);
    const y = v => top + (1 - (v - vMin) / (vMax - vMin)) * (height - top - bottom);
    const locs = [...new Set(points.map(p => p.loc))].sort(natural);
    const series = locs.map((loc, i) => {
      const own = points.filter(p => p.loc === loc), color = COLORS[i % COLORS.length];
      const path = own.map((p, j) => `${j ? "L" : "M"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
      return `<path d="${path}" fill="none" stroke="${color}" stroke-width="2"/>` + own.map(p =>
        `<circle cx="${x(p.t).toFixed(1)}" cy="${y(p.v).toFixed(1)}" r="3.5" fill="${color}"><title>${esc(loc)} ${esc(p.row.datum)} ${esc(p.row.tijd)}: ${fmt(p.v, key)} ${esc(PARAM[key].unit)}</title></circle>`).join("");
    }).join("");
    const ticks = [0, .5, 1].map(f => vMin + (vMax - vMin) * f);
    const axis = ticks.map(v => `<line x1="${left}" x2="${width - right}" y1="${y(v)}" y2="${y(v)}" class="md-raster"/><text x="${left - 6}" y="${y(v) + 4}" text-anchor="end" class="md-as">${fmt(v, key)}</text>`).join("");
    const dateLabel = t => new Date(t).toLocaleDateString("nl-NL", { day: "numeric", month: "short" });
    const legend = locs.map((loc, i) => `<span><i style="background:${COLORS[i % COLORS.length]}"></i>${esc(loc)}</span>`).join("");
    return `<h4>Verloop in de tijd</h4><svg viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(PARAM[key].label)} in de tijd">${axis}` +
      `<text x="${left}" y="${height - 8}" class="md-as">${dateLabel(tMin)}</text><text x="${width - right}" y="${height - 8}" text-anchor="end" class="md-as">${dateLabel(tMax)}</text>` +
      `${series}</svg><div class="md-legenda">${legend}</div>`;
  }

  // ---- Tekenen ----
  function render() {
    const root = $("meetdata");
    if (!root || root.hidden) return;
    const locs = allLocations();
    const list = visible();
    const chosen = filter.locaties ? new Set(filter.locaties) : null;
    const dates = rows.map(row => row.datum).sort();
    $("meetdata-info").textContent = rows.length
      ? `${rows.length} metingen · ${dates[0]}${dates[0] !== dates[dates.length - 1] ? ` t/m ${dates[dates.length - 1]}` : ""}` +
        (meta?.updated ? ` · laatst bijgewerkt ${new Date(meta.updated).toLocaleString("nl-NL", { dateStyle: "medium", timeStyle: "short" })}` : "")
      : (loading ? "" : "Nog geen meetdata geladen.");
    $("meetdata-locaties").innerHTML = locs.map(loc =>
      `<button type="button" class="md-chip" data-loc="${esc(loc)}" aria-pressed="${!chosen || chosen.has(loc)}">${esc(loc)}</button>`).join("") +
      (locs.length ? `<button type="button" class="md-chip md-alle" data-loc-alle="1">${chosen ? "Alles" : "Niets"}</button>` : "");
    $("meetdata-van").value = filter.van || "";
    $("meetdata-tot").value = filter.tot || "";
    const select = $("meetdata-param");
    if (!select.options.length) select.innerHTML = PARAMS.map(([key, label, unit]) => `<option value="${key}">${esc(label)}${unit ? ` (${esc(unit)})` : ""}</option>`).join("");
    select.value = PARAM[filter.param] ? filter.param : "temp_c";
    const key = select.value;
    $("meetdata-aantal").textContent = rows.length ? `${list.length} van ${rows.length} metingen` : "";
    $("meetdata-grafiek").innerHTML = rows.length
      ? `<h4>${esc(PARAM[key].label)} per locatie${list.some((row, i) => list.findIndex(other => other.locatie === row.locatie) !== i) ? " (gemiddelde)" : ""}</h4>${barChart(list, key)}${lineChart(list, key)}`
      : "";
    const shown = list.slice(0, 400);
    $("meetdata-tabel").innerHTML = rows.length ? `<table><thead><tr><th>Datum</th><th>Tijd</th><th>Locatie</th>` +
      TABLE.map(k => `<th class="getal">${esc(PARAM[k].label)}${PARAM[k].unit ? `<small>${esc(PARAM[k].unit)}</small>` : ""}</th>`).join("") + `<th>GPS</th></tr></thead><tbody>` +
      shown.map((row, i) => `<tr data-rij="${i}"><td>${esc(row.datum)}</td><td>${esc((row.tijd || "").slice(0, 5))}</td><td><b>${esc(row.locatie)}</b></td>` +
        TABLE.map(k => `<td class="getal${k === key ? " md-actief" : ""}">${fmt(row[k], k)}</td>`).join("") +
        `<td>${row.gps ? "✓" : `<span class="md-geengps" title="${esc(row.opmerking || "geen GPS")}">geen</span>`}</td></tr>`).join("") +
      `</tbody></table>${list.length > shown.length ? `<p class="meetdata-leeg">Eerste ${shown.length} van ${list.length}; maak het filter kleiner.</p>` : ""}` : "";
    root._shown = shown;
  }

  function detail(row) {
    const box = $("meetdata-detail");
    const cells = PARAMS.map(([k, label, unit]) => `<dt>${esc(label)}</dt><dd>${fmt(row[k], k)} ${esc(unit)}</dd>`).join("");
    box.innerHTML = `<div class="md-detail-kop"><b>${esc(row.locatie)}</b> · ${esc(row.datum)} ${esc(row.tijd)}<button type="button" data-sluit="1" aria-label="Sluiten">✕</button></div>` +
      `<dl>${cells}<dt>GPS</dt><dd>${row.gps ? `<a href="https://www.google.com/maps?q=${row.lat},${row.lon}" target="_blank" rel="noopener">${row.lat}, ${row.lon}</a>` : esc(row.opmerking || "geen GPS")}</dd>` +
      `<dt>Gebruiker</dt><dd>${esc(row.gebruiker)}</dd><dt>Foutcode</dt><dd>${esc(row.foutcode)}</dd><dt>Bronbestand</dt><dd><small>${esc((() => { try { return decodeURIComponent(row.bronbestand || ""); } catch (error) { return row.bronbestand || ""; } })())}</small></dd>` +
      (row.opmerking ? `<dt>Opmerking</dt><dd>${esc(row.opmerking)}</dd>` : "") + `</dl>`;
    box.hidden = false;
  }

  function init() {
    const root = $("meetdata");
    if (!root) return;
    loadCache();
    $("meetdata-ververs").addEventListener("click", refresh);
    $("meetdata-upload")?.addEventListener("click", () => { $("meetdata-bestand").value = ""; $("meetdata-bestand").click(); });
    $("meetdata-bestand")?.addEventListener("change", () => upload($("meetdata-bestand").files[0]));
    $("meetdata-locaties").addEventListener("click", event => {
      const button = event.target.closest("button");
      if (!button) return;
      const all = allLocations();
      if (button.dataset.locAlle) filter.locaties = filter.locaties ? null : [];
      else {
        const set = new Set(filter.locaties || all);
        set.has(button.dataset.loc) ? set.delete(button.dataset.loc) : set.add(button.dataset.loc);
        filter.locaties = set.size === all.length ? null : [...set];
      }
      saveFilter(); render();
    });
    for (const id of ["meetdata-van", "meetdata-tot"]) $(id).addEventListener("change", () => {
      filter.van = $("meetdata-van").value; filter.tot = $("meetdata-tot").value; saveFilter(); render();
    });
    $("meetdata-wis-datum").addEventListener("click", () => { filter.van = ""; filter.tot = ""; saveFilter(); render(); });
    $("meetdata-param").addEventListener("change", () => { filter.param = $("meetdata-param").value; saveFilter(); render(); });
    $("meetdata-tabel").addEventListener("click", event => {
      const tr = event.target.closest("tr[data-rij]");
      if (tr && root._shown) detail(root._shown[Number(tr.dataset.rij)]);
    });
    $("meetdata-detail").addEventListener("click", event => { if (event.target.closest("[data-sluit]")) $("meetdata-detail").hidden = true; });
    document.addEventListener("werkplek-tab", event => {
      if (event.detail !== "meetdata") return;
      render();
      // Bij openen vers ophalen, hooguit eens per 5 minuten.
      const age = meta?.fetched ? Date.now() - Date.parse(meta.fetched) : Infinity;
      if (!(age < 5 * 60 * 1000)) refresh();
    });
  }

  window.WorkplaceMeetdata = { parse, refresh };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
