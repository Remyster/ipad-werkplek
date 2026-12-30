(function () {
  "use strict";
  const M = window.IpadModel;
  const $ = id => document.getElementById(id);
  let data;
  let blocked = false;
  let tool = "pen";
  let gesture = null;
  let redo = [];
  let undo = [];
  let frame = null;
  let livePoints = 0;
  let renderedWidth = 0;
  let renderedHeight = 0;
  let selection = null;
  let inkClipboard = { strokes: [], blocks: [] };
  let longPressTimer = null;
  let longPressOrigin = null;
  const boundsCache = new WeakMap();
  const touches = new Map();
  let pinch = null;
  let pdfImages = [];
  let pdfGeneration = 0;
  // Scherpe PDF-stukken bij inzoomen (alleen wat in beeld is, op schermresolutie).
  let sharpTiles = [], sharpKey = "", sharpTimer = null, sharpBusy = false;
  const emptyDiagnostics = () => ({ pen: 0, touch: 0, mouse: 0, other: 0, ignored: 0, cancelled: 0, last: "-", recent: [] });
  let diagnostics = emptyDiagnostics();

  function report(error) {
    console.error("iPad Werkplek:", error);
    $("error").hidden = false;
    $("error").textContent = error.message || String(error);
  }

  // Na een penstreek niet meteen alles wegschrijven maar 1 seconde bundelen: dat haalt de
  // hapering weg bij de volgende letter. persist() zelf (en verbergen/sluiten van de app)
  // schrijft altijd meteen alles wat nog openstaat.
  let persistTimer = null;
  function persistSoon() {
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => { persistTimer = null; persist(); }, 1000);
  }

  function persist() {
    clearTimeout(persistTimer);
    persistTimer = null;
    if (blocked) return false;
    try {
      window.WorkplaceStore.save(JSON.stringify(M.validate(data)));
      $("save-status").textContent = "Opgeslagen op dit apparaat.";
      window.WorkplaceSync?.markDirty();
      return true;
    } catch (error) {
      $("save-status").textContent = "Niet opgeslagen! Download een back-up.";
      report(error);
      return false;
    }

  }

  function active() { return data.documents.find(doc => doc.id === data.activeId); }
  function isMeasurement(doc = active()) { return !!doc.formType; }

  function context(id) {
    const ctx = $(id).getContext("2d");
    if (!ctx) throw new Error("Canvas tekenen is niet beschikbaar in deze browser.");
    return ctx;
  }

  function clear(id) {
    const ctx = context(id);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, $(id).width, $(id).height);
  }

  function strokeBounds(stroke) {
    let bounds = boundsCache.get(stroke);
    if (!bounds) {
      bounds = M.strokeBounds(stroke);
      boundsCache.set(stroke, bounds);
    }
    return bounds;
  }

  function worldContext(id) {
    const ctx = context(id);
    const rect = $("drawing").getBoundingClientRect();
    const ratio = $(id).width / rect.width;
    const { x, y, scale } = active().view;
    ctx.setTransform(ratio * scale, 0, 0, ratio * scale, -x * ratio * scale, -y * ratio * scale);
    return ctx;
  }

  // ---- Inkt (v24.4): vloeiende bochten en dikte per punt ----
  // Bochten: een kwadratische curve door de middens van de punten, met het punt zelf als
  // stuurpunt. Dikte: elk penpunt heeft een factor w (snelheid/druk); de streek wordt dan
  // getekend als een aaneenschakeling van "capsules" (twee cirkels plus hun raaklijnen) in
  // één gevuld pad. Zo zijn er geen knikjes of gaten, ook niet in scherpe haarspeldbochten.
  const inkCache = new WeakMap();
  // Vulpen-inkt staat standaard uit: dan schrijft de pen precies zoals vóór v24.4 (strak, vaste dikte).
  const INK_KEY = "remy-ipad-ink";
  let fountainInk = (() => { try { return localStorage.getItem(INK_KEY) === "vulpen"; } catch (error) { return false; } })();
  const smoothBrush = brush => brush === "pen" || brush === "fineliner" || brush === "marker";

  // Punten (met w) langs de vloeiende curve, fijn genoeg om als rechte stukjes te tekenen.
  function densify(points) {
    const out = [points[0]];
    const w = p => p.w || 1;
    const push = (x, y, width) => out.push({ x, y, w: width });
    const n = points.length - 1;
    for (let i = 1; i < n; i++) {
      const a = points[i - 1], b = points[i], c = points[i + 1];
      const sx = i === 1 ? a.x : (a.x + b.x) / 2, sy = i === 1 ? a.y : (a.y + b.y) / 2, sw = i === 1 ? w(a) : (w(a) + w(b)) / 2;
      const ex = (b.x + c.x) / 2, ey = (b.y + c.y) / 2, ew = (w(b) + w(c)) / 2;
      const steps = Math.max(1, Math.min(8, Math.ceil((Math.hypot(b.x - sx, b.y - sy) + Math.hypot(ex - b.x, ey - b.y)) / 3)));
      for (let k = 1; k <= steps; k++) {
        const t = k / steps, u = 1 - t;
        push(u * u * sx + 2 * u * t * b.x + t * t * ex, u * u * sy + 2 * u * t * b.y + t * t * ey, u * u * sw + 2 * u * t * w(b) + t * t * ew);
      }
    }
    const last = points[n];
    push(last.x, last.y, w(last));
    return out;
  }

  // Eén capsule tussen twee cirkels; altijd met oplopende hoeken, zodat alle capsules dezelfde
  // draairichting hebben en de vulling (nonzero) ze netjes samenvoegt.
  function addCapsule(path, a, ra, b, rb) {
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy);
    if (d <= Math.abs(ra - rb) + .01) {
      const big = ra >= rb ? a : b, r = Math.max(ra, rb);
      path.moveTo(big.x + r, big.y);
      path.arc(big.x, big.y, r, 0, Math.PI * 2);
      return;
    }
    const angle = Math.atan2(dy, dx), beta = Math.acos((ra - rb) / d);
    path.moveTo(a.x + ra * Math.cos(angle + beta), a.y + ra * Math.sin(angle + beta));
    path.arc(a.x, a.y, ra, angle + beta, angle - beta + Math.PI * 2);
    path.arc(b.x, b.y, rb, angle - beta, angle + beta);
    path.closePath();
  }

  function variablePath(points, width, path = new Path2D()) {
    const dense = densify(points);
    for (let i = 1; i < dense.length; i++) addCapsule(path, dense[i - 1], width / 2 * dense[i - 1].w, dense[i], width / 2 * dense[i].w);
    return path;
  }

  function smoothPath(points, path = new Path2D()) {
    path.moveTo(points[0].x, points[0].y);
    if (points.length === 2) { path.lineTo(points[1].x, points[1].y); return path; }
    for (let i = 1; i < points.length - 1; i++) {
      const b = points[i], c = points[i + 1];
      path.quadraticCurveTo(b.x, b.y, i === points.length - 2 ? c.x : (b.x + c.x) / 2, i === points.length - 2 ? c.y : (b.y + c.y) / 2);
    }
    return path;
  }

  const hasWidths = points => points.length > 1 && points[0].w !== undefined;

  // true = getekend; false = oude manier (stippel, markeerstift, vormen).
  function drawInk(ctx, stroke, from) {
    const brush = stroke.brush || "pen";
    const points = stroke.points;
    if (!fountainInk || !smoothBrush(brush) || stroke.shape || points.length < 2) return false;
    const variable = hasWidths(points);
    if (from > 0) {
      // Live tekenen: alleen de staart, met twee punten overlap zodat de curve aansluit.
      const tail = points.slice(Math.max(0, from - 3));
      if (tail.length < 2) return true;
      if (variable) ctx.fill(variablePath(tail, stroke.width));
      else ctx.stroke(smoothPath(tail));
      return true;
    }
    let cached = inkCache.get(points);
    if (!cached || cached.width !== stroke.width) {
      cached = { width: stroke.width, path: variable ? variablePath(points, stroke.width) : smoothPath(points) };
      inkCache.set(points, cached);
    }
    if (variable) ctx.fill(cached.path);
    else ctx.stroke(cached.path);
    return true;
  }

  // Inktdikte uit schrijfsnelheid (en echte pendruk als de pen die doorgeeft).
  // Snel = dunner, langzaam = voller, zoals bij een vulpen.
  function inkWidth(previous, sample, last) {
    let target = 1;
    if (last && last.t !== undefined && sample.timeStamp > last.t) {
      const speed = Math.hypot(sample.clientX - last.cx, sample.clientY - last.cy) / (sample.timeStamp - last.t);
      target = Math.max(.6, Math.min(1.3, 1.3 - .4 * speed));
    }
    const pressure = sample.pointerType === "pen" ? sample.pressure : 0;
    if (pressure > 0 && Math.abs(pressure - .5) > .02) target *= .6 + .8 * pressure;
    const value = previous * .7 + Math.max(.4, Math.min(1.6, target)) * .3;
    return Math.round(value * 100) / 100;
  }

  function drawStroke(ctx, stroke, from = 0) {
    ctx.save();
    ctx.strokeStyle = stroke.color;
    ctx.fillStyle = stroke.color;
    ctx.lineWidth = stroke.width;
    const brush = stroke.brush || "pen";
    ctx.globalAlpha = brush === "highlighter" ? .32 : 1;
    ctx.lineCap = brush === "highlighter" ? "square" : ["pen", "marker"].includes(brush) ? "round" : "butt";
    ctx.lineJoin = "round";
    ctx.setLineDash(brush === "dashed" ? [stroke.width * 3, stroke.width * 2] : []);
    let distance = 0;
    for (let i = 1; i < from; i++) distance += Math.hypot(stroke.points[i].x - stroke.points[i - 1].x, stroke.points[i].y - stroke.points[i - 1].y);
    ctx.lineDashOffset = -distance;
    const points = stroke.points;
    if (stroke.shape && points.length >= 2) {
      const a = points[0], b = points[points.length - 1];
      ctx.beginPath();
      if (stroke.shape === "line" || stroke.shape === "arrow") {
        ctx.moveTo(a.x, a.y);
        ctx.lineTo(b.x, b.y);
      } else if (stroke.shape === "rectangle") {
        ctx.rect(a.x, a.y, b.x - a.x, b.y - a.y);
      } else if (stroke.shape === "ellipse") {
        ctx.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2,
          Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2, 0, 0, Math.PI * 2);
      } else if (stroke.shape === "check") {
        ctx.moveTo(a.x, a.y + (b.y - a.y) * .55);
        ctx.lineTo(a.x + (b.x - a.x) * .38, b.y);
        ctx.lineTo(b.x, a.y);
      } else if (stroke.shape === "warning") {
        ctx.moveTo((a.x + b.x) / 2, a.y);
        ctx.lineTo(b.x, b.y);
        ctx.lineTo(a.x, b.y);
        ctx.closePath();
        ctx.moveTo((a.x + b.x) / 2, a.y + (b.y - a.y) * .3);
        ctx.lineTo((a.x + b.x) / 2, a.y + (b.y - a.y) * .68);
        ctx.moveTo((a.x + b.x) / 2, a.y + (b.y - a.y) * .82);
        ctx.lineTo((a.x + b.x) / 2, a.y + (b.y - a.y) * .84);
      } else if (stroke.shape === "star") {
        const centerX = (a.x + b.x) / 2, centerY = (a.y + b.y) / 2;
        const outer = Math.min(Math.abs(b.x - a.x), Math.abs(b.y - a.y)) / 2;
        for (let index = 0; index < 10; index++) {
          const angle = -Math.PI / 2 + index * Math.PI / 5;
          const radius = index % 2 ? outer * .42 : outer;
          const x = centerX + Math.cos(angle) * radius, y = centerY + Math.sin(angle) * radius;
          if (!index) ctx.moveTo(x, y); else ctx.lineTo(x, y);
        }
        ctx.closePath();
      }
      ctx.stroke();
      if (stroke.shape === "arrow") {
        const angle = Math.atan2(b.y - a.y, b.x - a.x);
        const size = Math.max(10, stroke.width * 4);
        ctx.beginPath();
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(b.x - Math.cos(angle - Math.PI / 6) * size, b.y - Math.sin(angle - Math.PI / 6) * size);
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(b.x - Math.cos(angle + Math.PI / 6) * size, b.y - Math.sin(angle + Math.PI / 6) * size);
        ctx.stroke();
      }
      ctx.restore();
      return;
    }
    if (from === 0 && (brush === "pen" || points.length === 1)) {
      ctx.beginPath();
      ctx.arc(points[0].x, points[0].y, stroke.width / 2 * (points[0].w || 1), 0, Math.PI * 2);
      ctx.fill();
    }
    if (drawInk(ctx, stroke, from)) { ctx.restore(); return; }
    if (points.length > 1) {
      ctx.beginPath();
      const start = Math.max(0, from - 1);
      ctx.moveTo(points[start].x, points[start].y);
      for (let i = start + 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
      ctx.stroke();
    }
    ctx.restore();
  }

  function drawLive() {
    if (gesture && gesture.stroke && livePoints < gesture.stroke.points.length) {
      drawStroke(worldContext("drawing"), gesture.stroke, livePoints);
      livePoints = gesture.stroke.points.length;
    }
    if (selection) drawSelectionOverlay();
    if (gesture && gesture.ring && (gesture.tool === "eraser" || gesture.tool === "scratch-eraser")) drawEraserRing();
  }

  // ---- v90: voorspelde inkt (zoals Freeform/PencilKit) ----
  // Het scherm loopt altijd een frame of twee achter op de pen. iPadOS geeft via
  // getPredictedEvents() een schatting van waar de pen zo meteen is. Dat stukje tekenen we op
  // een los laagje en vegen het bij elke beweging weer weg: het voelt alsof de inkt direct
  // uit de punt komt. Nooit opgeslagen, en hooguit ~20 px vooruit zodat het niet uit de bocht schiet.
  let predictionShown = false;
  const predictEnabled = (() => { try { return localStorage.getItem("remy-ipad-predict") !== "0"; } catch (error) { return true; } })();
  function clearPrediction() {
    if (!predictionShown || !$("predict-ink")) return;
    clear("predict-ink");
    predictionShown = false;
  }
  function drawPrediction(event) {
    clearPrediction();
    const stroke = gesture?.stroke;
    if (!predictEnabled || !stroke || stroke.shape || gesture.quickOpen || !$("predict-ink") || typeof event.getPredictedEvents !== "function") return;
    if (stroke.brush === "dashed" || stroke.brush === "highlighter") return;
    let predicted;
    try { predicted = event.getPredictedEvents(); } catch (error) { return; }
    if (!predicted || !predicted.length) return;
    const rect = $("drawing").getBoundingClientRect();
    const last = stroke.points[stroke.points.length - 1];
    const limit = 20 / active().view.scale;
    const ctx = worldContext("predict-ink");
    ctx.save();
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.width * (last.w || 1);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(last.x, last.y);
    for (const sample of predicted.slice(0, 4)) {
      const p = M.point(sample.clientX, sample.clientY, rect, active().view);
      const d = Math.hypot(p.x - last.x, p.y - last.y);
      if (d > limit) { ctx.lineTo(last.x + (p.x - last.x) * limit / d, last.y + (p.y - last.y) * limit / d); break; }
      ctx.lineTo(p.x, p.y);
    }
    ctx.stroke();
    ctx.restore();
    predictionShown = true;
  }

  // Eén keer per sessie (en nooit meer na "Niet meer zeggen"): uitleg als iPadOS de pen inslikte.
  let scribbleTipShown = false;
  function scribbleTip() {
    if (scribbleTipShown || (diagnostics.rescued || 0) < 2) return;
    try { if (localStorage.getItem("remy-ipad-scribble-tip") === "1") return; } catch (error) { /* gewoon tonen */ }
    scribbleTipShown = true;
    notify("iPadOS slikte net een paar keer je pen in; de app heeft het opgevangen. Gebeurt het vaak? Zet Scribble uit: Instellingen → Apple Pencil → Scribble.",
      "Niet meer zeggen", () => { try { localStorage.setItem("remy-ipad-scribble-tip", "1"); } catch (error) { /* alleen gemak */ } }, 15000);
  }

  // Cirkel op de gumgrootte rond de pen, zodat zichtbaar is wat de gum raakt.
  function drawEraserRing() {
    const canvas = $("drawing");
    const rect = canvas.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = canvas.width / rect.width;
    const ctx = context("drawing");
    const radius = Math.max(gesture.tool === "scratch-eraser" ? 12 : 3, gesture.eraserRadius);
    ctx.save();
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.setLineDash([]);
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.arc(gesture.ring.x - rect.left, gesture.ring.y - rect.top, radius, 0, Math.PI * 2);
    ctx.lineWidth = 3.5;
    ctx.strokeStyle = "rgb(255 255 255 / 85%)";
    ctx.stroke();
    ctx.lineWidth = 1.5;
    ctx.strokeStyle = "#af6700";
    ctx.stroke();
    ctx.restore();
  }

  function blockBounds(block) {
    const ctx = context("saved-drawing");
    ctx.save();
    ctx.font = "18px system-ui, sans-serif";
    const lines = textLines(ctx, block.text).length;
    ctx.restore();
    return { left: block.x - 8, top: block.y - 8, right: block.x + 608, bottom: block.y + lines * 24 + 8 };
  }

  function selectionBounds() {
    const strokes = selection?.indexes || [], blocks = selection?.blocks || [];
    if (!strokes.length && !blocks.length) return null;
    const all = [
      ...strokes.map(index => strokeBounds(active().strokes[index])),
      ...blocks.map(index => blockBounds(active().textBlocks[index]))
    ];
    return {
      left: Math.min(...all.map(value => value.left)),
      top: Math.min(...all.map(value => value.top)),
      right: Math.max(...all.map(value => value.right)),
      bottom: Math.max(...all.map(value => value.bottom))
    };
  }

  // Voor herkenning (v90): zwarte inkt op wit, markeerstift weg, en zo groot geschaald dat een
  // gewone letter ~40 pixels hoog is. Vroeger werd het hele blad op max 1600 px verkleind, en
  // dan kwam klein handschrift op een lang blad als kruimels bij Gemini aan.
  function readingScale(strokes) {
    const heights = strokes.filter(stroke => !stroke.shape && stroke.brush !== "highlighter")
      .map(stroke => { const b = strokeBounds(stroke); return b.bottom - b.top; }).filter(h => h > 1);
    if (!heights.length) return 2;
    return Math.max(1, Math.min(4, 40 / Math.max(4, percentile(heights, .6))));
  }

  function inkCanvas(strokes, options = {}) {
    if (options.reading) strokes = strokes.filter(stroke => stroke.brush !== "highlighter" && !stroke.box);
    if (!strokes.length) {
      const empty = document.createElement("canvas");
      empty.width = empty.height = 8;
      const emptyContext = empty.getContext("2d");
      emptyContext.fillStyle = "#ffffff";
      emptyContext.fillRect(0, 0, 8, 8);
      return empty;
    }
    const bounds = strokes.map(strokeBounds);
    const margin = 24;
    const c = options.clip;
    const left = Math.max(c ? c.left - 8 : -Infinity, Math.min(...bounds.map(value => value.left)) - margin);
    const top = Math.max(c ? c.top - 8 : -Infinity, Math.min(...bounds.map(value => value.top)) - margin);
    const right = Math.min(c ? c.right + 8 : Infinity, Math.max(...bounds.map(value => value.right)) + margin);
    const bottom = Math.min(c ? c.bottom + 8 : Infinity, Math.max(...bounds.map(value => value.bottom)) + margin);
    const worldWidth = Math.max(8, right - left);
    const worldHeight = Math.max(8, bottom - top);
    const scale = options.reading
      ? Math.min(readingScale(strokes), 2400 / Math.max(worldWidth, worldHeight))
      : Math.min(2, 1600 / Math.max(worldWidth, worldHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(8, Math.ceil(worldWidth * scale));
    canvas.height = Math.max(8, Math.ceil(worldHeight * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Handschriftvoorbeeld maken is niet beschikbaar.");
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.setTransform(scale, 0, 0, scale, -left * scale, -top * scale);
    if (options.clip) {
      ctx.beginPath();
      ctx.rect(options.clip.left, options.clip.top, options.clip.right - options.clip.left, options.clip.bottom - options.clip.top);
      ctx.clip();
    }
    for (const stroke of strokes) drawStroke(ctx, options.reading
      ? { ...stroke, color: "#111111", width: Math.max(1.6, Math.min(4, stroke.width)), brush: stroke.brush === "dashed" ? "pen" : stroke.brush }
      : stroke);
    canvas.inkWorld = { left, top, scale };
    return canvas;
  }

  // v95: een heel blad in stroken, zodat de letters op leesgrootte bij de AI aankomen. Tot v94 werd een
  // lang blad in één plaatje van 1600 punten geperst; letters van 25 werden dan 12 punten hoog.
  // Er wordt geknipt waar de minste inkt staat en een penstreek gaat altijd heel mee.
  function readingStrips(all) {
    const strokes = all.filter(stroke => stroke.brush !== "highlighter" && !stroke.box);
    if (!strokes.length) return [];
    const items = strokes.map(stroke => ({ stroke, b: strokeBounds(stroke) }));
    const breed = Math.max(...items.map(i => i.b.right)) - Math.min(...items.map(i => i.b.left)) + 48;
    const scale = Math.min(readingScale(strokes), 1600 / breed);
    const hoogte = Math.max(200, 1000 / scale);
    const eind = Math.max(...items.map(i => i.b.bottom));
    let top = Math.min(...items.map(i => i.b.top));
    const delen = [];
    while (top <= eind) {
      let snede = eind + 1;
      if (eind - top > hoogte) {
        let minst = Infinity;
        for (let y = top + hoogte * .55; y <= top + hoogte; y += 2) {
          const inkt = items.filter(i => i.b.top < y && i.b.bottom > y).length;
          if (inkt <= minst) { minst = inkt; snede = y; }
        }
      }
      const deel = items.filter(i => { const midden = (i.b.top + i.b.bottom) / 2; return midden >= top && midden < snede; });
      if (deel.length) delen.push(deel.map(i => i.stroke));
      top = snede;
    }
    return delen.map(deel => inkCanvas(deel, { reading: true }));
  }

  // Zwevend menu boven de lasso-selectie: kopieer, knip, taak, subtaak.
  function placeSelectionMenu(bounds) {
    const menu = $("selection-menu");
    if (!menu) return;
    if (!bounds || gesture?.moveSelection || gesture?.lassoPoints) { menu.hidden = true; return; }
    const { x, y, scale } = active().view;
    const surface = $("surface").getBoundingClientRect();
    menu.hidden = false;
    const width = menu.offsetWidth || 300, height = menu.offsetHeight || 48;
    const left = (bounds.left - x) * scale;
    let top = (bounds.top - y) * scale - height - 10;
    if (top < 6) top = (bounds.bottom - y) * scale + 10;
    menu.style.left = `${Math.max(6, Math.min(surface.width - width - 6, left))}px`;
    menu.style.top = `${Math.max(6, Math.min(surface.height - height - 6, top))}px`;
  }

  function drawSelectionOverlay() {
    const ctx = worldContext("drawing");
    const bounds = selectionBounds();
    placeSelectionMenu(bounds);
    if (!bounds && !selection?.lasso?.length) return;
    const scale = active().view.scale;
    ctx.save();
    ctx.strokeStyle = "#af6700";
    ctx.lineWidth = 2 / scale;
    ctx.setLineDash([8 / scale, 6 / scale]);
    if (bounds) {
      const width = bounds.right - bounds.left, height = bounds.bottom - bounds.top;
      ctx.fillStyle = "rgb(175 103 0 / 7%)";
      ctx.fillRect(bounds.left, bounds.top, width, height);
      ctx.strokeRect(bounds.left, bounds.top, width, height);
      ctx.setLineDash([]);
      ctx.fillStyle = "#af6700";
      const handle = 8 / scale; // groot genoeg om met vinger of pen vast te pakken
      for (const [x, y] of [[bounds.left, bounds.top], [bounds.right, bounds.top], [bounds.left, bounds.bottom], [bounds.right, bounds.bottom]]) {
        ctx.fillRect(x - handle, y - handle, handle * 2, handle * 2);
      }
    } else {
      ctx.beginPath();
      selection.lasso.forEach((point, index) => index ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y));
      ctx.closePath();
      ctx.fillStyle = "rgb(175 103 0 / 8%)";
      ctx.fill();
      ctx.stroke();
    }
    ctx.restore();
  }

  function hasSelection() {
    return !!(selection?.indexes?.length || selection?.blocks?.length);
  }

  function updateSelectionButtons() {
    const selected = hasSelection();
    $("selection-copy").disabled = !selected;
    $("selection-cut").disabled = !selected;
    $("selection-paste").disabled = !(inkClipboard.strokes.length || inkClipboard.blocks.length);
    if (!selected && $("selection-menu")) $("selection-menu").hidden = true;
  }

  // Wat zit er in de lasso: streken die voor minstens de helft binnen de lus liggen en
  // tekstblokken waarvan het midden erin ligt. Een tik (geen lus) kiest de streek of het blok eronder.
  function selectWithLasso(polygon) {
    const doc = active();
    const blocks = doc.textBlocks || [];
    const xs = polygon.map(point => point.x), ys = polygon.map(point => point.y);
    const size = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
    if (polygon.length < 3 || size < 8 / doc.view.scale) {
      const point = polygon[0];
      const reach = 10 / doc.view.scale;
      for (let index = doc.strokes.length - 1; index >= 0; index--) {
        const stroke = doc.strokes[index];
        if (M.intersectsBounds(strokeBounds(stroke), { left: point.x - reach, top: point.y - reach, right: point.x + reach, bottom: point.y + reach }) &&
            M.hitStroke(stroke, point, point, reach)) return { indexes: [index], blocks: [] };
      }
      for (let index = blocks.length - 1; index >= 0; index--) {
        const bounds = blockBounds(blocks[index]);
        if (point.x >= bounds.left && point.x <= bounds.right && point.y >= bounds.top && point.y <= bounds.bottom) return { indexes: [], blocks: [index] };
      }
      return null;
    }
    const box = { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
    const indexes = [];
    doc.strokes.forEach((stroke, index) => {
      if (M.intersectsBounds(strokeBounds(stroke), box) && M.strokeInsideFraction(stroke, polygon) >= .5) indexes.push(index);
    });
    const chosen = [];
    blocks.forEach((block, index) => {
      const bounds = blockBounds(block);
      if (M.pointInPolygon({ x: (bounds.left + bounds.right) / 2, y: (bounds.top + bounds.bottom) / 2 }, polygon)) chosen.push(index);
    });
    return indexes.length || chosen.length ? { indexes, blocks: chosen } : null;
  }

  function clearSelection() {
    selection = null;
    updateSelectionButtons();
    clear("drawing");
  }

  function textLines(ctx, text) {
    const lines = [];
    for (const paragraph of text.split("\n")) {
      let line = "";
      for (const char of paragraph) {
        if (line && ctx.measureText(line + char).width > 600) {
          lines.push(line);
          line = "";
        }
        line += char;
      }
      lines.push(line);
    }
    return lines;
  }

  function drawTextBlock(ctx, block) {
    ctx.font = "18px system-ui, sans-serif";
    ctx.textBaseline = "top";
    const lines = textLines(ctx, block.text);
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(block.x - 8, block.y - 8, 616, lines.length * 24 + 16);
    ctx.fillStyle = "#173c39";
    lines.forEach((line, index) => ctx.fillText(line, block.x, block.y + index * 24));
  }

  function snapshot(strokes = active().strokes, blocks = active().textBlocks || []) {
    return { strokes: strokes.slice(), textBlocks: blocks.slice() };
  }

  function restore(state) {
    active().strokes = state.strokes;
    active().textBlocks = state.textBlocks;
  }

  function updateControls() {
    $("zoom").textContent = `${Math.round(active().view.scale * 100)}%`;
    $("undo").disabled = !undo.length && !active().strokes.length;
    $("redo").disabled = !redo.length;
    const doc = active();
    const pages = doc.pages || 1;
    const page = Math.min(pages, Math.max(1, Math.floor((doc.view.y + 24) / 1144) + 1));
    $("page-number").textContent = doc.kind === "page" ? `${page} / ${pages}` : "Whiteboard";
    $("previous-page").disabled = doc.kind !== "page" || page === 1;
    $("next-page").disabled = doc.kind !== "page" || page === pages;
    $("add-page").disabled = doc.kind !== "page" || pages >= 200;
  }

  function updateDiagnostics() {
    $("input-diagnostics").textContent = `Laatste invoer: ${diagnostics.last}. Pen: ${diagnostics.pen}; touch: ${diagnostics.touch}; muis: ${diagnostics.mouse}; onbekend: ${diagnostics.other}; genegeerd: ${diagnostics.ignored}; onderbroken: ${diagnostics.cancelled}; gered (pen-loslaten of -neerzetten gemist): ${diagnostics.rescued || 0}. Alleen lokaal, niet opgeslagen.`;
    $("stroke-diagnostics").textContent = diagnostics.recent.length
      ? diagnostics.recent.map(item => `${item.type} / ${item.tool}: ${item.moves} bewegingen, ${item.samples} samples, ${item.points} tekenpunten; duur ${item.duration} ms; grootste ontvangstgat ${item.gap} ms; einde ${item.reason}.`).join("\n")
      : "Nog geen afgeronde streek. Maximaal de laatste 5; geen coordinaten of notitietekst.";
  }

  function endDiagnostics(old, reason) {
    const now = performance.now();
    diagnostics.recent.unshift({
      type: old.type || "onbekend", tool: old.tool,
      moves: old.metrics.moves, samples: old.metrics.samples,
      points: old.stroke ? old.stroke.points.length : 0,
      duration: Math.round(now - old.metrics.start),
      gap: Math.round(Math.max(old.metrics.gap, now - old.metrics.last)),
      reason
    });
    diagnostics.recent.length = Math.min(diagnostics.recent.length, 5);
    updateDiagnostics();
  }

  // Tekent achtergrond, PDF, inkt en tekstblokken die het gegeven gebied (wereldcoordinaten) raken.
  // ---- Typen op het blad (tool Tekst): werkt met elk toetsenbord, ook dat van je telefoon ----
  let textEdit = null; // { docId, index (-1 = nieuw), x, y }
  function openTextEditor(point) {
    const doc = active();
    if (!doc || isMeasurement(doc)) return;
    const blocks = doc.textBlocks || [];
    let index = -1;
    for (let i = blocks.length - 1; i >= 0; i--) {
      const b = blockBounds(blocks[i]);
      if (point.x >= b.left && point.x <= b.right && point.y >= b.top && point.y <= b.bottom) { index = i; break; }
    }
    if (index < 0 && blocks.length >= 100) { notify("Maximaal 100 tekstblokken per blad. Maak een nieuw blad."); return; }
    const x = index >= 0 ? blocks[index].x : point.x;
    const y = index >= 0 ? blocks[index].y : point.y - 12;
    textEdit = { docId: doc.id, index, x, y };
    const editor = $("text-editor");
    const { scale } = doc.view;
    const surface = $("surface").getBoundingClientRect();
    const left = (x - doc.view.x) * scale, top = (y - doc.view.y) * scale;
    editor.style.left = `${Math.max(4, Math.min(surface.width - 120, left))}px`;
    editor.style.top = `${Math.max(4, top)}px`;
    editor.style.fontSize = `${18 * scale}px`;
    editor.style.lineHeight = `${24 * scale}px`;
    editor.style.width = `${Math.max(160, Math.min(600 * scale, surface.width - Math.max(4, left) - 8))}px`;
    editor.value = index >= 0 ? blocks[index].text : "";
    editor.hidden = false;
    editor.style.height = "auto";
    editor.style.height = `${Math.max(editor.scrollHeight, 30 * scale)}px`;
    render();
    editor.focus();
    try { editor.setSelectionRange(editor.value.length, editor.value.length); } catch (error) { /* geen cursor */ }
  }
  function closeTextEditor(save = true) {
    if (!textEdit) return;
    const edit = textEdit;
    textEdit = null;
    const editor = $("text-editor");
    const text = editor.value.replace(/\s+$/, "");
    editor.hidden = true;
    editor.value = "";
    const doc = data.documents.find(item => item.id === edit.docId);
    if (doc && save) {
      const before = doc.textBlocks || [];
      const blocks = before.slice();
      let changed = false;
      if (edit.index >= 0 && edit.index < blocks.length) {
        if (!text.trim()) { blocks.splice(edit.index, 1); changed = true; }
        else if (blocks[edit.index].text !== text) { blocks[edit.index] = { ...blocks[edit.index], text: text.slice(0, 20000) }; changed = true; }
      } else if (text.trim()) {
        blocks.push({ text: text.slice(0, 20000), x: edit.x, y: edit.y });
        changed = true;
      }
      if (changed) {
        if (doc.id === data.activeId) remember(doc.strokes.slice(), before);
        doc.textBlocks = blocks;
        persist();
      }
    }
    if (doc && doc.id === data.activeId) render();
  }

  // Taakvakje: klein bolletje rechtsboven. Grijs = wacht op tekst, groen = taak in WerkHub, met vinkje = klaar.
  // Taakvakje: een rechthoek met stippellijn om alles wat bij de taak hoort. Zonder tekst nog
  // een lege strook van één regel, zodat je ziet waar je moet schrijven.
  function drawBoxFrame(ctx, doc, stroke) {
    if (stroke.box.done) return;
    const b = strokeBounds(stroke);
    const h = Math.max(20, b.bottom - b.top);
    let ink = [];
    try { ink = window.WorkplaceSmart?.regionStrokes ? window.WorkplaceSmart.regionStrokes(doc, stroke) : []; } catch (error) { ink = []; }
    let right, top = b.top, bottom = b.bottom;
    if (ink.length) {
      right = Math.max(...ink.map(item => strokeBounds(item).right));
      top = Math.min(top, ...ink.map(item => strokeBounds(item).top));
      bottom = Math.max(bottom, ...ink.map(item => strokeBounds(item).bottom));
    } else {
      right = doc.kind === "page" ? Math.max(b.right + 120, 790) : b.right + 480;
      top = b.top - h * .25;
      bottom = b.bottom + h * .25;
    }
    const pad = 6, left = b.left - pad;
    ctx.save();
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.strokeStyle = stroke.box.taskId ? "rgb(46 125 79 / 70%)" : "rgb(36 91 135 / 55%)";
    ctx.fillStyle = stroke.box.taskId ? "rgb(58 157 106 / 6%)" : "rgb(36 91 135 / 5%)";
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(left, top - pad, right + pad - left, bottom - top + pad * 2, 8);
    else ctx.rect(left, top - pad, right + pad - left, bottom - top + pad * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }

  function drawBoxBadge(ctx, stroke) {
    const bounds = strokeBounds(stroke);
    const r = 7;
    const x = bounds.right + 4, y = bounds.top - 4;
    ctx.save();
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fillStyle = stroke.box.done ? "#2e7d4f" : stroke.box.taskId ? "#3a9d6a" : "#ffffff";
    ctx.strokeStyle = stroke.box.taskId ? "#2e7d4f" : "#8ca49d";
    ctx.lineWidth = 1.5;
    ctx.fill();
    ctx.stroke();
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2;
    ctx.beginPath();
    if (stroke.box.done) { ctx.moveTo(x - 3.5, y); ctx.lineTo(x - 1, y + 3); ctx.lineTo(x + 4, y - 3); ctx.stroke(); }
    else if (stroke.box.taskId) { ctx.moveTo(x - 3, y + 3); ctx.lineTo(x + 3, y - 3); ctx.moveTo(x - 1, y - 3); ctx.lineTo(x + 3, y - 3); ctx.lineTo(x + 3, y + 1); ctx.stroke(); }
    ctx.restore();
  }

  // PDF-pagina's pas decoderen als ze in beeld komen; maximaal ~14 tegelijk in het geheugen.
  function decodePdfPage(page) {
    if (page.loading || !page.blob) return;
    page.loading = true;
    const generation = pdfGeneration;
    const done = image => {
      page.loading = false;
      if (generation !== pdfGeneration) { if (image && image.close) image.close(); return; }
      page.image = image;
      const loaded = pdfImages.filter(item => item.image);
      if (loaded.length > 14) {
        const doc = active();
        const center = doc.view.y + 500 / doc.view.scale;
        loaded.sort((a, b) => Math.abs(b.top - center) - Math.abs(a.top - center)).slice(0, loaded.length - 14).forEach(item => {
          if (item.image && item.image.close) item.image.close();
          item.image = null;
        });
      }
      scheduleRender();
    };
    if (typeof createImageBitmap === "function") {
      createImageBitmap(page.blob).then(done, () => { page.loading = false; });
    } else {
      const url = URL.createObjectURL(page.blob);
      const image = new Image();
      image.onload = () => { URL.revokeObjectURL(url); done(image); };
      image.onerror = () => { URL.revokeObjectURL(url); page.loading = false; };
      image.src = url;
    }
  }

  function paintScene(ctx, doc, viewport) {
    ctx.setLineDash([]);
    ctx.lineDashOffset = 0;
    if (doc.kind === "page") {
      const first = Math.max(0, Math.floor(viewport.top / 1144));
      const last = Math.min((doc.pages || 1) - 1, Math.floor(viewport.bottom / 1144));
      for (let page = first; page <= last; page++) {
        const top = page * 1144;
        ctx.strokeStyle = "#bbc9c5";
        ctx.lineWidth = 1;
        ctx.strokeRect(0, top, 800, 1120);
        ctx.strokeStyle = "#d9e1e5";
        ctx.beginPath();
        for (let y = 31; y < 1120; y += 32) {
          ctx.moveTo(0, top + y);
          ctx.lineTo(800, top + y);
        }
        ctx.stroke();
      }
    }
    for (const page of pdfImages) {
      if (page.top <= viewport.bottom && page.top + page.height >= viewport.top) {
        if (page.image) ctx.drawImage(page.image, 0, page.top, page.width, page.height);
        else decodePdfPage(page);
      }
    }
    for (const tile of sharpTiles) {
      if (tile.generation === pdfGeneration && M.intersectsBounds(tile.rect, viewport)) {
        ctx.drawImage(tile.canvas, tile.rect.left, tile.rect.top, tile.rect.right - tile.rect.left, tile.rect.bottom - tile.rect.top);
      }
    }
    // Eerst de rechthoeken van taakvakjes, zodat de inkt eroverheen valt.
    for (const stroke of doc.strokes) if (stroke.box && !stroke.box.done) drawBoxFrame(ctx, doc, stroke);
    for (const stroke of doc.strokes) {
      if (M.intersectsBounds(strokeBounds(stroke), viewport)) drawStroke(ctx, stroke);
    }
    for (const stroke of doc.strokes) {
      if (stroke.box && M.intersectsBounds(strokeBounds(stroke), viewport)) drawBoxBadge(ctx, stroke);
    }
    (doc.textBlocks || []).forEach((block, index) => {
      if (textEdit && textEdit.docId === doc.id && textEdit.index === index) return; // wordt nu getypt
      if (block.y <= viewport.bottom && block.y + 1000 >= viewport.top) drawTextBlock(ctx, block);
    });
  }

  // Alleen een klein stuk van de opgeslagen laag opnieuw tekenen (gum): veel sneller dan het hele blad.
  function renderRegion(box) {
    const doc = active();
    if (isMeasurement(doc)) return;
    const pad = 3;
    const region = { left: box.left - pad, top: box.top - pad, right: box.right + pad, bottom: box.bottom + pad };
    const ctx = worldContext("saved-drawing");
    ctx.save();
    ctx.beginPath();
    ctx.rect(region.left, region.top, region.right - region.left, region.bottom - region.top);
    ctx.clip();
    ctx.clearRect(region.left, region.top, region.right - region.left, region.bottom - region.top);
    paintScene(ctx, doc, region);
    ctx.restore();
  }

  let dirtyBox = null;
  function markDirty(box) {
    if (!box) return;
    dirtyBox = dirtyBox
      ? { left: Math.min(dirtyBox.left, box.left), top: Math.min(dirtyBox.top, box.top), right: Math.max(dirtyBox.right, box.right), bottom: Math.max(dirtyBox.bottom, box.bottom) }
      : { ...box };
  }

  // Zoomen/schuiven: eerst alleen het bestaande beeld meeschalen (CSS, vrijwel gratis), pas
  // als je even stilhoudt of loslaat wordt alles scherp opnieuw getekend.
  let renderedView = null, previewTimer = null;
  function previewView() {
    const base = renderedView, view = active().view, saved = $("saved-drawing");
    if (!base) { render(); return; }
    const k = view.scale / base.scale;
    saved.style.transformOrigin = "0 0";
    saved.style.transform = `translate(${(base.x - view.x) * view.scale}px, ${(base.y - view.y) * view.scale}px) scale(${k})`;
    clear("drawing");
    clearTimeout(previewTimer);
    previewTimer = setTimeout(() => { if (!gesture || !gesture.stroke) render(); }, 140);
  }

  function render() {
    frame = null;
    clearTimeout(previewTimer);
    $("saved-drawing").style.transform = "";
    const doc = active();
    if (isMeasurement(doc)) return;
    const rect = $("drawing").getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    renderedWidth = rect.width;
    renderedView = { ...doc.view };
    renderedHeight = rect.height;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    for (const id of ["drawing", "saved-drawing", ...($("predict-ink") ? ["predict-ink"] : [])]) {
      const width = Math.round(rect.width * ratio);
      const height = Math.round(rect.height * ratio);
      if ($(id).width !== width || $(id).height !== height) {
        $(id).width = width;
        $(id).height = height;
      }
      clear(id);
    }
    const ctx = worldContext("saved-drawing");
    paintScene(ctx, doc, {
      left: doc.view.x,
      top: doc.view.y,
      right: doc.view.x + rect.width / doc.view.scale,
      bottom: doc.view.y + rect.height / doc.view.scale
    });
    livePoints = 0;
    drawLive();
    updateControls();
    requestSharp();
  }

  // Ingezoomd op een PDF: na even stilhouden het zichtbare stuk scherp opnieuw tekenen vanuit de originele PDF.
  function requestSharp() {
    clearTimeout(sharpTimer);
    const doc = active();
    if (!doc || !doc.pdf || !pdfImages.length || !window.WorkplacePdf?.renderRegion) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    const density = doc.view.scale * ratio;
    const key = `${pdfGeneration}|${doc.view.x.toFixed(1)}|${doc.view.y.toFixed(1)}|${doc.view.scale.toFixed(3)}|${renderedWidth}x${renderedHeight}`;
    if (key === sharpKey) return;
    // Basisplaatje is ~1 pixel per eenheid (schrift iets meer): pas vanaf flink inzoomen opnieuw tekenen.
    if (density <= 1.4) { if (sharpTiles.length) { sharpTiles = []; sharpKey = key; } return; }
    sharpTimer = setTimeout(() => buildSharp(key, density), 220);
  }

  async function buildSharp(key, density) {
    if (sharpBusy || (gesture && (gesture.stroke || gesture.tool === "move"))) { sharpTimer = setTimeout(() => requestSharp(), 300); return; }
    const doc = active();
    const generation = pdfGeneration;
    const view = { left: doc.view.x, top: doc.view.y, right: doc.view.x + renderedWidth / doc.view.scale, bottom: doc.view.y + renderedHeight / doc.view.scale };
    sharpBusy = true;
    try {
      const tiles = [];
      for (const [index, page] of pdfImages.entries()) {
        const rect = { left: Math.max(0, view.left), top: Math.max(page.top, view.top),
          right: Math.min(page.width, view.right), bottom: Math.min(page.top + page.height, view.bottom) };
        if (rect.right <= rect.left || rect.bottom <= rect.top) continue;
        const region = { left: rect.left, top: rect.top - page.top, width: rect.right - rect.left, height: rect.bottom - rect.top };
        const canvas = await window.WorkplacePdf.renderRegion(doc.pdf.id, index, region, page.width, density);
        if (generation !== pdfGeneration || active() !== doc) return;
        tiles.push({ generation, rect, canvas });
        if (tiles.length >= 4) break;
      }
      sharpTiles = tiles;
      sharpKey = key;
      const current = `${pdfGeneration}|${doc.view.x.toFixed(1)}|${doc.view.y.toFixed(1)}|${doc.view.scale.toFixed(3)}|${renderedWidth}x${renderedHeight}`;
      if (current === key) { sharpKey = key; render(); } else requestSharp();
    } catch (error) {
      console.warn("Werkplek: scherpe PDF lukt niet:", error.message);
      sharpKey = key; // niet blijven proberen voor dit beeld
    } finally { sharpBusy = false; }
  }

  function scheduleRender() {
    if (frame === null) frame = requestAnimationFrame(() => {
      frame = null;
      if (gesture && gesture.stroke) drawLive();
      else if (dirtyBox && gesture && (gesture.tool === "eraser" || gesture.tool === "scratch-eraser")) {
        const box = dirtyBox;
        dirtyBox = null;
        renderRegion(box);
      } else {
        dirtyBox = null;
        render();
      }
    });
  }

  function documentLabel(doc) {
    if (doc.formType === "dwat-akf") return `DWAT/AKF: ${doc.title || "Zonder titel"}`;
    if (doc.formType === "lws") return `LWS: ${doc.title || "Zonder titel"}`;
    if (doc.formType === "lmra") return `LMRA: ${doc.title || "Zonder titel"}`;
    if (doc.formType === "tra") return `TRA: ${doc.title || "Zonder titel"}`;
    return `${doc.kind === "page" ? "Schrift" : doc.pdf ? "PDF" : "Bord"}: ${doc.title || "Zonder titel"}`;
  }

  function documentOption(doc) {
    const option = document.createElement("option");
    option.value = doc.id;
    option.textContent = documentLabel(doc);
    option.selected = doc.id === data.activeId;
    return option;
  }

  const noFolderValue = "__zonder_map__";

  function folderValue(folderId) {
    return folderId || noFolderValue;
  }

  function folderTitle(folderId) {
    if (!folderId) return "Zonder map";
    return data.folders.find(folder => folder.id === folderId)?.title || "Onbekende map";
  }

  function list(folderId = undefined) {
    const folderSelect = $("content-folder");
    const requested = folderId === undefined
      ? folderSelect.value || folderValue(active().folderId)
      : folderValue(folderId);
    const folderOptions = [];
    const withoutFolder = document.createElement("option");
    withoutFolder.value = noFolderValue;
    withoutFolder.textContent = "Zonder map";
    folderOptions.push(withoutFolder);
    for (const folder of data.folders) {
      if (folder.title === "📥 Uit de Dump" && active().folderId !== folder.id) continue;
      const option = document.createElement("option");
      option.value = folder.id;
      option.textContent = folder.title;
      folderOptions.push(option);
    }
    folderSelect.replaceChildren(...folderOptions);
    folderSelect.value = folderOptions.some(option => option.value === requested)
      ? requested
      : folderValue(active().folderId);

    const selectedFolderId = folderSelect.value === noFolderValue ? null : folderSelect.value;
    const docs = data.documents.filter(doc => (doc.folderId || null) === selectedFolderId);
    const options = docs.map(documentOption);
    if (!docs.some(doc => doc.id === data.activeId)) {
      const placeholder = document.createElement("option");
      placeholder.value = "";
      placeholder.textContent = docs.length ? "Kies inhoud..." : "Deze map is leeg";
      placeholder.selected = true;
      options.unshift(placeholder);
    }
    $("documents").replaceChildren(...options);
    $("delete-document").disabled = !active();
    $("current-context").textContent = `Nu open: ${folderTitle(active().folderId)} → ${documentLabel(active())}`;
  }

  function fieldValue(key) {
    return active().formData[key] ?? "";
  }

  function measurementInput(key, label, type = "text") {
    const wrapper = document.createElement("label");
    wrapper.textContent = label;
    const input = document.createElement("input");
    input.type = type;
    input.dataset.measureField = key;
    input.value = String(fieldValue(key));
    wrapper.append(input);
    return wrapper;
  }

  function checkbox(key, label) {
    const wrapper = document.createElement("label");
    const input = document.createElement("input");
    input.type = "checkbox";
    input.dataset.measureField = key;
    input.checked = fieldValue(key) === true;
    wrapper.append(input, document.createTextNode(label));
    return wrapper;
  }

  function heading(text) {
    const element = document.createElement("h4");
    element.textContent = text;
    return element;
  }

  function table(headers, rows) {
    const wrapper = document.createElement("div");
    wrapper.className = "measurement-table-wrap";
    const element = document.createElement("table");
    const head = document.createElement("thead");
    const headRow = document.createElement("tr");
    for (const label of headers) {
      const cell = document.createElement("th");
      cell.textContent = label;
      headRow.append(cell);
    }
    head.append(headRow);
    const body = document.createElement("tbody");
    for (const cells of rows) {
      const row = document.createElement("tr");
      for (const item of cells) {
        const cell = document.createElement("td");
        if (item instanceof Node) cell.append(item);
        else cell.textContent = item;
        row.append(cell);
      }
      body.append(row);
    }
    element.append(head, body);
    wrapper.append(element);
    return wrapper;
  }

  function measurementCell(key, disabled = false) {
    if (disabled) {
      const span = document.createElement("span");
      span.className = "not-applicable";
      span.textContent = "n.v.t.";
      return span;
    }
    const input = document.createElement("input");
    input.type = "text";
    input.dataset.measureField = key;
    input.value = String(fieldValue(key));
    // Meetwaarden (pH, EGV, O2 …): meteen het cijfertoetsenbord. "/" (bv. O2 95/8,9), "," en ":"
    // staan daar niet altijd op, dus die komen als knopjes boven het veld (cijferHulp).
    // Ook de tijd- en datumvakjes (debietmeters, start SDI): daar mist de : of / anders.
    if (/^measure\./.test(key) || /^meter\.\w+\.(value|time|date)$/.test(key) || /^sdi\.start(\.\d)?$/.test(key)) {
      input.inputMode = "decimal";
      input.autocomplete = "off";
      input.spellcheck = false;
      input.enterKeyHint = "next";
      input.classList.add("cijferveld");
    }
    return input;
  }

  // Datumvakje in een tabel: kiezer zoals bij Bezoekgegevens, plus "vandaag". Eerder getypte
  // datums (22-12, 22/12/2026) worden omgezet om te tonen; lukt dat niet, dan blijft het een
  // gewoon tekstvak zodat er niets onzichtbaar wordt.
  function isoDatum(tekst) {
    const t = String(tekst || "").trim();
    if (!t || /^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
    const m = t.match(/^(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{2,4}))?$/);
    if (!m) return null;
    let jaar = m[3] ? Number(m[3]) : new Date().getFullYear();
    if (jaar < 100) jaar += 2000;
    const dag = Number(m[1]), maand = Number(m[2]);
    if (maand < 1 || maand > 12 || dag < 1 || dag > 31) return null;
    return `${jaar}-${String(maand).padStart(2, "0")}-${String(dag).padStart(2, "0")}`;
  }
  function dateCell(key) {
    const iso = isoDatum(fieldValue(key));
    if (iso === null) return measurementCell(key);
    const box = document.createElement("span");
    box.className = "datum-cel";
    const input = document.createElement("input");
    input.type = "date";
    input.dataset.measureField = key;
    input.value = iso;
    const knop = Object.assign(document.createElement("button"), { type: "button", textContent: "vandaag", title: "Datum van vandaag invullen" });
    knop.addEventListener("click", () => {
      const nu = new Date();
      input.value = `${nu.getFullYear()}-${String(nu.getMonth() + 1).padStart(2, "0")}-${String(nu.getDate()).padStart(2, "0")}`;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    box.append(input, knop);
    return box;
  }

  // Knopjes boven een cijferveld: / , : -  (één balkje, verhuist mee naar het veld met focus).
  const cijferHulp = (() => {
    const bar = document.createElement("div");
    bar.className = "cijfer-hulp";
    bar.setAttribute("aria-label", "Extra tekens");
    // "nu" alleen bij tijdvakjes: vult de huidige tijd in (uu:mm).
    const nuKnop = Object.assign(document.createElement("button"), { type: "button", textContent: "nu", title: "Huidige tijd invullen" });
    nuKnop.className = "cijfer-nu";
    nuKnop.addEventListener("pointerdown", event => event.preventDefault());
    nuKnop.addEventListener("click", () => {
      const veld = bar.parentElement?.querySelector("input.cijferveld");
      if (!veld) return;
      veld.value = new Date().toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" });
      veld.dispatchEvent(new Event("input", { bubbles: true }));
      veld.focus();
    });
    bar.append(nuKnop);
    for (const teken of ["/", ",", ".", ":", "-"]) {
      const knop = Object.assign(document.createElement("button"), { type: "button", textContent: teken, title: `Typ ${teken}` });
      knop.addEventListener("pointerdown", event => event.preventDefault()); // focus en toetsenbord blijven
      knop.addEventListener("click", () => {
        const veld = bar.parentElement?.querySelector("input.cijferveld");
        if (!veld) return;
        const start = veld.selectionStart ?? veld.value.length, eind = veld.selectionEnd ?? veld.value.length;
        veld.value = veld.value.slice(0, start) + teken + veld.value.slice(eind);
        veld.setSelectionRange(start + 1, start + 1);
        veld.dispatchEvent(new Event("input", { bubbles: true }));
        veld.focus();
      });
      bar.append(knop);
    }
    document.addEventListener("focusin", event => {
      const veld = event.target;
      if (veld instanceof HTMLInputElement && veld.classList.contains("cijferveld")) {
        const k = veld.dataset.measureField || "";
        bar.querySelector(".cijfer-nu").hidden = !/(^measure\.time\.|\.time$|^sdi\.start(\.\d)?$)/.test(k);
        veld.parentElement.classList.add("cijfer-plek"); veld.parentElement.append(bar);
      }
    });
    document.addEventListener("focusout", event => {
      setTimeout(() => { if (!document.activeElement?.classList?.contains("cijferveld")) bar.remove(); }, 150);
    });
    return bar;
  })();

  function renderDwatAkf(container) {
    container.append(monsternameHwl());
    const visit = document.createElement("div");
    visit.className = "measure-grid";
    visit.append(measurementInput("visit.date", "Datum", "date"), measurementInput("visit.start", "Aanvang", "time"),
      measurementInput("visit.operator", "Operator"));
    container.append(heading("Bezoekgegevens"), visit);
    const points = [
      ["1", "PLG-TIAKF-EFF", "Waterverdeelstation, gebouw t.o. RO/UF-installaties - bouwdeel B"],
      ["2", "PLG-PI-AKF-0", "AKF-pilotkolom, 0 min contacttijd (inlaat)"],
      ["3", "PLG-PI-AKF-20", "AKF-pilotkolom, 20 min contacttijd"],
      ["4", "PLG-AKF-40", "AKF-pilotkolom, 40 min contacttijd"],
      ["5", "PLG-UVstrx-AKRx-EFF", "Monsterkraan AKF-kolommen pilot (tegen de muur)"]
    ];
    container.append(heading("Bemonsteringspunten - volgorde zoals in Excel"),
      table(["Punt", "Code", "Locatie"], points));
    const parameters = [
      ["Tijdstip", "time"], ["pH", "ph"], ["O2 (%/mg/L)", "o2"], ["EGV (uS/cm)", "egv"],
      ["Temperatuur (C)", "temperature"], ["Doorstroming (L/h)", "flow"], ["Troebelheid (FNU)", "turbidity"],
      ["Nitraat", "nitrate"], ["Waterlevel (kolom 1 bovenkant)", "waterlevel"]
    ];
    const rows = parameters.map(([label, key]) => [
      label,
      ...[1, 2, 3, 4, 5].map(point => measurementCell(`measure.${key}.${point}`,
        (key === "flow" && [1, 3, 5].includes(point)) || (key === "nitrate" && [2, 3].includes(point))))
    ]);
    container.append(heading("Metingen"),
      table(["Parameter", "Punt 1", "Punt 2", "Punt 3", "Punt 4", "Punt 5"], rows));
    container.append(heading("Waterdebietmeters"),
      table(["Meter", "Datum", "Tijd", "Stand / debiet"], [
        ["INF waterdebietmeter", dateCell("meter.inf.date"), measurementCell("meter.inf.time"), measurementCell("meter.inf.value")],
        ["EFF waterdebietmeter", dateCell("meter.eff.date"), measurementCell("meter.eff.time"), measurementCell("meter.eff.value")]
      ]));
    // SDI/MFI per monsterpunt, net als de metingen hierboven: kolom per punt, korte vakjes.
    const sdiRijen = [
      ["Tijdstip start", "start"], ["SDI 5 (%/min)", "sdi5"], ["SDI 10 (%/min)", "sdi10"], ["SDI 15 (%/min)", "sdi15"],
      ["MFI (s/L²)", "mfi"], ["SDI+", "sdiplus"], ["SDIv", "sdiv"], ["Watertemperatuur (C)", "temp"]
    ];
    container.append(heading("SDI / MFI (BKKT Tester)"), sdiStappenplan(),
      table(["Wat", ...points.map(([nr, code]) => `Punt ${nr} · ${code}`)],
        sdiRijen.map(([label, key]) => [label, ...points.map(([nr]) =>
          measurementCell(key === "start" ? `sdi.start.${nr}` : `measure.sdi.${key}.${nr}`))])));
    // Oude formulieren hadden één SDI-meting met een los "Monsterpunt"-vak: die blijft zichtbaar en bewerkbaar.
    const oudeSdi = [["Monsterpunt", "sdi.punt"], ["Tijdstip start", "sdi.start"], ...sdiRijen.slice(1).map(([label, key]) => [label, `measure.sdi.${key}`])];
    if (oudeSdi.some(([, key]) => String(fieldValue(key) ?? "").trim())) {
      container.append(heading("Eerdere SDI-invoer (één monsterpunt)"),
        table(["Wat", "Waarde"], oudeSdi.map(([label, key]) => [label, measurementCell(key)])));
    }
    const sdiCheck = document.createElement("div");
    sdiCheck.className = "check-row";
    sdiCheck.append(checkbox("sdi.usb", "Opgeslagen op USB (SAVE)"), checkbox("sdi.spoelfilter", "Spoelfilter teruggezet"),
      checkbox("sdi.gereinigd", "Gereinigd zonder middel"), checkbox("sdi.afgebroken", "Meting afgebroken (zie aantekeningen)"));
    container.append(sdiCheck);
    const notes = document.createElement("textarea");
    notes.dataset.measureField = "notes";
    notes.value = String(fieldValue("notes"));
    notes.placeholder = "Aantekeningen";
    container.append(heading("Aantekeningen"), notes);
  }

  // Bovenaan de DWAT/AKF-meetlijst: wat je meeneemt (afvinken per meting) en wat je ter plekke noteert.
  function monsternameHwl() {
    const box = document.createElement("section");
    box.className = "hwl-stappen";
    // Eerst de nitraatsonde: die moet een kwartier tot een uur in de buffer voordat je kunt meten.
    box.append(heading("⏱️ Eerst: nitraatsonde conditioneren"));
    const nitraat = document.createElement("div");
    nitraat.className = "check-row";
    nitraat.append(checkbox("mee.nitraatbuffer", "Nitraatsonde in de conditioneringsbuffer gezet"));
    box.append(nitraat, Object.assign(document.createElement("p"), { className: "hwl-uitleg",
      textContent: "Conditioneer de sonde elke dag 15 tot 30 minuten, of 30 tot 60 minuten na langdurige opslag. Doe dit in de laagste standaard, zonder ISA." }));
    box.append(heading("🧰 Monstername HWL: neem mee"));
    const mee = document.createElement("div");
    mee.className = "check-row";
    for (const [key, label] of [["brander", "Brander"], ["meetlint", "Meetlint"], ["containers", "Containers"],
      ["jerrycans", "Jerrycans"], ["thermometer", "Temperatuurmeter"]]) mee.append(checkbox(`mee.${key}`, label));
    box.append(mee, heading("📝 Ter plekke opschrijven"));
    const lijst = document.createElement("ol");
    for (const stap of [
      "Hoe laat je elk monster nam: bij Tijdstip in de meetlijst (tik op het vakje, dan \"nu\").",
      "De temperatuur van het water.",
      "Bij de kolommen: meet vanaf de bovenkant en noteer het (Waterlevel).",
      "Wat de debietmeters doen (INF en EFF, onderaan)."
    ]) lijst.append(Object.assign(document.createElement("li"), { textContent: stap }));
    box.append(lijst);
    return box;
  }

  // Stappenplan uit de handleiding QA-M-009 rev 0.2 (BKKT B.V., april 2025), ingeklapt zodat de meetlijst kort blijft.
  function sdiStappenplan() {
    const box = document.createElement("details");
    box.className = "sdi-uitleg";
    const summary = document.createElement("summary");
    summary.textContent = "🧪 Stappenplan SDI/MFI-meting (tik om te openen)";
    box.append(summary);
    const blok = (titel, stappen, soort = "ol") => {
      box.append(heading(titel));
      const lijst = document.createElement(soort);
      for (const stap of stappen) lijst.append(Object.assign(document.createElement("li"), { textContent: stap }));
      box.append(lijst);
    };
    const pas = document.createElement("p");
    pas.className = "sdi-let";
    pas.textContent = "⚠️ Nooit een slang onder druk op IN aansluiten: de pomp zuigt zelf (max. 3 m hoogteverschil). Onder druk = pomp kapot.";
    box.append(pas);
    blok("Voorbereiden", [
      "Accu: kijk linksboven op het scherm. Rood = eerst laden (2 à 4 uur). Niet meten terwijl hij laadt, en laden nooit onbeheerd.",
      "Zekering zit erin? (houder achterop: indrukken en draaien tot hij vastzit; bij opslag ligt hij in de deur.)",
      "Monstervat (jerrycan): slang door de dop, zuigfilter minstens 1,5 cm boven de bodem, ontluchtingsgaatje in de dop open.",
      "Apparaat op een vlakke, droge plek zetten.",
      "Aan-knop kort indrukken. Opstarten duurt ongeveer 15 seconden.",
      "Slang (6 mm) van het monstervat in IN drukken tot hij klikt.",
      "Slang (6 mm) op OUT naar de afvoer of een emmer. Uitlaat mag niet dichtzitten of geknikt zijn.",
      "Nieuw membraanfilter (0,45 µm, elke meting een nieuwe): onderste deel van de houder naar je toe trekken, filter erin zonder te drukken, loslaten.",
      "Check dat het slangetje tussen filter en push-in erop zit, anders lekt het."
    ]);
    blok("Meten", [
      "Tik START. Lees de waarschuwing (slangen goed, uitlaat vrij) en tik nog een keer START.",
      "Eerst 30 seconden ontluchten (Deaeration), daarna meet hij zelf. Totaal ongeveer 20 minuten. Niet aankomen; ABORT stopt de meting.",
      "Blauw = flow, groen = druk (hij houdt 2,07 bar vast), rood = totaal volume.",
      "Wacht tot de meting klaar is. Dan zie je SDI 5, SDI 10, SDI 15, MFI, SDI+ en SDIv: neem ze over in de tabel hieronder.",
      "SAVE = naar de USB-stick (FAT32). BACK = terug naar het menu. HISTORY laat de laatste meting nog eens zien."
    ]);
    blok("Afronden", [
      "Gebruikt membraanfilter eruit en weggooien.",
      "Vuil water gemeten? MAINTENANCE → CLEAN WITHOUT AGENT: schoon water op IN, spoelfilter (rode rand) in de houder, START. Duurt 5 minuten.",
      "Spoelfilter in de houder laten zitten als je klaar bent.",
      "SHUTDOWN (duurt ongeveer 15 seconden).",
      "Een week of langer niet gebruiken? Zekering eruit, anders loopt de accu leeg. Of aan de lader laten."
    ]);
    blok("Breekt de meting af?", [
      "\"Flow is out of range\": minder dan 0,25 mL/s, 10 seconden lang. Vat leeg, zuigfilter boven water, slang los of geknikt?",
      "\"Pressure is out of range\": druk 10 seconden buiten 2,00 à 2,14 bar. Lucht in de slang of filter niet goed in de houder?",
      "Hij geeft dan de laatste geldige waarden: vink \"Meting afgebroken\" aan en zet de reden bij de aantekeningen.",
      "Reageert niet: aan-knop 15 seconden ingedrukt houden (reset). Gaat helemaal niet aan: zekering checken (5×20 mm, 5 A traag).",
      "Helpdesk BKKT: info@bkkt.nl, ma t/m vr 8:30 à 17:00."
    ], "ul");
    blok("Eens per maand: reinigen met middel", [
      "Klaarzetten: reinigingsmiddel (huishoudbleek 5% in drinkwater) en een vat van 5 L schoon water.",
      "Schoon water op IN, zuigfilter los en apart schoonmaken, OUT naar een afvoer die chemisch afval mag hebben.",
      "Spoelfilter in de houder.",
      "MAINTENANCE → CLEAN WITH AGENT → START. Eerst spoelt hij 5 minuten.",
      "Scherm vraagt om het middel: middel op IN, CONTINUE. Hij reinigt 5 minuten.",
      "Scherm vraagt om schoon water: schoon water op IN, CONTINUE. Hij naspoelt 5 minuten.",
      "Klaar (meer dan 15 minuten totaal): BACK, daarna SHUTDOWN. Afvalwater kan chemisch afval zijn."
    ]);
    const bron = document.createElement("p");
    bron.className = "sdi-bron";
    bron.textContent = "Bron: BKKT Instruction manual SDI/MFI, QA-M-009 rev 0.2 (april 2025). Meetbereik met 5% nauwkeurigheid: SDI 0,5 à 5, MFI 0,1 à 8 s/L².";
    box.append(bron);
    return box;
  }

  function renderLws(container) {
    if (window.WorkplaceInfo) {
      const info = window.WorkplaceInfo.knop("lws", "LWS - pompen, kasten en afsluiters", "ℹ️ Werking & info LWS (pompen, kasten, afsluiters)");
      container.append(info);
    }
    const visit = document.createElement("div");
    visit.className = "measure-grid";
    visit.append(measurementInput("visit.date", "Datum", "date"), measurementInput("visit.start", "Aanvang", "time"),
      measurementInput("weather.direction", "Windrichting"), measurementInput("weather.temperature", "Temperatuur lucht (C)"),
      measurementInput("weather.speed", "Windsnelheid (km/h)"));
    container.append(heading("Bezoekgegevens"), visit);
    const weather = document.createElement("div");
    weather.className = "check-row";
    for (const [key, label] of [["sunny", "Zonnig"], ["cloudy", "Bewolkt"], ["rain", "Regen"], ["wind", "Wind"], ["frost", "Vorst"]]) {
      weather.append(checkbox(`weather.${key}`, label));
    }
    container.append(weather, heading("Scan sensor status"));
    const sensor = document.createElement("div");
    sensor.className = "check-row";
    sensor.append(checkbox("sensor.blueOk", "BLAUW = OK"), checkbox("sensor.redCall", "ROOD = Tim bellen"),
      checkbox("sensor.cleaned", "Sensoren schoongemaakt"));
    container.append(sensor, heading("Ronde LWS"));
    const round = document.createElement("div");
    round.className = "check-row";
    for (const [key, label] of [
      ["pumps", "Check pompen"], ["container", "Container schoon"], ["oddities", "Kijk globaal of je iets raars ziet"],
      ["samples", "Grondmonstername stokken nog allemaal recht"]
    ]) round.append(checkbox(`round.${key}`, label));
    const observations = document.createElement("textarea");
    observations.dataset.measureField = "observations";
    observations.value = String(fieldValue("observations"));
    observations.placeholder = "Observaties / bijzonderheden";
    container.append(round);
    // Opstelling: de buitenste filters zijn 3, richting de kast lopen ze af naar 1.
    container.append(heading("Opstelling helofytenfilters"));
    const opstelling = document.createElement("div");
    opstelling.className = "lws-opstelling";
    for (const naam of ["VF 3", "VF 2", "VF 1", "Kast", "HF 1", "HF 2", "HF 3"]) {
      opstelling.append(Object.assign(document.createElement("span"), { className: naam === "Kast" ? "lws-kast" : "", textContent: naam === "Kast" ? "🗄️ Kast" : naam }));
    }
    const uitleg = Object.assign(document.createElement("p"), { className: "measurement-help",
      textContent: "HF 3 en VF 3 zijn de buitenste helofytenfilters. Richting de kast lopen ze af tot 1: 3 · 2 · 1 · kast · 1 · 2 · 3." });
    container.append(opstelling, uitleg);
    // Meetronde in looproute-volgorde, per punt een vinkje.
    const RONDE = ["LS 2-2", "PWN IJM Dijk", "LS 1-1", "LS 2-1", "LS 1-2", "INF Helo", "VF 3", "VF 2", "VF 1",
      "HF 1", "HF 2", "HF 3", "LS 1-3", "LS 2-3", "LS 2-2 (eind)"];
    const rondeRijen = RONDE.map((punt, index) => {
      const vink = checkbox(`ronde.${index + 1}`, "gemeten");
      return [String(index + 1), punt, vink];
    });
    container.append(heading("Meetronde (looproute)"), table(["#", "Punt", "✓"], rondeRijen));
    container.append(heading("Observaties / bijzonderheden"), observations);
  }

  // ---- LMRA en TRA (v24.6) ----
  // Fine & Kinney: Risico = Waarschijnlijkheid × Blootstelling × Effect. De uitleg staat ingeklapt onderaan.
  const KINNEY = {
    w: [["10", "10 · te verwachten"], ["6", "6 · goed mogelijk"], ["3", "3 · ongewoon, maar mogelijk"], ["1", "1 · alleen achteraf voorstelbaar"],
      ["0.5", "0,5 · denkbaar, onwaarschijnlijk"], ["0.2", "0,2 · praktisch onmogelijk"], ["0.1", "0,1 · vrijwel onmogelijk"]],
    b: [["10", "10 · voortdurend"], ["6", "6 · dagelijks, tijdens werktijd"], ["3", "3 · wekelijks / af en toe"], ["2", "2 · maandelijks"],
      ["1", "1 · een paar keer per jaar"], ["0.5", "0,5 · zeer zelden"]],
    e: [["100", "100 · ramp, meerdere doden"], ["40", "40 · zeer ernstig, één dode"], ["15", "15 · ernstig, blijvend letsel"], ["7", "7 · aanzienlijk, verzuim"],
      ["3", "3 · belangrijk, EHBO/arts"], ["1", "1 · gering, schrammetje"]]
  };
  function kinneyClass(r) {
    if (r > 400) return { label: "Zeer hoog: werk stoppen", tone: "k5", emoji: "⛔" };
    if (r > 200) return { label: "Hoog: direct maatregelen", tone: "k4", emoji: "🔴" };
    if (r > 70) return { label: "Aanzienlijk: maatregel nodig", tone: "k3", emoji: "🟠" };
    if (r > 20) return { label: "Mogelijk: aandacht", tone: "k2", emoji: "🟡" };
    return { label: "Aanvaardbaar", tone: "k1", emoji: "🟢" };
  }
  // Kleur per gekozen factorwaarde: hoe zwaarder, hoe roder. Zo zie je in één oogopslag wat het risico opdrijft.
  const FACTOR_TONE = {
    w: { 10: "k5", 6: "k4", 3: "k3", 1: "k2", .5: "k1", .2: "k1", .1: "k1" },
    b: { 10: "k5", 6: "k4", 3: "k3", 2: "k2", 1: "k1", .5: "k1" },
    e: { 100: "k5", 40: "k5", 15: "k4", 7: "k3", 3: "k2", 1: "k1" }
  };
  const RISK_ROWS = [["> 400", "Zeer hoog", "Werk stoppen, niet beginnen", "k5", "⛔"], ["200 – 400", "Hoog", "Direct maatregelen nemen", "k4", "🔴"],
    ["70 – 200", "Aanzienlijk", "Maatregel nodig vóór start", "k3", "🟠"], ["20 – 70", "Mogelijk", "Aandacht, maatregel overwegen", "k2", "🟡"],
    ["≤ 20", "Aanvaardbaar", "Doorgaan, alert blijven", "k1", "🟢"]];
  function kinneyLegend() {
    const legend = document.createElement("div");
    legend.className = "kinney-legend";
    legend.setAttribute("aria-label", "Kleuren van de risicoklassen");
    for (const [range, name, , tone, emoji] of RISK_ROWS.slice().reverse()) {
      legend.append(Object.assign(document.createElement("span"), { className: "kinney-pill", textContent: `${emoji} ${name} ${range}` }));
      legend.lastChild.dataset.tone = tone;
    }
    return legend;
  }
  function toneRows(wrapper, tones) {
    wrapper.querySelectorAll("tbody tr").forEach((row, index) => { if (tones[index]) row.dataset.tone = tones[index]; });
    return wrapper;
  }
  function kinneyScore(prefix) {
    const w = Number(fieldValue(`${prefix}.w`)), b = Number(fieldValue(`${prefix}.b`)), e = Number(fieldValue(`${prefix}.e`));
    return w && b && e ? Math.round(w * b * e * 10) / 10 : null;
  }
  function kinneySelect(key, options, label) {
    const select = document.createElement("select");
    select.dataset.measureField = key;
    select.setAttribute("aria-label", label);
    select.append(Object.assign(document.createElement("option"), { value: "", textContent: label }));
    for (const [value, text] of options) select.append(Object.assign(document.createElement("option"), { value, textContent: text }));
    select.value = String(fieldValue(key));
    select.dataset.kfactor = options === KINNEY.w ? "w" : options === KINNEY.b ? "b" : "e";
    return select;
  }
  function kinneyResult(prefix) {
    const span = document.createElement("span");
    span.className = "kinney-r";
    span.dataset.kinney = prefix;
    return span;
  }
  function refreshKinney() {
    document.querySelectorAll("#measurement-editor [data-kinney]").forEach(span => {
      const r = kinneyScore(span.dataset.kinney);
      if (r === null) { span.textContent = "–"; span.dataset.tone = ""; return; }
      const cls = kinneyClass(r);
      span.textContent = `${cls.emoji} ${String(r).replace(".", ",")} · ${cls.label}`;
      span.dataset.tone = cls.tone;
    });
    document.querySelectorAll("#measurement-editor select[data-kfactor]").forEach(select => {
      select.dataset.tone = select.value ? FACTOR_TONE[select.dataset.kfactor][Number(select.value)] || "" : "";
    });
    // TRA: de hele regel krijgt de kleur van het risico ná de maatregel (of ervoor als dat nog leeg is).
    document.querySelectorAll("#measurement-editor [data-kinney$='.after']").forEach(span => {
      const row = span.closest("tr");
      const before = row && row.querySelector(`[data-kinney='${span.dataset.kinney.replace(/\.after$/, "")}']`);
      if (row) row.dataset.tone = span.dataset.tone || before?.dataset.tone || "";
    });
  }
  function kinneyHelp() {
    const details = document.createElement("details");
    details.className = "kinney-help";
    const summary = document.createElement("summary");
    summary.textContent = "ℹ️ Uitleg Fine & Kinney: Risico = W × B × E";
    details.append(summary,
      toneRows(table(["Risico (R)", "Klasse", "Wat doen"], RISK_ROWS.map(([range, name, todo, , emoji]) => [range, `${emoji} ${name}`, todo])), RISK_ROWS.map(row => row[3])),
      toneRows(table(["W · Waarschijnlijkheid", "Betekenis"], KINNEY.w.map(([v, t]) => [v.replace(".", ","), t.split(" · ")[1]])), KINNEY.w.map(([v]) => FACTOR_TONE.w[Number(v)])),
      toneRows(table(["B · Blootstelling", "Betekenis"], KINNEY.b.map(([v, t]) => [v.replace(".", ","), t.split(" · ")[1]])), KINNEY.b.map(([v]) => FACTOR_TONE.b[Number(v)])),
      toneRows(table(["E · Effect", "Betekenis"], KINNEY.e.map(([v, t]) => [v, t.split(" · ")[1]])), KINNEY.e.map(([v]) => FACTOR_TONE.e[Number(v)])));
    return details;
  }

  const LMRA_QUESTIONS = [
    ["task", "Ik weet precies wat ik ga doen en hoe (werkinstructie / TRA bekend)"],
    ["skill", "Ik ben bevoegd en opgeleid voor dit werk"],
    ["permit", "Werkvergunning en LOTO geregeld: vrijgeschakeld, gelockt en getest (spanningsloos / drukloos)"],
    ["ppe", "Ik heb de juiste PBM bij me en ze zijn in orde"],
    ["tools", "Gereedschap en hulpmiddelen zijn gekeurd en in orde"],
    ["place", "Werkplek is veilig: geen struikel-, val- of knelgevaar, genoeg licht en ruimte"],
    ["chem", "Gevaarlijke stoffen (zoals natronloog, zoutzuur, chloor, ozon) zijn bekend en beheerst"],
    ["special", "Besloten ruimte, werken op hoogte of alleen werken: maatregelen genomen"],
    ["inform", "Controlekamer en collega's weten dat ik hier aan het werk ben"],
    ["emergency", "Ik weet wat ik doe bij nood: vluchtweg, BHV, alarmnummer"]
  ];
  function lmraOutcome(formData = active().formData) {
    const answers = LMRA_QUESTIONS.map(([key]) => formData[`q.${key}`] || "");
    if (answers.includes("nee")) return { tone: "stop", label: "⛔ STOP: eerst oplossen of melden" };
    if (answers.every(Boolean)) return { tone: "ok", label: "✅ Veilig om te starten" };
    return { tone: "open", label: `Nog ${answers.filter(value => !value).length} van ${answers.length} vragen open` };
  }
  function answerSelect(key) {
    const select = document.createElement("select");
    select.dataset.measureField = key;
    for (const [value, text] of [["", "–"], ["ja", "Ja"], ["nee", "Nee"], ["nvt", "n.v.t."]]) select.append(Object.assign(document.createElement("option"), { value, textContent: text }));
    select.value = String(fieldValue(key));
    select.dataset.answer = select.value;
    return select;
  }
  function textBox(key, placeholder) {
    const area = document.createElement("textarea");
    area.dataset.measureField = key;
    area.value = String(fieldValue(key));
    area.placeholder = placeholder;
    area.className = "short";
    return area;
  }

  function renderLmra(container) {
    const visit = document.createElement("div");
    visit.className = "measure-grid";
    visit.append(measurementInput("lmra.task", "Werkzaamheden"), measurementInput("lmra.location", "Locatie"),
      measurementInput("visit.date", "Datum", "date"), measurementInput("visit.start", "Tijd", "time"),
      measurementInput("lmra.who", "Uitvoerder(s)"), measurementInput("lmra.permit", "Werkvergunning nr."));
    const outcome = document.createElement("p");
    outcome.className = "lmra-outcome";
    outcome.id = "lmra-outcome";
    container.append(visit, outcome);
    const doc = active();
    container.append(lmraButtons(doc, () => { persist(); refreshSafetyForm(); }));
    container.append(textBox("lmra.measures", "Extra gevaren en wat je eraan doet"));
    const quick = document.createElement("details");
    quick.className = "kinney-quick";
    const summary = document.createElement("summary");
    summary.textContent = "🧮 Twijfel over een gevaar? Reken het snel uit met Fine & Kinney";
    const row = document.createElement("div");
    row.className = "kinney-row";
    row.append(kinneySelect("lmra.k.w", KINNEY.w, "W"), kinneySelect("lmra.k.b", KINNEY.b, "B"), kinneySelect("lmra.k.e", KINNEY.e, "E"), kinneyResult("lmra.k"));
    quick.append(summary, kinneyLegend(), row, kinneyHelp());
    const sign = document.createElement("div");
    sign.className = "check-row";
    sign.append(checkbox("lmra.ok", "Ik begin pas als alles veilig is, en stop als de situatie verandert"));
    container.append(quick, sign);
  }

  const TRA_ROWS = 12;
  function renderTra(container) {
    const visit = document.createElement("div");
    visit.className = "measure-grid";
    visit.append(measurementInput("visit.date", "Datum", "date"), measurementInput("tra.job", "Opdracht / werkzaamheden"),
      measurementInput("tra.location", "Locatie"), measurementInput("tra.author", "Opgesteld door"),
      measurementInput("tra.team", "Uitvoerenden"), measurementInput("tra.permit", "Werkvergunning nr."));
    container.append(heading("Taak Risico Analyse"), visit);
    const shown = Math.max(3, Math.min(TRA_ROWS, Number(fieldValue("tra.rows")) || 3));
    const rows = [];
    for (let i = 1; i <= shown; i++) {
      const p = `tra.${i}`;
      rows.push([String(i), measurementCell(`${p}.step`), measurementCell(`${p}.hazard`),
        kinneySelect(`${p}.w`, KINNEY.w, "W"), kinneySelect(`${p}.b`, KINNEY.b, "B"), kinneySelect(`${p}.e`, KINNEY.e, "E"), kinneyResult(p),
        measurementCell(`${p}.measure`),
        kinneySelect(`${p}.after.w`, KINNEY.w, "W"), kinneySelect(`${p}.after.b`, KINNEY.b, "B"), kinneySelect(`${p}.after.e`, KINNEY.e, "E"), kinneyResult(`${p}.after`)]);
    }
    container.append(heading("Stappen, gevaren en maatregelen"), kinneyLegend(),
      table(["#", "Taakstap", "Gevaar", "W", "B", "E", "Risico", "Maatregel", "W na", "B na", "E na", "Risico na"], rows));
    if (shown < TRA_ROWS) {
      const more = Object.assign(document.createElement("button"), { type: "button", textContent: "+ Stap erbij" });
      more.addEventListener("click", () => { active().formData["tra.rows"] = String(shown + 1); persist(); renderMeasurementForm(); });
      container.append(more);
    }
    container.append(heading("Opmerkingen"), textBox("tra.notes", "Afspraken, toolbox, wie is aanspreekpunt"), kinneyHelp());
  }

  // Na elke wijziging: risico's, uitkomst en titel bijwerken (zonder het formulier opnieuw op te bouwen).
  function refreshSafetyForm() {
    const doc = active();
    if (doc.formType !== "lmra" && doc.formType !== "tra") return;
    refreshKinney();
    document.querySelectorAll("#measurement-editor select[data-measure-field^='q.']").forEach(select => { select.dataset.answer = select.value; });
    const outcome = $("lmra-outcome");
    if (outcome) { const result = lmraOutcome(); outcome.textContent = result.label; outcome.dataset.tone = result.tone; }
    refreshTitleOf(doc);
    renderLmraCard();
  }
  function refreshTitleOf(doc) {
    const date = doc.formData["visit.date"] ? new Date(`${doc.formData["visit.date"]}T12:00`).toLocaleDateString("nl-NL", { day: "numeric", month: "short" }) : "";
    const what = doc.formType === "lmra" ? doc.formData["lmra.task"] : doc.formData["tra.job"];
    const title = [date, doc.formType === "lmra" ? doc.formData["visit.start"] : "", what].filter(Boolean).join(" · ").slice(0, 110) || (doc.formType === "lmra" ? "LMRA" : "TRA");
    if (doc.title === title) return;
    doc.title = title;
    if (active() === doc) $("title").value = title;
    list(active().folderId || null);
  }

  const isoToday = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; };
  function latestSafety(type) {
    const docs = data.documents.filter(doc => doc.formType === type);
    const key = doc => `${doc.formData["visit.date"] || ""}T${doc.formData["visit.start"] || ""}|${doc.formData["meta.created"] || ""}`;
    return docs.sort((a, b) => key(b).localeCompare(key(a)))[0] || null;
  }
  function newSafetyForm(type, navigate = true) {
    finish();
    const definition = defaultFolders.find(item => item.forms);
    const folder = definition && fixedFolder(definition);
    const doc = M.createMeasurementDocument(type, crypto.randomUUID());
    const now = new Date();
    doc.formData = { "visit.date": isoToday(), "meta.created": now.toISOString() };
    if (type === "lmra") doc.formData["visit.start"] = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    // Vorige LMRA van vandaag: locatie en uitvoerders alvast overnemen, dat scheelt typen.
    const previous = latestSafety(type);
    if (previous && type === "lmra") for (const field of ["lmra.location", "lmra.who"]) if (previous.formData[field]) doc.formData[field] = previous.formData[field];
    doc.folderId = folder ? folder.id : null;
    data.documents.push(doc);
    if (!navigate) {
      if (!persist()) throw new Error("Nieuwe LMRA niet aangemaakt: opslag mislukt.");
      list(active().folderId || null);
      return doc;
    }
    data.activeId = doc.id;
    if (!persist()) throw new Error("Nieuwe lijst niet aangemaakt: opslag mislukt.");
    tab("writing");
    selectDocument();
    return doc;
  }
  function openSafety(type) {
    const doc = latestSafety(type);
    if (!doc) { newSafetyForm(type); return; }
    finish();
    data.activeId = doc.id;
    persist();
    tab("writing");
    selectDocument();
  }

  // ---- ⚡ Snelle LMRA: opent waar je bent, korte vragen, één tik per antwoord ----
  const LMRA_SHORT = { task: "Ik weet wat ik ga doen", skill: "Bevoegd en opgeleid", permit: "Vergunning + LOTO geregeld",
    ppe: "Juiste PBM, in orde", tools: "Gereedschap gekeurd", place: "Werkplek veilig", chem: "Gevaarlijke stoffen beheerst",
    special: "Besloten ruimte / hoogte / alleen: geregeld", inform: "Controlekamer weet ervan", emergency: "Ik weet wat te doen bij nood" };

  // Eén rij per vraag met drie knoppen. Werkt voor het snelle venster én het formulier in de Werkmap.
  function lmraButtons(doc, onChange) {
    const list = document.createElement("div");
    list.className = "lmra-quicklist";
    for (const [key, text] of LMRA_QUESTIONS) {
      const row = document.createElement("div");
      row.className = "lmra-q";
      row.title = text;
      const label = Object.assign(document.createElement("span"), { textContent: LMRA_SHORT[key] || text });
      const group = document.createElement("div");
      group.className = "lmra-seg";
      for (const [value, caption] of [["ja", "Ja"], ["nee", "Nee"], ["nvt", "n.v.t."]]) {
        const button = Object.assign(document.createElement("button"), { type: "button", textContent: caption });
        button.dataset.value = value;
        button.setAttribute("aria-pressed", String(doc.formData[`q.${key}`] === value));
        button.addEventListener("click", () => {
          doc.formData[`q.${key}`] = doc.formData[`q.${key}`] === value ? "" : value;
          group.querySelectorAll("button").forEach(item => item.setAttribute("aria-pressed", String(doc.formData[`q.${key}`] === item.dataset.value)));
          row.dataset.answer = doc.formData[`q.${key}`];
          onChange();
        });
        group.append(button);
      }
      row.dataset.answer = doc.formData[`q.${key}`] || "";
      row.append(label, group);
      list.append(row);
    }
    return list;
  }

  let quickDoc = null;
  function quickLmraChanged() {
    if (!quickDoc) return;
    persistSoon();
    const result = lmraOutcome(quickDoc.formData);
    const badge = $("lmra-dialog-outcome");
    badge.textContent = result.label;
    badge.dataset.tone = result.tone;
    $("lmra-dialog-measures-row").hidden = result.tone !== "stop" && !quickDoc.formData["lmra.measures"];
    $("lmra-dialog-saved").textContent = `✓ Bewaard om ${new Date().toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })} · ☁️ gaat vanzelf naar de cloud`;
    if ($("lmra-dialog").open) renderSafetyArchive(!!$("lmra-dialog-archive").querySelector("details[open]"));
    renderLmraCard();
    if (active() === quickDoc) { renderMeasurementForm(); refreshSafetyForm(); }
  }
  // Archief: alle LMRA's en TRA's, nieuwste eerst. Ze staan al automatisch op dit apparaat en in de cloud;
  // dit maakt ze terug te vinden.
  function traWorst(formData) {
    let worst = null;
    for (let i = 1; i <= TRA_ROWS; i++) {
      const score = prefix => { const w = Number(formData[`${prefix}.w`]), b = Number(formData[`${prefix}.b`]), e = Number(formData[`${prefix}.e`]); return w && b && e ? w * b * e : null; };
      const r = score(`tra.${i}.after`) ?? score(`tra.${i}`);
      if (r !== null && (worst === null || r > worst)) worst = r;
    }
    return worst;
  }
  function renderSafetyArchive(open = false) {
    const host = $("lmra-dialog-archive");
    const stamp = doc => `${doc.formData["visit.date"] || ""}T${doc.formData["visit.start"] || ""}|${doc.formData["meta.created"] || ""}`;
    const docs = data.documents.filter(doc => doc.formType === "lmra" || doc.formType === "tra").sort((a, b) => stamp(b).localeCompare(stamp(a)));
    const details = document.createElement("details");
    details.open = open;
    details.append(Object.assign(document.createElement("summary"), { textContent: `📚 Eerdere LMRA's en TRA's (${docs.length})` }));
    if (!docs.length) details.append(Object.assign(document.createElement("p"), { className: "smart-empty", textContent: "Nog niks. Alles wat je invult komt hier vanzelf te staan." }));
    for (const doc of docs.slice(0, 60)) {
      const isLmra = doc.formType === "lmra";
      const worst = isLmra ? null : traWorst(doc.formData);
      const mark = isLmra ? { ok: "✅", stop: "⛔", open: "…" }[lmraOutcome(doc.formData).tone] : worst === null ? "📋" : kinneyClass(worst).emoji;
      const date = doc.formData["visit.date"] ? new Date(`${doc.formData["visit.date"]}T12:00`).toLocaleDateString("nl-NL", { weekday: "short", day: "numeric", month: "short" }) : "";
      const what = (isLmra ? doc.formData["lmra.task"] : doc.formData["tra.job"]) || "geen omschrijving";
      const button = Object.assign(document.createElement("button"), { type: "button", className: "safety-row" });
      button.textContent = `${mark} ${isLmra ? "LMRA" : "TRA"} · ${date}${isLmra && doc.formData["visit.start"] ? " " + doc.formData["visit.start"] : ""} · ${what}`;
      if (doc === quickDoc) button.setAttribute("aria-current", "true");
      button.addEventListener("click", () => {
        if (isLmra) { openQuickLmra(false, doc); return; }
        $("lmra-dialog").close();
        finish();
        data.activeId = doc.id;
        persist();
        tab("writing");
        selectDocument();
      });
      details.append(button);
    }
    host.replaceChildren(details);
  }

  function openQuickLmra(fresh = false, chosen = null, archiveOpen = false) {
    let doc = chosen || latestSafety("lmra");
    if (!chosen && (fresh || !doc || doc.formData["visit.date"] !== isoToday())) doc = newSafetyForm("lmra", false);
    quickDoc = doc;
    $("lmra-dialog-when").textContent = `${doc.formData["visit.date"] === isoToday() ? "vandaag" : doc.formData["visit.date"]} ${doc.formData["visit.start"] || ""}`;
    for (const [id, field] of [["lmra-dialog-task", "lmra.task"], ["lmra-dialog-location", "lmra.location"], ["lmra-dialog-measures", "lmra.measures"]]) $(id).value = doc.formData[field] || "";
    $("lmra-dialog-list").replaceChildren(lmraButtons(doc, quickLmraChanged));
    quickLmraChanged();
    $("lmra-dialog-saved").textContent = "☁️ Wordt vanzelf bewaard, ook in de cloud en op je andere apparaten.";
    renderSafetyArchive(archiveOpen);
    const dialog = $("lmra-dialog");
    if (!dialog.open) dialog.showModal();
  }

  // Op Vandaag en in de bovenbalk: de laatste LMRA in één oogopslag.
  function renderLmraCard() {
    const card = $("lmra-card");
    const doc = data && latestSafety("lmra");
    const quick = $("lmra-quick");
    if (!card) return;
    const status = $("lmra-card-status");
    if (!doc) {
      status.textContent = "Nog geen LMRA ingevuld.";
      card.dataset.tone = "open";
      if (quick) quick.textContent = "⚡ LMRA";
      return;
    }
    const result = lmraOutcome(doc.formData);
    const today = doc.formData["visit.date"] === isoToday();
    status.textContent = `${today ? "Vandaag" : doc.formData["visit.date"] || ""} ${doc.formData["visit.start"] || ""} · ${doc.formData["lmra.task"] || "geen taak ingevuld"} · ${result.label}`;
    card.dataset.tone = today ? result.tone : "old";
    if (quick) quick.textContent = today ? `⚡ LMRA ${result.tone === "ok" ? "✅" : result.tone === "stop" ? "⛔" : "…"}` : "⚡ LMRA";
  }

  function renderMeasurementForm() {
    const container = $("measurement-editor");
    container.replaceChildren();
    if (!isMeasurement()) return;
    const sheet = document.createElement("article");
    sheet.className = "measurement-sheet";
    const title = document.createElement("h3");
    const type = active().formType;
    title.textContent = { "dwat-akf": "Logboek DWAT / AKF-meetstaat", lws: "Logboek LWS Andijk", lmra: "⚡ LMRA", tra: "📋 TRA" }[type];
    const help = document.createElement("p");
    help.className = "measurement-help";
    if (type === "lmra" || type === "tra") {
      help.textContent = type === "lmra"
        ? "Loop dit vlak voor je begint even door. Eén keer Nee = niet beginnen: eerst oplossen of melden. Alles wordt bewaard en staat op al je apparaten."
        : "Werk de taak stap voor stap uit: wat kan er misgaan, hoe groot is het risico (Fine & Kinney), wat doe je eraan en wat blijft er over.";
      const actions = document.createElement("div");
      actions.className = "panel-actions";
      for (const [label, kind] of [["⚡ Nieuwe LMRA", "lmra"], ["📋 Nieuwe TRA", "tra"]]) {
        const button = Object.assign(document.createElement("button"), { type: "button", textContent: label });
        button.addEventListener("click", () => { try { newSafetyForm(kind); } catch (error) { report(error); } });
        actions.append(button);
      }
      sheet.append(title, help, actions);
      if (type === "lmra") renderLmra(sheet); else renderTra(sheet);
      container.append(sheet);
      refreshKinney();
      return;
    }
    help.textContent = "Vul deze vaste meetstatus in, neem de waarden over in het officiële logboek en maak de lijst daarna leeg. Alles wordt automatisch bewaard en staat op al je apparaten. Tik op 🎤 om in te spreken.";
    const clearButton = document.createElement("button");
    clearButton.type = "button";
    clearButton.textContent = "Meetlijst leegmaken";
    // Leegmaken bewaart de meting eerst als reserve (laatste 3, oudste valt eraf). De reserves
    // zitten in het document zelf, dus ze gaan mee naar de cloud en staan op al je apparaten.
    const ingevuld = formData => Object.entries(formData || {}).filter(([, value]) => value !== "" && value !== false).length;
    const bewaarReserve = doc => {
      if (!ingevuld(doc.formData)) return;
      const kopie = JSON.parse(JSON.stringify(doc.formData));
      const lijst = Array.isArray(doc.meetBackups) ? doc.meetBackups : [];
      if (lijst[0] && JSON.stringify(lijst[0].formData) === JSON.stringify(kopie)) return; // al bewaard
      doc.meetBackups = [{ at: Date.now(), formData: kopie }, ...lijst].slice(0, 3);
    };
    clearButton.addEventListener("click", () => {
      if (!window.confirm("Meetlijst leegmaken? De huidige meting gaat eerst naar 'Vorige metingen', daar kun je hem terugzetten.")) return;
      const doc = active();
      const previous = doc.formData, previousBackups = doc.meetBackups;
      bewaarReserve(doc);
      doc.formData = {};
      if (!persist()) {
        doc.formData = previous;
        doc.meetBackups = previousBackups;
        report(new Error("Meetlijst niet leeggemaakt: lokale opslag mislukt."));
        return;
      }
      renderMeasurementForm();
      notify("Meetlijst leeg. De vorige meting staat onder ↩ Vorige metingen.");
    });
    const reserves = Array.isArray(active().meetBackups) ? active().meetBackups : [];
    const vorige = document.createElement("details");
    vorige.className = "meet-vorige";
    vorige.append(Object.assign(document.createElement("summary"), { textContent: `↩ Vorige metingen (${reserves.length})` }));
    if (!reserves.length) vorige.append(Object.assign(document.createElement("p"), { className: "measurement-help", textContent: "Nog niets bewaard. Elke keer dat je de meetlijst leegmaakt, komt de meting hier (de laatste 3)." }));
    reserves.forEach((reserve, index) => {
      const rij = document.createElement("div");
      rij.className = "meet-vorige-rij";
      const wanneer = new Date(reserve.at).toLocaleString("nl-NL", { weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
      const datum = reserve.formData["visit.date"] ? ` · meting van ${new Date(reserve.formData["visit.date"] + "T12:00").toLocaleDateString("nl-NL", { day: "numeric", month: "short" })}` : "";
      rij.append(Object.assign(document.createElement("span"), { textContent: `Leeggemaakt ${wanneer}${datum} · ${ingevuld(reserve.formData)} ${ingevuld(reserve.formData) === 1 ? "veld" : "velden"}` }));
      const terug = Object.assign(document.createElement("button"), { type: "button", textContent: "Terugzetten" });
      terug.addEventListener("click", () => {
        const doc = active();
        if (ingevuld(doc.formData) && !window.confirm("De lijst is nu niet leeg. Die gaat eerst naar Vorige metingen. Doorgaan?")) return;
        const kopie = JSON.parse(JSON.stringify(doc.meetBackups[index].formData));
        const previous = doc.formData, previousBackups = doc.meetBackups;
        bewaarReserve(doc);
        doc.formData = kopie;
        if (!persist()) { doc.formData = previous; doc.meetBackups = previousBackups; report(new Error("Terugzetten mislukt: lokale opslag mislukt.")); return; }
        renderMeasurementForm();
        notify("Meting teruggezet.");
      });
      rij.append(terug);
      vorige.append(rij);
    });
    sheet.append(title, help, clearButton, vorige);
    if (active().formType === "dwat-akf") renderDwatAkf(sheet);
    else renderLws(sheet);
    container.append(sheet);
  }

  function selectDocument() {
    if (textEdit && textEdit.docId !== data.activeId) closeTextEditor(true);
    const doc = active();
    $("title").value = doc.title;
    $("text").value = doc.text;
    $("drawing-editor").hidden = isMeasurement(doc);
    $("measurement-editor").hidden = !isMeasurement(doc);
    $("focus").disabled = isMeasurement(doc);
    $("writing-ai-open").disabled = isMeasurement(doc);
    $("writing-ai-recognize").disabled = isMeasurement(doc);
    redo = [];
    undo = [];
    list(doc.folderId || null);
    renderFolderButtons();
    renderMeasurementForm();
    refreshSafetyForm();
    if (isMeasurement(doc)) {
      pdfImages = [];
      $("pdf-original").disabled = true;
      $("pdf-status").textContent = "Meetlijst wordt lokaal bewaard. Open een whiteboard voor een PDF-achtergrond.";
    } else {
      loadPdf();
      render();
    }
  }

  async function loadPdf() {
    const generation = ++pdfGeneration;
    pdfImages = [];
    sharpTiles = [];
    sharpKey = "";
    const doc = active();
    $("pdf-original").disabled = !doc.pdf;
    $("pdf-status").textContent = doc.pdf
      ? `PDF laden: ${doc.pdf.name}`
      : "PDF Achtergrond gebruikt het huidige lege bord. PDF Nieuw bord maakt een apart bord in deze map.";
    if (!doc.pdf) return;
    try {
      if (!navigator.onLine) $("pdf-status").textContent = `PDF laden: ${doc.pdf.name} (offline: alleen als hij al op dit apparaat staat)`;
      const images = await window.WorkplacePdf.images(doc.pdf.id, doc.pdf.name);
      if (generation !== pdfGeneration) return;
      // In een schrift komt elke PDF-pagina op een eigen schriftpagina.
      pdfImages = doc.kind === "page" ? images.map((page, index) => {
        const fit = Math.min(800 / page.width, 1120 / page.height);
        return { ...page, top: index * 1144, width: page.width * fit, height: page.height * fit };
      }) : images;
      $("pdf-status").textContent = `${doc.pdf.name}: ${images.length} pagina's. Schrijf erop of ernaast; PDF-achtergrond blijft intact.`;
      render();
    } catch (error) {
      if (generation !== pdfGeneration) return;
      $("pdf-status").textContent = error.message;
      report(error);
    }
  }

  async function deleteActiveDocument() {
    finish();
    const removed = active();
    if (!removed) return;
    // Vangnet: niets is meteen weg. Het document gaat 30 dagen naar de prullenbak.
    const previousDocuments = data.documents;
    const previousId = data.activeId;
    const previousTrash = data.trash;
    data.trash = [{ deletedAt: Date.now(), folderTitle: removed.folderId ? folderTitle(removed.folderId) : null,
      doc: { ...removed, folderId: null } }, ...(data.trash || [])].slice(0, 100);
    let remaining = data.documents.filter(doc => doc.id !== removed.id);
    if (!remaining.length) {
      const replacement = M.createDocument("page", crypto.randomUUID());
      remaining = [replacement];
    }
    data.documents = remaining;
    data.activeId = remaining.find(doc => (doc.folderId || null) === (removed.folderId || null))?.id || remaining[0].id;
    if (!persist()) {
      data.documents = previousDocuments;
      data.activeId = previousId;
      data.trash = previousTrash;
      selectDocument();
      report(new Error("Inhoud niet weggegooid: lokale opslag mislukt. Download eerst een back-up."));
      return;
    }
    selectDocument();
    notify(`"${removed.title || "Zonder titel"}" staat in de prullenbak.`, "Zet terug", () => restoreFromTrash(removed.id));
  }

  // ---- PDF-bibliotheek: alle PDF's, gesynchroniseerd (de bestanden zelf staan in de cloud-bucket) ----
  function addToLibrary(reference, size, folderId) {
    data.library = data.library || [];
    if (data.library.some(item => item.id === reference.id)) return false;
    data.library.push({ id: reference.id, name: String(reference.name || "document.pdf").slice(0, 255),
      pages: Math.min(300, (reference.pages || []).length), size: Number(size) || 0,
      folderTitle: folderId ? folderTitle(folderId).slice(0, 120) : null, addedAt: Date.now() });
    document.dispatchEvent(new CustomEvent("library-changed"));
    return true;
  }
  // PDF's die al in schriften/borden zitten ook in de bibliotheek zetten (eenmalig per apparaat).
  function backfillLibrary() {
    let added = false;
    for (const doc of data.documents) {
      if (doc.pdf && doc.pdf.id && /^[a-zA-Z0-9-]{8,80}$/.test(doc.pdf.id)) added = addToLibrary(doc.pdf, 0, doc.folderId) || added;
    }
    return added;
  }
  async function openFromLibrary(id, kind, folderId) {
    finish();
    const entry = (data.library || []).find(item => item.id === id);
    if (!entry) throw new Error("Deze PDF staat niet meer in de bibliotheek.");
    let reference;
    try { reference = await window.WorkplacePdf.reference(id); }
    catch (error) {
      notify(`${entry.name} uit de cloud halen…`, "", null, 60000);
      await window.WorkplacePdf.cloudFetch(id, entry.name);
      reference = await window.WorkplacePdf.reference(id);
    }
    const doc = M.createDocument(kind, crypto.randomUUID());
    doc.title = entry.name.replace(/\.pdf$/i, "").slice(0, 120) || "PDF";
    doc.folderId = folderId === undefined ? (active().folderId || null) : folderId;
    doc.pdf = reference;
    if (kind === "page") doc.pages = Math.min(400, Math.max(1, reference.pages.length));
    data.documents.push(doc);
    data.activeId = doc.id;
    if (!persist()) { data.documents = data.documents.filter(item => item !== doc); throw new Error("Opslaan mislukt."); }
    tab("writing");
    selectDocument();
    notify(`${entry.name} geopend als ${kind === "page" ? "schrift" : "whiteboard"}. Schrijf er gewoon op.`, "", null, 5000);
    return doc.id;
  }

  // Korte melding onderin met optioneel een knop (bijv. "Zet terug"). Verdwijnt vanzelf.
  let toastTimer = null;
  function notify(text, actionLabel = "", action = null, ms = 7000) {
    const toast = $("toast");
    if (!toast) { $("save-status").textContent = text; return; }
    const message = document.createElement("span");
    message.textContent = text;
    const parts = [message];
    if (actionLabel && action) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = actionLabel;
      button.addEventListener("click", () => { toast.hidden = true; try { action(); } catch (error) { report(error); } });
      parts.push(button);
    }
    toast.replaceChildren(...parts);
    toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, ms);
  }

  function restoreFromTrash(id) {
    finish();
    const item = (data.trash || []).find(entry => entry.doc.id === id);
    if (!item) throw new Error("Dit document staat niet meer in de prullenbak.");
    const folder = item.folderTitle ? data.folders.find(entry => normalizedFolderTitle(entry.title) === normalizedFolderTitle(item.folderTitle)) : null;
    const doc = { ...item.doc, folderId: folder ? folder.id : null };
    if (data.documents.some(entry => entry.id === doc.id)) doc.id = crypto.randomUUID();
    const previous = data;
    data = { ...data, documents: [...data.documents, doc], trash: data.trash.filter(entry => entry !== item), activeId: doc.id };
    try { M.validate(data); } catch (error) { data = previous; throw error; }
    if (!persist()) { data = previous; throw new Error("Terugzetten mislukt: opslag vol."); }
    selectDocument();
    notify(`"${doc.title || "Zonder titel"}" is terug${folder ? ` in ${folder.title}` : ""}.`);
    return doc.id;
  }

  function purgeOldTrash() {
    const limit = Date.now() - 30 * 24 * 3600 * 1000;
    if ((data.trash || []).some(item => item.deletedAt < limit)) data.trash = data.trash.filter(item => item.deletedAt >= limit);
  }

  function finish(event, reason = "bediening") {
    if (!gesture || (event && gesture.id !== event.pointerId)) return;
    const old = gesture;
    clearTimeout(old.holdTimer);
    clearPrediction();
    // Losgelaten terwijl het snelmenu openstond: dat stipje was "menu openen", geen inkt.
    if (old.quickOpen && old.stroke) old.stroke = null;
    if (event && event.type === "pointerup" && old.stroke && old.stroke.shape) {
      // Herkende of gekozen vorm: het laatste penpunt bepaalt de grootte.
      const end = old.snapped ? snappedPoint(event) : M.point(event.clientX, event.clientY, $("drawing").getBoundingClientRect(), active().view);
      if (end) old.stroke.points[1] = end;
    } else if (event && event.type === "pointerup" && old.stroke) {
      addSamples([event]);
      if (old.steady && !old.stroke.shape) {
        // Het filter loopt een fractie achter: laat de lijn eindigen waar de pen echt van het scherm ging.
        const tip = M.point(event.clientX, event.clientY, $("drawing").getBoundingClientRect(), active().view);
        steadySettle(old.steady, tip, old.stroke.points);
        const last = old.stroke.points[old.stroke.points.length - 1];
        if (Math.hypot(tip.x - last.x, tip.y - last.y) > .3) old.stroke.points.push(last.w === undefined ? tip : { ...tip, w: last.w });
      }
    }
    if (event && event.type === "pointerup" && old.tool === "eraser") {
      eraseAt(M.point(event.clientX, event.clientY, $("drawing").getBoundingClientRect(), active().view));
    }
    if (event && event.type === "pointercancel") {
      diagnostics.cancelled++;
    }
    endDiagnostics(old, event ? event.type : reason);
    let scratchNote = "";
    if (old.stroke) {
      const scratched = autoScratchEnabled() && !old.stroke.shape && old.stroke.brush !== "highlighter"
        ? M.scribbleErase(active().strokes, old.stroke.points, old.stroke.width, strokeBounds) : null;
      if (scratched && scratched.changed) {
        // Doorgekrast: de krabbel zelf wordt niet bewaard, de inkt eronder verdwijnt in een ongedaan-stap.
        remember(active().strokes.slice());
        active().strokes = scratched.strokes;
        if (selection) selection = null;
        scratchNote = `Doorgekrast: ${scratched.removed} ${scratched.removed === 1 ? "streek" : "streken"} weg. Ongedaan zet ze terug.`;
        old.scratched = true;
      } else {
        if (!old.stroke.shape) old.stroke.points = M.simplifyPoints(old.stroke.points, Math.max(.55, old.stroke.width * .08));
        remember(active().strokes.slice());
        active().strokes.push(old.stroke);
        drawStroke(worldContext("saved-drawing"), old.stroke);
        old.committed = true;
      }
    } else if (old.tool === "eraser" && old.changed) {
      remember(old.before);
    } else if (old.tool === "scratch-eraser" && old.changed) {
      remember(old.before);
    } else if (old.tool === "select-ink" && old.moveSelection) {
      if (old.moved) remember(old.before, old.beforeBlocks);
    } else if (old.tool === "select-ink" && old.lassoPoints?.length && (!event || event.type !== "pointercancel")) {
      selection = selectWithLasso(old.lassoPoints);
    } else if (old.tool === "select-ink") {
      selection = null;
    }
    const textTap = old.tool === "text-tap" && event && event.type === "pointerup" &&
      Math.hypot(event.clientX - old.clientX, event.clientY - old.clientY) < 12;
    gesture = null;
    clear("drawing");
    livePoints = 0;
    if ($("drawing").hasPointerCapture(old.id)) $("drawing").releasePointerCapture(old.id);
    persistSoon();
    if (scratchNote) $("save-status").textContent = scratchNote;
    updateControls();
    updateSelectionButtons();
    if (!old.stroke || old.scratched) render();
    if (textTap) openTextEditor(M.point(event.clientX, event.clientY, $("drawing").getBoundingClientRect(), active().view));
    if (old.committed && window.WorkplaceSmart) {
      try { window.WorkplaceSmart.afterStroke(active(), old.stroke); }
      catch (error) { console.warn("Werkplek: vakjes:", error.message); }
    }
  }

  function autoScratchEnabled() {
    try { return localStorage.getItem("remy-ipad-auto-scratch") !== "0"; } catch (error) { return true; }
  }

  function remember(before, beforeBlocks) {
    undo.push(snapshot(before, beforeBlocks));
    if (undo.length > 50) undo.shift();
    redo = [];
  }

  function eraseAt(point) {
    const result = M.erase(active().strokes, gesture.lastPoint, point, gesture.eraserRadius / active().view.scale, strokeBounds);
    gesture.lastPoint = point;
    if (result.changed) {
      gesture.changed = true;
      active().strokes = result.strokes;
      markDirty(result.dirty);
      scheduleRender();
    }
  }

  function scratchEraseAt(point) {
    const before = active().strokes;
    const from = gesture.lastPoint;
    const radius = Math.max(12, gesture.eraserRadius / active().view.scale);
    const box = { left: Math.min(from.x, point.x) - radius, top: Math.min(from.y, point.y) - radius,
      right: Math.max(from.x, point.x) + radius, bottom: Math.max(from.y, point.y) + radius };
    const removed = [];
    const kept = before.filter(stroke => {
      const drop = !stroke.shape && M.intersectsBounds(strokeBounds(stroke), box) && M.hitStroke(stroke, from, point, radius);
      if (drop) removed.push(strokeBounds(stroke));
      return !drop;
    });
    gesture.lastPoint = point;
    if (kept.length !== before.length) {
      gesture.changed = true;
      active().strokes = kept;
      for (const bounds of removed) markDirty(bounds);
      scheduleRender();
    }
  }

  function copySelection(cut = false) {
    if (!hasSelection()) return;
    const doc = active();
    const picked = new Set(selection.indexes), pickedBlocks = new Set(selection.blocks || []);
    inkClipboard = {
      strokes: doc.strokes.filter((_, index) => picked.has(index)).map(stroke => JSON.parse(JSON.stringify(stroke))),
      blocks: (doc.textBlocks || []).filter((_, index) => pickedBlocks.has(index)).map(block => ({ ...block }))
    };
    if (cut) {
      remember(doc.strokes.slice(), (doc.textBlocks || []).slice());
      doc.strokes = doc.strokes.filter((_, index) => !picked.has(index));
      if (pickedBlocks.size) doc.textBlocks = doc.textBlocks.filter((_, index) => !pickedBlocks.has(index));
      selection = null;
      persist();
      render();
    }
    updateSelectionButtons();
  }

  // ---- 📏 Recht: regels recht, letters even groot, netjes op de lijnen ----
  // Het blijft jouw handschrift: elke regel wordt alleen gedraaid, geschaald en verschoven als geheel.
  const percentile = (values, p) => { const sorted = values.slice().sort((a, b) => a - b); return sorted[Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))))]; };

  // v90 "🪄 Netter": bovenop recht zetten ook per woord de lettergrootte gelijk trekken, de
  // woordafstanden gelijkmatiger maken en het trillen uit elke lijn halen. Het blijft jouw
  // handschrift (zoals Smart Script in Apple Notities): niets wordt vervangen door een lettertype.
  function smoothInk(points) {
    if (points.length < 5) return points;
    let out = points;
    for (let pass = 0; pass < 2; pass++) {
      out = out.map((p, i) => i === 0 || i === out.length - 1 ? p
        : { ...p, x: (out[i - 1].x + 2 * p.x + out[i + 1].x) / 4, y: (out[i - 1].y + 2 * p.y + out[i + 1].y) / 4 });
    }
    return out;
  }

  function straightenLines(strokes, kind, neat = false) {
    const info = strokes.map((stroke, index) => {
      const b = strokeBounds(stroke);
      return { index, stroke, b, cy: (b.top + b.bottom) / 2, h: b.bottom - b.top, ink: !stroke.shape && stroke.brush !== "highlighter" };
    });
    const inky = info.filter(item => item.ink);
    if (!inky.length) return null;
    const typical = Math.max(6, percentile(inky.map(item => item.h), .6));
    // 1. Regels vinden: streken met ongeveer hetzelfde midden horen bij elkaar.
    const lines = [];
    for (const item of info.slice().sort((a, b) => a.cy - b.cy)) {
      const line = lines[lines.length - 1];
      if (line && item.cy - line.cy < typical * .8) {
        line.items.push(item);
        line.cy = line.items.reduce((sum, value) => sum + value.cy, 0) / line.items.length;
      } else lines.push({ items: [item], cy: item.cy });
    }
    // 2. Per regel: scheefstand meten (lineaire regressie over alle inktpunten) en recht draaien.
    for (const line of lines) {
      const points = line.items.filter(item => item.ink).flatMap(item => item.stroke.points);
      if (!points.length) { line.points = line.items.flatMap(item => item.stroke.points); }
      const source = points.length ? points : line.points;
      const mx = source.reduce((s, p) => s + p.x, 0) / source.length, my = source.reduce((s, p) => s + p.y, 0) / source.length;
      let sxx = 0, sxy = 0;
      for (const p of source) { sxx += (p.x - mx) ** 2; sxy += (p.x - mx) * (p.y - my); }
      const width = Math.max(...source.map(p => p.x)) - Math.min(...source.map(p => p.x));
      line.angle = width > typical * 3 && sxx ? Math.max(-.3, Math.min(.3, Math.atan(sxy / sxx))) : 0;
      line.center = { x: mx, y: my };
      const cos = Math.cos(-line.angle), sin = Math.sin(-line.angle);
      line.rotate = p => ({ x: mx + (p.x - mx) * cos - (p.y - my) * sin, y: my + (p.x - mx) * sin + (p.y - my) * cos });
      const ys = source.map(p => line.rotate(p).y);
      line.body = Math.max(3, percentile(ys, .85) - percentile(ys, .15));
      line.baseline = percentile(ys, .9);
      line.left = Math.min(...line.items.flatMap(item => item.stroke.points.map(p => line.rotate(p).x)));
    }
    // 3. Letters even groot: elke regel naar de middelste lettergrootte (met grenzen, het blijft jouw schrift).
    const target = percentile(lines.map(line => line.body), .5);
    for (const line of lines) line.scale = Math.max(.75, Math.min(1.33, target / line.body));
    // 4. Netjes onder elkaar: op een schriftblad op de lijnen, op een bord met gelijke afstand.
    const minLeft = Math.min(...lines.map(line => line.left));
    let previous = -Infinity;
    const gaps = lines.slice(1).map((line, i) => line.baseline - lines[i].baseline);
    const spacing = gaps.length ? Math.max(target * 1.6, percentile(gaps, .5)) : 0;
    lines.forEach((line, i) => {
      let base;
      if (kind === "page") {
        const page = Math.max(0, Math.floor(line.baseline / 1144));
        const top = page * 1144;
        base = top + 31 + 32 * Math.round((line.baseline - top - 31) / 32);
        if (base <= previous) base = previous + 32;
      } else {
        base = i === 0 ? line.baseline : Math.max(previous + spacing * .9, Math.min(previous + spacing * 1.1, line.baseline));
      }
      previous = base;
      line.targetBase = base;
      line.targetLeft = line.left - minLeft < typical * 1.5 ? minLeft : line.left;
    });
    const out = new Map();
    for (const line of lines) {
      const move = p => {
        const r = line.rotate(p);
        return { ...p, x: line.targetLeft + (r.x - line.left) * line.scale, y: line.targetBase + (r.y - line.baseline) * line.scale };
      };
      if (!neat) {
        for (const item of line.items) out.set(item.index, { ...item.stroke, points: item.stroke.points.map(move) });
        continue;
      }
      // Netter: eerst alles recht, dan per woord.
      const moved = line.items.map(item => {
        const points = item.stroke.points.map(move);
        const xs = points.map(p => p.x), ys = points.map(p => p.y);
        return { item, points, left: Math.min(...xs), right: Math.max(...xs), ys, ink: item.ink };
      }).sort((a, b) => a.left - b.left);
      const wordGap = typical * .55 * line.scale;
      const words = [];
      for (const m of moved) {
        const word = words[words.length - 1];
        if (word && m.left - word.right < wordGap) { word.parts.push(m); word.right = Math.max(word.right, m.right); }
        else words.push({ parts: [m], left: m.left, right: m.right });
      }
      const lineBody = target;
      const gaps = words.slice(1).map((word, i) => word.left - words[i].right);
      const gapTarget = gaps.length ? Math.max(wordGap, percentile(gaps, .5)) : 0;
      let shift = 0;
      words.forEach((word, i) => {
        if (i > 0) {
          const gap = gaps[i - 1];
          // Halverwege naar de gewone woordafstand, en nooit een woord tegen het vorige aan.
          shift += Math.max(wordGap, gap + (gapTarget - gap) * .5) - gap;
        }
        const ys = word.parts.filter(m => m.ink).flatMap(m => m.ys);
        const body = ys.length ? Math.max(3, percentile(ys, .85) - percentile(ys, .15)) : lineBody;
        const k = Math.max(.85, Math.min(1.18, Math.pow(lineBody / body, .6)));
        const base = line.targetBase, x0 = word.left, dx = shift;
        for (const m of word.parts) {
          const points = m.points.map(p => ({ ...p, x: x0 + dx + (p.x - x0) * k, y: base + (p.y - base) * k }));
          out.set(m.item.index, { ...m.item.stroke, points: m.item.ink ? smoothInk(points) : points });
        }
        // Een woord dat groter werd duwt de rest iets op.
        shift += (k - 1) * (word.right - x0);
      });
    }
    return { strokes: strokes.map((stroke, index) => out.get(index) || stroke), lines: lines.length };
  }

  function straightenSelection(neat = false) {
    if (!selection?.indexes?.length) { notify("Selecteer eerst handschrift met de lasso."); return; }
    const doc = active();
    const picked = selection.indexes.filter(index => doc.strokes[index]);
    const result = straightenLines(picked.map(index => doc.strokes[index]), doc.kind, neat === true);
    if (!result) { notify("Geen handschrift in de selectie om recht te zetten."); return; }
    remember(doc.strokes.slice(), (doc.textBlocks || []).slice());
    const strokes = doc.strokes.slice();
    picked.forEach((index, i) => { strokes[index] = result.strokes[i]; });
    doc.strokes = strokes;
    persist();
    render();
    notify(neat === true ? `🪄 ${result.lines} regel${result.lines === 1 ? "" : "s"} netter gemaakt.` : `📏 ${result.lines} regel${result.lines === 1 ? "" : "s"} recht gezet.`,
      "Ongedaan", () => $("undo")?.click());
  }

  // ---- ✨ Netjes: spelling verbeteren (Nederlands) ----
  // Getypte tekst: spelling, hoofdletters en leestekens verbeterd, woorden blijven staan.
  // Handschrift in de lasso: uitgeschreven als nette getypte tekst eronder.
  const TIDY_RULES = "Verbeter alleen spelling, hoofdletters en leestekens volgens de Nederlandse spelling (Groene Boekje). " +
    "Verander geen woorden, zinsbouw of betekenis. Laat namen, getallen, eenheden, afkortingen en vaktermen (zoals PWN, UF-RO, DWAT, AKF, LWS) precies staan. " +
    "Behoud de regeleinden. Geef alleen de verbeterde tekst terug, zonder uitleg, aanhalingstekens of Markdown.";

  function tidyAllowed(retry) {
    const hub = window.WorkplaceWerkhub;
    if (!window.AiChat || !hub) { notify("AI-module is niet geladen. Herlaad de app."); return false; }
    if (hub.hasAiConsent()) return true;
    notify("Mag AI (Gemini, buiten PWN) deze tekst lezen om de spelling te verbeteren?", "Ja, altijd", () => { hub.giveAiConsent(); retry(); }, 15000);
    return false;
  }

  const cleanAnswer = text => String(text || "").replace(/```[a-z]*\n?|```/gi, "").trim();

  async function tidyText(text) {
    if (text.length > 5000) throw new Error("Te veel tekst in één keer (maximaal 5000 tekens). Selecteer minder.");
    const answer = cleanAnswer(await window.AiChat.sendPrompt("gemini", `${TIDY_RULES}\n\nTekst:\n${text}`));
    if (!answer) throw new Error("AI gaf geen tekst terug.");
    return answer;
  }

  async function tidySelection() {
    if (!hasSelection() || !tidyAllowed(tidySelection)) return;
    const doc = active();
    const strokes = selection.indexes.map(index => doc.strokes[index]).filter(stroke => stroke && !stroke.box);
    const blockIndexes = (selection.blocks || []).filter(index => (doc.textBlocks || [])[index]);
    const bounds = selectionBounds();
    notify("✨ Bezig met netjes maken…", "", null, 20000);
    try {
      const beforeStrokes = doc.strokes.slice(), beforeBlocks = (doc.textBlocks || []).slice();
      let blocks = beforeBlocks.slice(), changed = 0, written = "";
      for (const index of blockIndexes) {
        const fixed = await tidyText(blocks[index].text);
        if (fixed !== blocks[index].text) { blocks[index] = { ...blocks[index], text: fixed.slice(0, 20000) }; changed++; }
      }
      if (strokes.length) {
        if (blocks.length >= 100) throw new Error("Maximaal 100 tekstblokken per blad. Maak een nieuw blad.");
        const canvas = inkCanvas(strokes, { reading: true });
        const image = window.AiChat.cropInk(canvas, { x: 0, y: 0, width: canvas.width, height: canvas.height });
        written = cleanAnswer(await window.AiChat.readHandwriting(image,
          "Verbeter daarna alleen spelling, hoofdletters en leestekens volgens de Nederlandse spelling; woorden en betekenis blijven gelijk."));
        if (written) blocks.push({ text: written.slice(0, 20000), x: bounds.left, y: bounds.bottom + 20 });
      }
      if (active() !== doc) throw new Error("Je bent van blad gewisseld; er is niets veranderd.");
      if (!changed && !written) { notify(blockIndexes.length ? "Spelling was al goed. ✓" : "Geen tekst gevonden in de selectie."); return; }
      remember(beforeStrokes, beforeBlocks);
      doc.textBlocks = blocks;
      persist();
      render();
      if (written) {
        const ink = new Set(strokes);
        notify("✨ Uitgeschreven tekst staat eronder. Handschrift weghalen?", "Weghalen", () => {
          remember(doc.strokes.slice(), (doc.textBlocks || []).slice());
          doc.strokes = doc.strokes.filter(stroke => !ink.has(stroke));
          selection = null;
          persist();
          render();
          updateSelectionButtons();
        }, 12000);
      } else {
        notify(`✨ Spelling verbeterd in ${changed} tekstblok${changed === 1 ? "" : "ken"}. Ongedaan zet het terug.`);
      }
    } catch (error) {
      notify(`Netjes maken mislukt: ${error.message || error}`);
    }
  }

  async function tidyNotes() {
    const field = $("text");
    const text = field.value.trim();
    if (!text) { notify("Typ eerst iets in de notities."); return; }
    if (!tidyAllowed(tidyNotes)) return;
    notify("✨ Bezig met netjes maken…", "", null, 20000);
    try {
      const fixed = await tidyText(field.value);
      if (fixed === field.value.trim()) { notify("Spelling was al goed. ✓"); return; }
      const before = field.value;
      field.value = fixed;
      field.dispatchEvent(new Event("input", { bubbles: true }));
      notify("✨ Spelling verbeterd.", "Ongedaan", () => { field.value = before; field.dispatchEvent(new Event("input", { bubbles: true })); });
    } catch (error) {
      notify(`Netjes maken mislukt: ${error.message || error}`);
    }
  }

  function pasteSelection() {
    const doc = active();
    const room = Math.max(0, 100 - (doc.textBlocks || []).length);
    const blocks = inkClipboard.blocks.slice(0, room);
    if (!inkClipboard.strokes.length && !blocks.length) return;
    remember(doc.strokes.slice(), (doc.textBlocks || []).slice());
    const pasted = inkClipboard.strokes.map(stroke => ({
      ...JSON.parse(JSON.stringify(stroke)),
      points: stroke.points.map(point => ({ ...point, x: point.x + 24, y: point.y + 24 }))
    }));
    const pastedBlocks = blocks.map(block => ({ ...block, x: block.x + 24, y: block.y + 24 }));
    const start = doc.strokes.length, blockStart = (doc.textBlocks || []).length;
    doc.strokes = [...doc.strokes, ...pasted];
    if (pastedBlocks.length) doc.textBlocks = [...(doc.textBlocks || []), ...pastedBlocks];
    selection = { indexes: pasted.map((_, index) => start + index), blocks: pastedBlocks.map((_, index) => blockStart + index) };
    inkClipboard = { strokes: pasted, blocks: pastedBlocks };
    persist();
    updateSelectionButtons();
    render();
  }

  function setFocusLabel(on) {
    const button = $("focus");
    const label = on ? "Terug naar overzicht" : "Brede schrijfmodus";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", String(on));
    button.querySelector("span").textContent = on ? "⤢" : "↔";
    button.querySelector("small").textContent = on ? "Terug" : "Breed";
  }

  function tab(name) {
    finish();
    pinch = null;
    touches.clear();
    document.body.classList.remove("writing-focus", "vel-modus");
    $("vel-tab")?.setAttribute("aria-pressed", "false");
    setFocusLabel(false);
    for (const section of ["today", "writing", "werk", "kluis", "dumpnotes", "meetdata"]) { const element = $(section); if (element) element.hidden = section !== name; }
    document.querySelectorAll("[data-tab]").forEach(button => button.setAttribute("aria-pressed", String(button.dataset.tab === name)));
    if (name === "writing" && !blocked) render();
    if (name === "dumpnotes") $("toast").hidden = true;   // de melding lag op de telefoon over de lijst heen
    if (name === "dumpnotes" && !blocked) renderDumpNotities();
    document.dispatchEvent(new CustomEvent("werkplek-tab", { detail: name }));
  }

  const defaultFolders = [
    { key: "dwat-akf", title: "DWAT/AKF", formType: "dwat-akf" },
    { key: "lws", title: "LWS", formType: "lws" },
    { key: "lmra-tra", title: "LMRA / TRA", forms: ["lmra", "tra"] },
    { key: "billa-meeting", title: "Billa / Meeting" },
    { key: "uf-ro", title: "UF-RO" },
    { key: "overveen", title: "Overveen" },
    { key: "waag", title: "Waag" },
    { key: "pwn-guidelines", title: "PWN Guidelines" },
    { key: "pwn-contacten-routes", title: "PWN Contacten en Routes" },
    { key: "opleidingen-cursus", title: "Opleidingen / Cursus" },
    { key: "notities-zelf-leren", title: "Notities / Zelf leren" },
    // Notities die je in de WerkHub-dump als "notitie" sorteert, komen hier als schriftblad binnen.
    // Geen vast notitieblad: de knop opent de nieuwste notitie uit de dump.
    { key: "uit-de-dump", title: "📥 Uit de Dump", inbox: true }
  ];

  function normalizedFolderTitle(value) {
    return String(value).trim().toLowerCase().replace(/\s*&\s*/g, " en ").replace(/\s*\/\s*/g, "/").replace(/\s+/g, " ");
  }

  function fixedDocumentId(definition) {
    return definition.formType ? `form-${definition.formType}` : `notes-${definition.key}`;
  }

  // Oude, willekeurige ids van vaste documenten omzetten naar vaste ids (eenmalig per apparaat).
  // De oude ids worden onthouden zodat de sync ze in de cloud als verwijderd markeert.
  function migrateFixedIds() {
    const renamed = [];
    for (const definition of defaultFolders) {
      if (definition.forms) continue;
      if (definition.inbox) continue;
      const fixedId = fixedDocumentId(definition);
      if (data.documents.some(doc => doc.id === fixedId)) continue;
      const folder = fixedFolder(definition);
      const doc = definition.formType
        ? data.documents.find(item => item.formType === definition.formType)
        : data.documents.find(item => folder && item.folderId === folder.id && item.title === `${definition.title} - notities`);
      if (!doc) continue;
      renamed.push(doc.id);
      if (data.activeId === doc.id) data.activeId = fixedId;
      doc.id = fixedId;
    }
    if (renamed.length) {
      try {
        const old = JSON.parse(localStorage.getItem("remy-ipad-sync-renamed") || "[]");
        localStorage.setItem("remy-ipad-sync-renamed", JSON.stringify([...new Set([...old, ...renamed])]));
      } catch (error) { /* sync ruimt het dan niet op; geen dataverlies */ }
    }
  }

  function fixedFolder(definition) {
    const target = normalizedFolderTitle(definition.title);
    return data.folders.find(folder => normalizedFolderTitle(folder.title) === target) || null;
  }

  function ensureDefaultFolders() {
    const map = new Map((data.folders || []).map(folder => [normalizedFolderTitle(folder.title), folder]));
    for (const definition of defaultFolders) {
      const key = normalizedFolderTitle(definition.title);
      if (!map.has(key)) {
        data.folders.push({ id: crypto.randomUUID(), title: definition.title });
        map.set(key, data.folders[data.folders.length - 1]);
      }
    }
    for (const doc of data.documents) {
      if (!doc.formType) continue;
      const definition = defaultFolders.find(item => item.formType === doc.formType || item.forms?.includes(doc.formType));
      if (!definition) continue;
      const folder = map.get(normalizedFolderTitle(definition.title));
      doc.folderId = folder.id;
      if (doc.title === "Nieuwe DWAT/AKF-meetlijst" || doc.title === "Nieuwe LWS-meetlijst") {
        doc.title = definition.formType === "dwat-akf" ? "DWAT/AKF meetstatus" : "LWS meetstatus";
      }
    }
  }

  function renderFolderButtons() {
    const container = $("folder-buttons");
    if (!container || !data) return;
    const knop = (title, isActive, open) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = title;
      button.title = `Open ${title}`;
      button.classList.toggle("active", isActive);
      button.setAttribute("aria-pressed", String(isActive));
      button.addEventListener("click", () => { try { open(); } catch (error) { report(error); } });
      return button;
    };
    // De map "📥 Uit de Dump" staat sinds v87 niet meer tussen de werkmappen maar als eigen knop
    // 📥 Dump notities naast 🔐 Kluis (renderDumpNotities). De map zelf en zijn bladen blijven bestaan.
    const vast = defaultFolders.filter(definition => !definition.inbox).map(definition => {
      const folder = fixedFolder(definition);
      const button = knop(definition.title, !!folder && active() && active().folderId === folder.id, () => openFixedFolder(definition));
      button.dataset.folderKey = definition.key;
      return button;
    });
    // v88: eigen mappen (＋ Map) staan er ook bij, na de vaste, op alfabet.
    const vasteTitels = new Set(defaultFolders.map(definition => normalizedFolderTitle(definition.title)));
    const eigen = data.folders
      .filter(folder => folder.title && !vasteTitels.has(normalizedFolderTitle(folder.title)))
      .sort((a, b) => a.title.localeCompare(b.title, "nl"))
      .map(folder => {
        const button = knop(folder.title, !!active() && active().folderId === folder.id, () => openEigenMap(folder));
        button.dataset.folderId = folder.id;
        const weg = Object.assign(document.createElement("button"), { type: "button", className: "map-weg", textContent: "✕",
          title: `Map ${folder.title} verwijderen`, ariaLabel: `Map ${folder.title} verwijderen` });
        weg.addEventListener("click", event => { event.stopPropagation(); try { verwijderMap(folder); } catch (error) { report(error); } });
        const vak = document.createElement("span");
        vak.className = "eigen-map";
        vak.append(button, weg);
        return vak;
      });
    // v95: eigen mappen (vaak van collega's) ingeklapt, zodat je niet door een muur van knoppen zoekt.
    const wasOpen = container.querySelector(".eigen-mappen")?.open;
    const vak = document.createElement("details");
    vak.className = "eigen-mappen";
    vak.open = wasOpen ?? eigen.some(item => item.querySelector(".active"));
    const raster = document.createElement("div");
    raster.className = "folder-grid";
    raster.append(...eigen);
    vak.append(Object.assign(document.createElement("summary"), { textContent: `Eigen mappen (${eigen.length})` }), raster);
    container.replaceChildren(...vast, ...(eigen.length ? [vak] : []));
  }

  // ---- Eigen map verwijderen (v89) ----
  // Er gaat nooit inhoud weg: de schriften en borden in de map gaan naar "Zonder map", PDF's blijven
  // in de bibliotheek staan. De map zelf verdwijnt, ook op je andere apparaten: data.removedFolders
  // ({title, at}) gaat mee in de sync (rij __folders__), zodat een ander apparaat hem niet terugzet.
  // Maak je later weer een map met dezelfde naam, dan wint de nieuwste (createdAt tegen at).
  const MAP_WEG_MAX = 200;
  function mapIsWeg(title, createdAt = 0) {
    const key = normalizedFolderTitle(title);
    return (data.removedFolders || []).some(item => normalizedFolderTitle(item.title) === key && (Number(item.at) || 0) >= (Number(createdAt) || 0));
  }
  function vergeetMapWeg(title) {
    const key = normalizedFolderTitle(title);
    data.removedFolders = (data.removedFolders || []).filter(item => normalizedFolderTitle(item.title) !== key);
  }
  function haalMapWeg(folder, at) {
    for (const doc of data.documents) if (doc.folderId === folder.id) doc.folderId = null;
    data.folders = data.folders.filter(item => item.id !== folder.id);
    vergeetMapWeg(folder.title);
    data.removedFolders = [...(data.removedFolders || []), { title: folder.title, at }].slice(-MAP_WEG_MAX);
  }
  function verwijderMap(folder) {
    finish();
    const isVast = defaultFolders.some(definition => normalizedFolderTitle(definition.title) === normalizedFolderTitle(folder.title));
    if (isVast) throw new Error("Een vaste werkmap kan niet weg.");
    const inhoud = data.documents.filter(doc => doc.folderId === folder.id);
    const vraag = inhoud.length
      ? `Map "${folder.title}" verwijderen?\n\n${inhoud.length === 1 ? "Het schrift erin blijft bewaard en komt" : `De ${inhoud.length} schriften erin blijven bewaard en komen`} onder "Zonder map".`
      : `Lege map "${folder.title}" verwijderen?`;
    if (!window.confirm(vraag)) return;
    const vorige = { folders: data.folders, removed: data.removedFolders, ids: inhoud.map(doc => doc.id) };
    haalMapWeg(folder, Date.now());
    if (!persist()) {
      data.folders = vorige.folders;
      data.removedFolders = vorige.removed;
      for (const doc of data.documents) if (vorige.ids.includes(doc.id)) doc.folderId = folder.id;
      throw new Error("Map niet verwijderd: lokale opslag mislukt.");
    }
    selectDocument();
    notify(`Map "${folder.title}" is weg${inhoud.length ? `, de schriften staan onder "Zonder map"` : ""}.`, "Zet terug", () => {
      if (!data.folders.some(item => item.id === folder.id)) data.folders.push({ ...folder, createdAt: Date.now() });
      vergeetMapWeg(folder.title);
      for (const doc of data.documents) if (vorige.ids.includes(doc.id) && !doc.folderId) doc.folderId = folder.id;
      persist();
      selectDocument();
    });
  }

  // Eigen map openen: het laatst toegevoegde schrift of bord daarin, anders een nieuw notitieblad.
  function openEigenMap(folder) {
    finish();
    const bladen = data.documents.filter(item => item.folderId === folder.id && !item.formType && (item.kind === "page" || item.kind === "board"));
    let doc = bladen[bladen.length - 1] || data.documents.filter(item => item.folderId === folder.id).pop();
    if (!doc) {
      doc = M.createDocument("page", crypto.randomUUID());
      doc.folderId = folder.id;
      doc.title = `${folder.title} - notities`;
      data.documents.push(doc);
    }
    data.activeId = doc.id;
    if (!persist()) throw new Error(`Map ${folder.title} kon niet worden geopend.`);
    selectDocument();
  }

  // 📥 Dump notities (v87): alle schriftbladen in de map "📥 Uit de Dump", nieuwste bovenaan.
  // Ze komen binnen uit de WerkHub-Dump en uit NotitieHub (tabel werkplek_documents). Alleen tonen
  // en openen; er wordt hier niets gewist.
  // v91: Dump notities zijn gewone notities. Lezen en typen gebeurt hier in het tabblad zelf,
  // niet meer via een schriftblad in de Werkmap. Opslag blijft hetzelfde (de map "📥 Uit de Dump"
  // in werkplek_documents), zodat WerkHub en NotitieHub er gewoon in blijven schrijven.
  let dumpOpen = null;
  function dumpMap() {
    const definition = defaultFolders.find(item => item.inbox);
    return definition && fixedFolder(definition);
  }
  function nieuweDumpNotitie() {
    try {
      const folder = dumpMap();
      if (!folder) throw new Error("De notitiemap ontbreekt.");
      const doc = M.createDocument("page", crypto.randomUUID());
      doc.folderId = folder.id;
      doc.gemaakt = Date.now();
      window.WorkplaceZoek?.wis();   // anders valt je nieuwe notitie buiten de zoekopdracht
      doc.title = `Notitie ${new Date().toLocaleDateString("nl-NL", { day: "numeric", month: "short" })}`;
      data.documents.push(doc);
      if (!persist()) throw new Error("Notitie kon niet worden opgeslagen.");
      dumpOpen = doc.id;
      renderDumpNotities();
      $("dumpnote-tekst")?.focus();
    } catch (error) { report(error); }
  }
  let dumpVeld = null;   // het vak van de notitie die nu open staat
  const verversVeld = id => { if (dumpOpen && dumpVeld?.id === dumpOpen && (!id || id === dumpOpen) && !$("dumpnotes").hidden) dumpVeld.ververs(); };
  function renderDumpNotities() {
    const lijst = $("dumpnotes-lijst");
    if (!lijst || !data) return;
    const folder = dumpMap();
    const docs = folder ? data.documents.filter(doc => doc.folderId === folder.id) : [];
    // Nieuwe bladen komen achteraan in data.documents binnen, dus omgekeerd = nieuwste bovenaan.
    docs.reverse();
    $("dumpnotes-aantal").textContent = docs.length ? `${docs.length}` : "";
    if (!docs.length) {
      $("notitie-gevonden").textContent = "";
      lijst.replaceChildren(Object.assign(document.createElement("li"), { className: "dumpnotes-leeg", textContent: "Nog geen notities. Tik op ＋ Nieuwe notitie, of zet er een in de WerkHub-Dump of NotitieHub." }));
      return;
    }
    const Z = window.WorkplaceZoek;
    const { rijen, vraag, gefilterd } = Z ? Z.kies(docs, dumpOpen) : { rijen: docs.map(doc => ({ doc })), vraag: "", gefilterd: false };
    $("notitie-gevonden").textContent = vraag || gefilterd ? (rijen.length ? `${rijen.length} van ${docs.length} notities` : "") : "";
    if (!rijen.length) {
      lijst.replaceChildren(Object.assign(document.createElement("li"), { className: "dumpnotes-leeg", textContent: vraag
        ? `Niets gevonden${gefilterd ? " in deze periode. Tik op Alles om verder terug te zoeken." : ". Probeer een ander of korter woord."} Handschrift dat AI nog niet gelezen heeft, kun je niet vinden.`
        : "Geen notities in deze periode. Tik op Alles." }));
      return;
    }
    let bijnaKop = false;
    lijst.replaceChildren(...rijen.flatMap(({ doc, datum, bijna }) => {
      const li = document.createElement("li"), uit = [li];
      if (bijna && !bijnaKop) { bijnaKop = true; uit.unshift(Object.assign(document.createElement("li"), { className: "dumpnotes-kop", textContent: "Lijkt erop" })); }
      const blokken = (doc.textBlocks || []).map(blok => blok.text || "").filter(Boolean).join("\n");
      const handschrift = (doc.strokes || []).length;
      if (dumpOpen === doc.id) {
        li.className = "dumpnote dumpnote-open";
        const titel = Object.assign(document.createElement("input"), { type: "text", value: doc.title || "", maxLength: 120, placeholder: "Titel", className: "dumpnote-titel" });
        const tekst = Object.assign(document.createElement("textarea"), { id: "dumpnote-tekst", value: doc.text || "", maxLength: 20000, rows: 8, placeholder: "Typ je notitie…" });
        tekst.setAttribute("lang", "nl");
        // Alleen bewaren wat je zelf aanpast. AI of een ander apparaat kan de notitie intussen
        // aangevuld hebben; een oud vak mag dat nooit overschrijven.
        const nuDoc = () => data.documents.find(item => item.id === doc.id) || doc;
        let vorigeTitel = titel.value, vorigeTekst = tekst.value;
        const bewaar = () => {
          const d = nuDoc();
          if (titel.value !== vorigeTitel) { d.title = titel.value.trim() || "Notitie"; vorigeTitel = titel.value; }
          if (tekst.value !== vorigeTekst) { d.text = tekst.value; vorigeTekst = tekst.value; }
          persistSoon();
        };
        titel.addEventListener("input", bewaar);
        tekst.addEventListener("input", bewaar);
        dumpVeld = { id: doc.id, ververs() {
          if (!tekst.isConnected) return;
          const d = nuDoc();
          if (titel.value !== (d.title || "") && document.activeElement !== titel) { titel.value = d.title || ""; vorigeTitel = titel.value; }
          if (tekst.value !== (d.text || "")) {
            const plek = document.activeElement === tekst ? [tekst.selectionStart, tekst.selectionEnd] : null;
            tekst.value = d.text || ""; vorigeTekst = tekst.value;
            if (plek) tekst.setSelectionRange(...plek);
          }
          const oud = li.querySelector(".vel-taken");
          if (d.blad) { const vers = velTakenLijst(d); if (oud) oud.replaceWith(vers); else tekst.after(vers); }
        } };
        const klaar = Object.assign(document.createElement("button"), { type: "button", textContent: "✓ Klaar", className: "dumpnote-klaar" });
        klaar.addEventListener("click", () => { bewaar(); persist(); dumpOpen = null; renderDumpNotities(); });
        li.append(titel, tekst);
        if (doc.blad) li.append(velTakenLijst(doc));
        if (blokken) li.append(Object.assign(document.createElement("p"), { className: "dumpnote-extra", textContent: blokken }));
        const knoppen = Object.assign(document.createElement("div"), { className: "dumpnote-knoppen" });
        knoppen.append(klaar);
        if (handschrift) {
          const schrift = Object.assign(document.createElement("button"), { type: "button", textContent: "✍️ Handschrift bekijken" });
          schrift.addEventListener("click", () => {
            try { bewaar(); finish(); data.activeId = doc.id; if (!persist()) throw new Error("Notitie kon niet worden geopend."); tab("writing"); selectDocument(); }
            catch (error) { report(error); }
          });
          knoppen.append(schrift);
        }
        li.append(knoppen);
        return uit;
      }
      const knop = Object.assign(document.createElement("button"), { type: "button", className: "dumpnote" });
      const tekst = [doc.text || "", blokken].join("\n").trim().replace(/^SAMENVATTING\n/, "").split("\n\nUITGESCHREVEN\n")[0];
      const wachtOpAi = doc.blad === "wacht";
      knop.append(
        Object.assign(document.createElement("b"), { textContent: doc.title || "Notitie" }),
        Object.assign(document.createElement("span"), { className: "dumpnote-tekst", textContent: tekst || (wachtOpAi ? "✨ Wordt nog gelezen, je handschrift staat er al" : handschrift ? "✍️ alleen handschrift" : "Leeg, tik om te typen") })
      );
      if (vraag) {
        // Laat het stuk zien waar je zoekwoord staat, ook als dat ver in de notitie zit.
        knop.querySelector("b").replaceChildren(Z.kleur(doc.title || "Notitie", vraag).knoop);
        const stuk = [doc.text, blokken, doc.transcript].map(deel => Z.kleur(deel, vraag, 220)).find(deel => deel.raak);
        if (stuk) knop.querySelector("span").replaceChildren(stuk.knoop);
      }
      const wanneer = Z?.datumTekst(datum);
      if (wanneer) knop.querySelector("b").after(Object.assign(document.createElement("small"), { className: "dumpnote-datum", textContent: wanneer }));
      if (doc.velTaken?.length) knop.append(Object.assign(document.createElement("small"), { textContent: `✓ ${doc.velTaken.length} ${doc.velTaken.length === 1 ? "taak" : "taken"} in WerkHub` }));
      // Een notitie van het notitieblad open je om te lezen: geen toetsenbord, en bovenaan beginnen.
      knop.addEventListener("click", () => { Z?.stop(); dumpOpen = doc.id; renderDumpNotities(); if (!doc.blad && !vraag) $("dumpnote-tekst")?.focus(); });
      li.append(knop);
      return uit;
    }));
  }

  // ---- ✍️ Notitieblad (v95, zie notitieblad.js) ----
  // doc.blad: "open" = het blad waar je nu op schrijft, "wacht" = moet nog gelezen worden,
  // "taken" = gelezen, taken nog versturen, "klaar". Zonder blad: een gewoon schrift, zoals altijd.
  function openVelDoc() {
    const open = data.documents.filter(doc => doc.blad === "open");
    const zichtbaar = open.find(doc => doc.id === data.activeId);   // altijd eerst het blad dat je voor je hebt
    if (zichtbaar) return zichtbaar;
    return open.filter(doc => doc.strokes.length || doc.text.trim()).pop() || open.pop() || null;
  }
  // Alleen het apparaat waarop het laatst geschreven is, rondt een stil blad vanzelf af (velVan gaat mee in de sync).
  const APPARAAT = (() => { try { let id = localStorage.getItem("remy-ipad-apparaat"); if (!id) { id = crypto.randomUUID(); localStorage.setItem("remy-ipad-apparaat", id); } return id; } catch (error) { return crypto.randomUUID(); } })();
  function velVanHier() { const doc = data && active(); if (doc?.blad === "open" && doc.velVan !== APPARAAT) { doc.velVan = APPARAAT; persistSoon(); } }
  function nieuwVel() {
    const doc = M.createDocument("page", crypto.randomUUID());
    doc.title = "Notitieblad";
    doc.blad = "open";
    data.documents.push(doc);
    return doc;
  }
  function openVel() {
    finish();
    const doc = openVelDoc() || nieuwVel();
    data.activeId = doc.id;
    if (!persist()) throw new Error("Het notitieblad kon niet worden geopend.");
    tab("writing");
    document.body.classList.add("vel-modus");
    document.querySelector('[data-tab="writing"]').setAttribute("aria-pressed", "false");
    $("vel-tab").setAttribute("aria-pressed", "true");
    selectDocument();
  }
  function velTakenLijst(doc) {
    const vak = document.createElement("div");
    vak.className = "vel-taken";
    const lees = Object.assign(document.createElement("button"), { type: "button", textContent: "✨ Opnieuw lezen" });
    lees.addEventListener("click", () => window.WorkplaceVel.opnieuw(doc.id));
    if (doc.blad === "wacht" || doc.blad === "taken") { vak.append(lees); return vak; }
    for (const taak of doc.velTaken || []) {
      const rij = document.createElement("p");
      const weg = Object.assign(document.createElement("button"), { type: "button", textContent: "✕", ariaLabel: `Taak ${taak.titel} weghalen uit WerkHub` });
      weg.addEventListener("click", async () => {
        weg.disabled = true;
        try { await window.WorkplaceVel.haalTaakWeg(doc.id, taak.id); rij.remove(); }
        catch (error) { weg.disabled = false; notify(`Weghalen lukte niet: ${error.message}`); }
      });
      const dag = taak.datum ? new Date(`${taak.datum}T12:00:00`).toLocaleDateString("nl-NL", { weekday: "short", day: "numeric", month: "short" }) : "";
      rij.append(Object.assign(document.createElement("span"), { textContent: `✓ ${taak.titel}${dag ? ` · ${dag}` : ""}${taak.tijd ? ` ${taak.tijd}` : ""}` }), weg);
      vak.append(rij);
    }
    if ((doc.strokes || []).length) vak.append(lees);
    return vak;
  }

  function openFixedFolder(definition) {
    finish();
    const folder = fixedFolder(definition);
    if (!folder) throw new Error(`Werkmap ${definition.title} ontbreekt.`);
    if (definition.forms) { openSafety("lmra"); return; }
    if (definition.inbox) {
      const nieuwste = data.documents.filter(item => item.folderId === folder.id).pop();
      if (!nieuwste) { notify("Nog niks uit de Dump. Wat je in WerkHub als notitie sorteert, komt hier als schriftblad binnen."); return; }
      data.activeId = nieuwste.id;
      if (!persist()) throw new Error(`Werkmap ${definition.title} kon niet worden geopend.`);
      selectDocument();
      return;
    }
    let doc = definition.formType
      ? data.documents.find(item => item.formType === definition.formType)
      : data.documents.find(item => item.folderId === folder.id);
    if (!doc) {
      // Vaste ids, zodat elk apparaat hetzelfde meetformulier en notitieblad gebruikt (cloud-sync).
      const fixedId = fixedDocumentId(definition);
      doc = definition.formType
        ? M.createMeasurementDocument(definition.formType, fixedId)
        : M.createDocument("page", fixedId);
      doc.folderId = folder.id;
      if (!definition.formType) doc.title = `${definition.title} - notities`;
      data.documents.push(doc);
    }
    data.activeId = doc.id;
    if (!persist()) throw new Error(`Werkmap ${definition.title} kon niet worden geopend.`);
    selectDocument();
  }

  (async () => {
  try {
    window.WorkplaceStore.onError(error => {
      $("save-status").textContent = "Niet opgeslagen! Download een back-up.";
      report(error);
    });
    const stored = await window.WorkplaceStore.load(localStorage, () => {
      $("save-status").textContent = "⏳ De opslag van dit apparaat wordt wakker. Even wachten, dit gaat vanzelf.";
    });
    data = stored === null ? null : M.validate(JSON.parse(stored));
    if (!data) {
      const doc = M.createDocument("page", crypto.randomUUID());
      data = { version: 1, activeId: doc.id, documents: [doc], folders: [] };
    }
    data.folders = data.folders || [];
    purgeOldTrash();
    ensureDefaultFolders();
    migrateFixedIds();
    backfillLibrary();
    persist();
  } catch (error) {
    blocked = true;
    $("save-status").textContent = "Opslag niet beschikbaar. Schrijven geblokkeerd.";
    report(error);
    $("writing").querySelectorAll("button, input, select, textarea").forEach(el => { el.disabled = true; });
  }

  if (!blocked) {
    renderLmraCard();
    $("lmra-card-archive")?.addEventListener("click", () => { try { openQuickLmra(false, null, true); } catch (error) { report(error); } });
    $("lmra-card-open")?.addEventListener("click", () => { try { openQuickLmra(); } catch (error) { report(error); } });
    $("lmra-card-new")?.addEventListener("click", () => { try { openQuickLmra(true); } catch (error) { report(error); } });
    for (const [id, field] of [["lmra-dialog-task", "lmra.task"], ["lmra-dialog-location", "lmra.location"], ["lmra-dialog-measures", "lmra.measures"]]) {
      $(id).addEventListener("input", () => { if (!quickDoc) return; quickDoc.formData[field] = $(id).value; refreshTitleOf(quickDoc); quickLmraChanged(); });
    }
    $("lmra-dialog-alles")?.addEventListener("click", () => {
      if (!quickDoc) return;
      for (const [key] of LMRA_QUESTIONS) if (!quickDoc.formData[`q.${key}`]) quickDoc.formData[`q.${key}`] = "ja";
      $("lmra-dialog-list").replaceChildren(lmraButtons(quickDoc, quickLmraChanged));
      quickLmraChanged();
    });
    $("lmra-dialog-close")?.addEventListener("click", () => { persist(); $("lmra-dialog").close(); });
    $("lmra-dialog-new")?.addEventListener("click", () => { try { openQuickLmra(true); } catch (error) { report(error); } });
    $("lmra-dialog-full")?.addEventListener("click", () => {
      const doc = quickDoc;
      $("lmra-dialog").close();
      finish();
      data.activeId = doc.id;
      persist();
      tab("writing");
      selectDocument();
    });
    $("tra-card-open")?.addEventListener("click", () => { try { openSafety("tra"); } catch (error) { report(error); } });
  }
  $("today-date").textContent = new Date().toLocaleDateString("nl-NL", { weekday: "long", day: "numeric", month: "long" });
  document.querySelectorAll("[data-tab]").forEach(button => button.addEventListener("click", () => tab(button.dataset.tab)));

  if (!blocked) {
    window.WorkplaceWriting = {
      currentId() { finish(); return active().id; },
      // Documenten voor opslag in WerkHub. Meetlijsten blijven lokaal; PDF-bestanden gaan niet mee.
      exportForSync(all, quiet = false) {
        // quiet: automatische sync mag een lopende penstreek nooit afbreken.
        if (quiet && gesture) return null;
        if (!quiet) finish();
        const docs = (all ? data.documents : [active()]).filter(doc => !doc.formType);
        return docs.map(doc => {
          const copy = JSON.parse(JSON.stringify(doc));
          delete copy.pdf;
          delete copy.folderId;
          return { id: doc.id, title: doc.title || "", kind: doc.kind, folder_title: doc.folderId ? folderTitle(doc.folderId) : null,
            data: copy, had_pdf: !!doc.pdf };
        });
      },
      hasDocument(id) { return data.documents.some(doc => doc.id === id); },
      // ---- PDF-bibliotheek (library.js) ----
      libraryList() { return (data.library || []).map(item => ({ ...item })); },
      libraryFolders() { return data.folders.map(folder => ({ id: folder.id, title: folder.title })); },
      // Map op naam opzoeken, en aanmaken als hij nog niet bestaat (gaat mee in de sync).
      ensureFolder(title) {
        const target = normalizedFolderTitle(title);
        let folder = data.folders.find(item => normalizedFolderTitle(item.title) === target);
        if (!folder) {
          folder = { id: crypto.randomUUID(), title, createdAt: Date.now() };
          vergeetMapWeg(title);
          data.folders.push(folder);
          if (!persist()) { data.folders = data.folders.filter(item => item !== folder); throw new Error("Map aanmaken mislukt: opslag vol."); }
        }
        return folder.id;
      },
      currentFolderId() {
        const chosen = $("content-folder").value;
        if (chosen === noFolderValue) return null;
        return chosen && data.folders.some(folder => folder.id === chosen) ? chosen : (active().folderId || null);
      },
      async libraryAdd(file, folderId, onProgress) {
        const reference = await window.WorkplacePdf.importFile(file, null, onProgress);
        addToLibrary(reference, file.size, folderId);
        if (!persist()) throw new Error("Opslaan mislukt.");
        window.WorkplacePdf.cloudUpload(reference.id).catch(error => console.warn("Werkplek: PDF-upload volgt later:", error.message));
        return reference.id;
      },
      libraryRemove(id) {
        const before = data.library || [];
        data.library = before.filter(item => item.id !== id);
        if (!persist()) { data.library = before; throw new Error("Opslaan mislukt."); }
        window.WorkplaceSync?.noteDeleted(`pdf-${id}`);
        document.dispatchEvent(new CustomEvent("library-changed"));
      },
      libraryUsage(id) { return data.documents.filter(doc => doc.pdf && doc.pdf.id === id).map(doc => ({ id: doc.id, title: doc.title, kind: doc.kind })); },
      openFromLibrary,
      // ---- cloud-sync (sync.js) ----
      syncDocs() {
        const isDefault = folder => defaultFolders.some(definition => normalizedFolderTitle(definition.title) === normalizedFolderTitle(folder.title));
        const docs = data.documents.map(doc => {
          const copy = { ...doc };
          delete copy.view;
          delete copy.folderId;
          return { id: doc.id, kind: doc.formType ? "form" : doc.kind, title: doc.title || "",
            folder_title: doc.folderId ? folderTitle(doc.folderId) : null, json: JSON.stringify(copy), pdf: doc.pdf || null,
            empty: !doc.strokes.length && !(doc.textBlocks || []).length && !String(doc.text || "").trim() && !Object.keys(doc.formData || {}).length };
        });
        const custom = data.folders.filter(folder => !isDefault(folder)).map(folder => folder.title).sort();
        const aangemaakt = Object.fromEntries(data.folders.filter(folder => !isDefault(folder) && folder.createdAt).map(folder => [folder.title, folder.createdAt]));
        docs.push({ id: "__folders__", kind: "meta", title: "Mappen", folder_title: null,
          json: JSON.stringify({ folders: custom, aangemaakt, removed: (data.removedFolders || []).slice().sort((a, b) => a.at - b.at) }) });
        for (const item of data.library || []) {
          docs.push({ id: `pdf-${item.id}`, kind: "meta", title: item.name.slice(0, 120), folder_title: item.folderTitle, json: JSON.stringify({ type: "pdf", ...item }) });
        }
        return docs;
      },
      // Wijzigingen van een ander apparaat toepassen. Geeft per id terug: applied | busy | invalid.
      applyRemote(rows) {
        const result = {};
        const typing = () => document.activeElement instanceof HTMLElement && document.activeElement.matches("#writing input, #writing textarea, #writing select");
        let activeChanged = false, changed = false;
        const folderFor = title => {
          if (!title) return null;
          const key = normalizedFolderTitle(title);
          let folder = data.folders.find(item => normalizedFolderTitle(item.title) === key);
          if (!folder && mapIsWeg(title)) return null;   // verwijderde map niet terugzetten (v89)
          if (!folder && data.folders.length < 100) {
            folder = { id: crypto.randomUUID(), title: String(title).slice(0, 120) };
            data.folders.push(folder);
          }
          return folder ? folder.id : null;
        };
        for (const row of rows) {
          if (row.kind === "meta" && (String(row.id).startsWith("pdf-") || (row.data && row.data.type === "pdf"))) {
            data.library = data.library || [];
            const pdfId = String(row.id).replace(/^pdf-/, "");
            const at = data.library.findIndex(item => item.id === pdfId);
            if (row.deleted) { if (at >= 0) data.library.splice(at, 1); }
            else if (row.data && typeof row.data.name === "string") {
              const entry = { id: pdfId, name: row.data.name.slice(0, 255), pages: Math.min(300, Math.max(0, Number(row.data.pages) || 0)),
                size: Math.max(0, Number(row.data.size) || 0), folderTitle: typeof row.data.folderTitle === "string" ? row.data.folderTitle.slice(0, 120) : null,
                addedAt: Number(row.data.addedAt) || Date.now() };
              if (at >= 0) data.library[at] = entry; else data.library.push(entry);
            }
            result[row.id] = "applied";
            changed = true;
            document.dispatchEvent(new CustomEvent("library-changed"));
            continue;
          }
          if (row.kind === "meta") {
            const meta = row.data || {};
            // Eerst wat op een ander apparaat verwijderd is (v89), dan pas mappen toevoegen.
            for (const weg of (Array.isArray(meta.removed) ? meta.removed : [])) {
              if (!weg || typeof weg.title !== "string" || !weg.title.trim() || !Number.isFinite(Number(weg.at))) continue;
              const key = normalizedFolderTitle(weg.title);
              if (defaultFolders.some(definition => normalizedFolderTitle(definition.title) === key)) continue;
              const hier = data.folders.find(item => normalizedFolderTitle(item.title) === key);
              if (hier && (Number(hier.createdAt) || 0) > Number(weg.at)) continue;   // hier daarna opnieuw gemaakt
              const bekend = (data.removedFolders || []).find(item => normalizedFolderTitle(item.title) === key);
              if (hier) haalMapWeg(hier, Number(weg.at));
              else if (!bekend || bekend.at < Number(weg.at)) { vergeetMapWeg(weg.title); data.removedFolders = [...(data.removedFolders || []), { title: weg.title.slice(0, 120), at: Number(weg.at) }].slice(-MAP_WEG_MAX); }
            }
            const aangemaakt = meta.aangemaakt && typeof meta.aangemaakt === "object" ? meta.aangemaakt : {};
            for (const title of (Array.isArray(meta.folders) ? meta.folders : [])) {
              if (typeof title !== "string" || !title.trim()) continue;
              const nieuw = Number(aangemaakt[title]) || 0;
              if (nieuw && !mapIsWeg(title, nieuw)) vergeetMapWeg(title);   // daar na het verwijderen opnieuw gemaakt
              const id = folderFor(title);
              const folder = id && data.folders.find(item => item.id === id);
              if (folder && nieuw && !folder.createdAt) folder.createdAt = nieuw;
            }
            result[row.id] = "applied";
            changed = true;
            continue;
          }
          const index = data.documents.findIndex(doc => doc.id === row.id);
          const isActive = row.id === data.activeId;
          if (isActive && (gesture || typing())) { result[row.id] = "busy"; continue; }
          if (row.deleted) {
            if (index >= 0) {
              const removed = data.documents[index];
              data.trash = [{ deletedAt: Date.now(), folderTitle: removed.folderId ? folderTitle(removed.folderId) : null, doc: { ...removed, folderId: null } }, ...(data.trash || [])].slice(0, 100);
              data.documents.splice(index, 1);
              if (!data.documents.length) data.documents.push(M.createDocument("page", crypto.randomUUID()));
              if (isActive) { data.activeId = data.documents[0].id; activeChanged = true; }
              changed = true;
            }
            result[row.id] = "applied";
            continue;
          }
          const previous = index >= 0 ? data.documents[index] : null;
          const doc = { ...(row.data || {}), id: row.id, folderId: folderFor(row.folder_title),
            view: previous ? previous.view : (row.data && row.data.view) || { x: 0, y: 0, scale: 1 } };
          try {
            M.validate({ version: 1, activeId: doc.id, documents: [doc], folders: data.folders });
          } catch (error) {
            console.warn("Werkplek-sync: document overgeslagen:", row.id, error.message);
            result[row.id] = "invalid";
            continue;
          }
          if (index >= 0) data.documents[index] = doc; else data.documents.push(doc);
          if (isActive) activeChanged = true;
          result[row.id] = "applied";
          changed = true;
        }
        if (changed) {
          persist();
          if (activeChanged) selectDocument(); else { list(); renderFolderButtons(); }
        }
        if (changed && !$("dumpnotes")?.hidden) { if (dumpOpen) verversVeld(); else renderDumpNotities(); }
        return result;
      },
      // ---- voor slim.js / nu.js (zoeken, prullenbak, versies, vakjes) ----
      notify,
      activeDocumentId() { return data.activeId; },
      isDrawing() { return !!gesture; },
      listDocuments() {
        return data.documents.filter(doc => !doc.formType).map(doc => ({
          id: doc.id, title: doc.title || "", kind: doc.kind, folder: folderTitle(doc.folderId),
          text: [doc.text || "", ...(doc.textBlocks || []).map(block => block.text)].join("\n"),
          transcript: doc.transcript || "", strokes: doc.strokes.length, transcriptStrokes: doc.transcriptStrokes || 0, blad: doc.blad || "",
          defaultTitle: !doc.title || /^Nieuw (schriftblad|whiteboard)$/.test(doc.title) || / - notities$/.test(doc.title)
        }));
      },
      // Alle taakvakjes die nog open staan, over alle schriften en borden.
      openBoxes() {
        const list = [];
        for (const doc of data.documents) {
          if (doc.formType) continue;
          for (const stroke of doc.strokes) {
            if (!stroke.box || stroke.box.done) continue;
            const b = strokeBounds(stroke);
            list.push({ docId: doc.id, docTitle: doc.title || "Zonder titel", title: stroke.box.title || "", inWerkhub: !!stroke.box.taskId, x: b.left, y: b.top });
          }
        }
        return list;
      },
      // Naar een plek op een blad springen (bijvoorbeeld een vakje).
      goTo(id, x, y) {
        this.openDocument(id);
        const view = active().view;
        view.x = x - 40 / view.scale;
        view.y = y - 80 / view.scale;
        persistSoon();
        render();
      },
      openDocument(id) {
        finish();
        if (!data.documents.some(doc => doc.id === id)) throw new Error("Dit document bestaat niet meer.");
        data.activeId = id;
        persist();
        tab("writing");
        selectDocument();
      },
      documentCanvas(id) {
        const doc = data.documents.find(item => item.id === id);
        if (!doc || doc.formType) return null;
        return doc.strokes.length ? inkCanvas(doc.strokes, { reading: true }) : null;
      },
      readStrips(id) {
        const doc = data.documents.find(item => item.id === id);
        return doc && !doc.formType ? readingStrips(doc.strokes) : [];
      },
      // ---- Notitieblad (notitieblad.js) ----
      openVel,
      openNotitie(id) { window.WorkplaceZoek?.wis(); dumpOpen = data.documents.some(doc => doc.id === id) ? id : null; tab("dumpnotes"); $("dumpnote-tekst")?.scrollIntoView({ block: "center" }); },
      // Zoeken of filteren: een open notitie eerst bewaren en dichtdoen.
      zoekNotities() { if (dumpOpen) { persist(); dumpOpen = null; } renderDumpNotities(); },
      renderNotities() { if (!$("dumpnotes").hidden && !dumpOpen) renderDumpNotities(); },
      velOpen() {
        const doc = data && openVelDoc();
        return doc ? { id: doc.id, streken: doc.strokes.length, getypt: doc.text.trim() || (doc.textBlocks || []).length > 0 } : null;
      },
      velVanHier,
      velStil() { return data ? data.documents.filter(doc => doc.blad === "open" && doc.velVan === APPARAAT).map(doc => ({ id: doc.id, streken: doc.strokes.length, zichtbaar: doc.id === data.activeId && document.body.classList.contains("vel-modus") && !$("writing").hidden })) : []; },
      velInfo(id) {
        const doc = data.documents.find(item => item.id === id);
        if (!doc || !doc.blad) return null;
        return { stand: doc.blad, titel: doc.title, tekst: doc.text.trim(), getypt: [doc.text, ...(doc.textBlocks || []).map(blok => blok.text)].join("\n").trim(),
          taken: doc.velTaken || [], weg: doc.velWeg || [], nr: doc.velNr || 0, aiTekst: doc.velTekst || "", vakjes: doc.strokes.filter(stroke => stroke.box?.title).map(stroke => stroke.box.title) };
      },
      velUpdate(id, velden) {
        const doc = data.documents.find(item => item.id === id);
        if (!doc) return false;
        const vorige = { ...doc };
        Object.assign(doc, velden);
        if (velden.transcript !== undefined) doc.transcriptStrokes = doc.strokes.length;
        if (persist()) { if (id === data.activeId) { $("title").value = doc.title; $("text").value = doc.text; } verversVeld(id); return true; }
        Object.assign(doc, vorige);
        return false;
      },
      // Het blad naar 📝 Notities schuiven en een nieuw leeg blad klaarleggen.
      velKlaar(stand, id) {
        finish();
        const doc = id ? data.documents.find(item => item.id === id && item.blad === "open") : openVelDoc(), folder = dumpMap();
        if (!doc || !folder) throw new Error("De notitiemap ontbreekt.");
        const vorige = { documents: data.documents, activeId: data.activeId };
        const wasActief = data.activeId === doc.id;
        const klaar = { ...doc, blad: stand, folderId: folder.id, gemaakt: doc.gemaakt || Date.now(),
          title: doc.title === "Notitieblad" ? `Notitie ${new Date().toLocaleDateString("nl-NL", { day: "numeric", month: "short" })}` : doc.title };
        data.documents = [...data.documents.filter(item => item !== doc), klaar];   // achteraan = bovenaan bij Notities
        // Een leeg blad, nooit het volle blad van een ander apparaat.
        const leeg = item => item.blad === "open" && !item.strokes.length && !item.text.trim() && !(item.textBlocks || []).length;
        const nieuw = data.documents.find(leeg) || nieuwVel();
        if (wasActief) data.activeId = nieuw.id;
        if (!persist()) { data.documents = vorige.documents; data.activeId = vorige.activeId; throw new Error("Bewaren lukte niet, je blad staat er nog."); }
        if (wasActief) selectDocument(); else list();
        return klaar.id;
      },
      setTranscript(id, transcript, title) {
        const doc = data.documents.find(item => item.id === id);
        if (!doc) return false;
        doc.transcript = String(transcript || "").slice(0, 20000);
        doc.transcriptStrokes = doc.strokes.length;
        if (title) {
          doc.title = String(title).slice(0, 120);
          if (doc.id === data.activeId && document.activeElement !== $("title")) $("title").value = doc.title;
          list();
        }
        return persist();
      },
      trashList() {
        return (data.trash || []).map(item => ({ id: item.doc.id, title: item.doc.title || "", kind: item.doc.kind, folder: item.folderTitle, deletedAt: item.deletedAt }));
      },
      restoreFromTrash,
      purgeFromTrash(id) {
        const previous = data.trash;
        data.trash = (data.trash || []).filter(item => item.doc.id !== id);
        if (!persist()) { data.trash = previous; throw new Error("Opslaan mislukt."); }
        window.WorkplaceSync?.noteDeleted(id);
      },
      documentSnapshot(id) {
        const doc = data.documents.find(item => item.id === id);
        return doc && !doc.formType ? JSON.stringify(doc) : null;
      },
      restoreVersion(id, json) {
        finish();
        const doc = data.documents.find(item => item.id === id);
        if (!doc) throw new Error("Dit document bestaat niet meer.");
        const version = JSON.parse(json);
        if (!version || version.id !== id || !Array.isArray(version.strokes)) throw new Error("Deze versie hoort niet bij dit document.");
        const before = JSON.stringify(doc);
        const next = { ...version, id: doc.id, folderId: doc.folderId, pdf: doc.pdf };
        if (!next.pdf) delete next.pdf;
        const documents = data.documents.map(item => item.id === id ? next : item);
        const candidate = { ...data, documents };
        M.validate(candidate);
        const previous = data;
        data = candidate;
        if (!persist()) { data = previous; throw new Error("Terugzetten mislukt: opslag vol."); }
        if (data.activeId === id) selectDocument();
        return before;
      },
      // Streken in een gebied (wereldcoördinaten) van het open document, als plaatje voor AI.
      inkIn(rect, exclude = null) {
        const doc = active();
        const strokes = doc.strokes.filter(stroke => stroke !== exclude && !stroke.box && M.intersectsBounds(strokeBounds(stroke), rect));
        return strokes.length ? { canvas: inkCanvas(strokes), count: strokes.length } : null;
      },
      inkFor(strokes) { return inkCanvas(strokes, { reading: true }); },
      hasTypedSelection() { return !isMeasurement() && !!selection?.blocks?.length; },
      activeDocument() { return isMeasurement() ? null : active(); },
      selectedStrokes() {
        if (isMeasurement() || !selection?.indexes?.length) return [];
        return selection.indexes.map(index => active().strokes[index]).filter(Boolean);
      },
      strokeBounds,
      changed() { velVanHier(); persist(); render(); },
      refresh() { render(); },
      importFromSync(row) {
        finish();
        if (!row || typeof row.id !== "string" || !row.data || typeof row.data !== "object") throw new Error("WerkHub gaf een ongeldig document.");
        const doc = { ...row.data, id: row.id, title: typeof row.title === "string" ? row.title : row.data.title };
        delete doc.pdf;
        delete doc.formType;
        delete doc.formData;
        let folder = null;
        if (row.folder_title) {
          const target = normalizedFolderTitle(row.folder_title);
          folder = data.folders.find(item => normalizedFolderTitle(item.title) === target) || null;
        }
        const folders = folder || !row.folder_title ? data.folders : [...data.folders, { id: crypto.randomUUID(), title: String(row.folder_title).slice(0, 120) }];
        if (!folder && row.folder_title) folder = folders[folders.length - 1];
        doc.folderId = folder ? folder.id : null;
        const documents = data.documents.some(item => item.id === doc.id)
          ? data.documents.map(item => item.id === doc.id ? doc : item)
          : [...data.documents, doc];
        const next = { ...data, folders, documents, activeId: doc.id };
        M.validate(next);
        const previous = data;
        data = next;
        if (!persist()) { data = previous; throw new Error("Lokaal opslaan mislukt. Download eerst een back-up."); }
        selectDocument();
        return doc.title || "Zonder titel";
      },
      async createBackup() {
        finish();
        const snapshot = JSON.parse(JSON.stringify(data));
        return window.WorkplacePdf.backup(snapshot);
      },
      async restoreBackup(backup) {
        finish();
        const restored = await window.WorkplacePdf.restore(backup, M.validate);
        await window.WorkplaceStore.saveNow(JSON.stringify(M.validate(restored)));
        location.reload();
      },
      // Back-up openen zonder iets kwijt te raken: mappen op naam samenvoegen, documenten met
      // hetzelfde id vervangen, de rest erbij zetten.
      async mergeBackup(backup) {
        finish();
        const incoming = await window.WorkplacePdf.restore(backup, M.validate);
        const folders = [...data.folders];
        const folderMap = new Map();
        for (const folder of incoming.folders || []) {
          const match = folders.find(item => normalizedFolderTitle(item.title) === normalizedFolderTitle(folder.title));
          if (match) folderMap.set(folder.id, match.id);
          else { folders.push(folder); folderMap.set(folder.id, folder.id); }
        }
        const documents = [...data.documents];
        let added = 0, replaced = 0;
        for (const doc of incoming.documents || []) {
          const copy = { ...doc, folderId: doc.folderId ? (folderMap.get(doc.folderId) || null) : doc.folderId };
          const index = documents.findIndex(item => item.id === doc.id);
          if (index >= 0) { documents[index] = copy; replaced++; } else { documents.push(copy); added++; }
        }
        const next = { ...data, folders, documents };
        M.validate(next);
        const previous = data;
        data = next;
        if (!persist()) { data = previous; throw new Error("Lokaal opslaan mislukt: de opslag is vol."); }
        selectDocument();
        return { added, replaced };
      },
      captureInk() {
        finish();
        if (isMeasurement()) throw new Error("Open een schrift of whiteboard om handschrift te selecteren.");
        return inkCanvas(active().strokes);
      },
      // Herkennen (v90): het gekozen stuk opnieuw tekenen op leesformaat, alleen met de streken die erin vallen.
      readRegion(rect) {
        const doc = active();
        if (!doc || isMeasurement(doc)) throw new Error("Open een schrift of whiteboard om handschrift te herkennen.");
        const strokes = doc.strokes.filter(stroke => {
          const b = strokeBounds(stroke);
          return b.right >= rect.left && b.left <= rect.right && b.bottom >= rect.top && b.top <= rect.bottom;
        });
        if (!strokes.length) throw new Error("Geen peninkt in dit stuk. Sleep over je geschreven tekst.");
        return inkCanvas(strokes, { reading: true, clip: rect });
      },
      readSelection() {
        if (!hasSelection()) return null;
        const doc = active();
        const strokes = selection.indexes.map(index => doc.strokes[index]).filter(Boolean);
        return strokes.length ? inkCanvas(strokes, { reading: true }) : null;
      },
      // Voor "Opslaan als taak": de lasso-selectie (of anders het hele blad) als plaatje plus getypte tekst.
      captureSelection() {
        finish();
        if (isMeasurement()) throw new Error("Open een schrift of whiteboard om een taak uit te maken.");
        const doc = active();
        const selected = hasSelection();
        const strokes = selected ? selection.indexes.map(index => doc.strokes[index]).filter(Boolean) : doc.strokes;
        const blocks = selected ? selection.blocks.map(index => (doc.textBlocks || [])[index]).filter(Boolean) : (doc.textBlocks || []);
        return { selected, canvas: strokes.some(stroke => stroke.brush !== "highlighter" && !stroke.box) ? inkCanvas(strokes, { reading: true }) : null, text: blocks.map(block => block.text).join("\n").trim() };
      },
      insertAnswer(documentId, text) {
        finish();
        if (active().id !== documentId) throw new Error("Het oorspronkelijke blad is niet meer geopend. Open dat blad en probeer opnieuw.");
        if (typeof text !== "string" || !text.trim() || text.length > 20000) throw new Error("AI-antwoord is leeg of te groot om toe te voegen (maximaal 20.000 tekens).");
        const doc = active();
        if ((doc.textBlocks || []).length >= 100) throw new Error("Maximaal 100 tekstblokken per document. Maak een nieuw blad of bord.");
        const block = { text, x: doc.view.x + 24, y: doc.view.y + 24 };
        const ctx = worldContext("saved-drawing");
        ctx.font = "18px system-ui, sans-serif";
        const before = snapshot();
        const beforeView = { ...doc.view };
        for (const stroke of doc.strokes) {
          let left = Infinity, right = -Infinity, bottom = -Infinity;
          for (const point of stroke.points) {
            left = Math.min(left, point.x - stroke.width / 2);
            right = Math.max(right, point.x + stroke.width / 2);
            bottom = Math.max(bottom, point.y + stroke.width / 2);
          }
          if (right >= block.x - 8 && left <= block.x + 608) block.y = Math.max(block.y, bottom + 24);
        }
        for (const previous of doc.textBlocks || []) {
          if (Math.abs(previous.x - block.x) < 616) {
            block.y = Math.max(block.y, previous.y + textLines(ctx, previous.text).length * 24 + 24);
          }
        }
        doc.textBlocks = [...(doc.textBlocks || []), block];
        const rect = $("drawing").getBoundingClientRect();
        if (block.y > doc.view.y + rect.height / doc.view.scale - 48) doc.view.y = block.y - 24;
        if (!persist()) {
          restore(before);
          doc.view = beforeView;
          render();
          throw new Error("AI-antwoord niet toegevoegd: lokale opslag mislukt. Download een back-up.");
        }
        undo.push(before);
        if (undo.length > 50) undo.shift();
        redo = [];
        render();
      }
    };
    // Oude PDF-lijst is vervangen door de PDF-bibliotheek (library.js).
    async function refreshPdfLibrary() { document.dispatchEvent(new CustomEvent("library-changed")); }

    // PDF openen als schrift of whiteboard (één of meer tegelijk), in de gekozen map.
    async function openPdfs(files, kind) {
      finish();
      if (!files.length) return;
      const original = active();
      const chosen = $("content-folder").value;
      const folderId = chosen === noFolderValue ? null
        : (chosen && data.folders.some(folder => folder.id === chosen) ? chosen : original.folderId || null);
      const reusable = !isMeasurement(original) && original.kind === kind && !original.pdf &&
        !original.strokes.length && !(original.textBlocks || []).length && (original.folderId || null) === folderId;
      let added = 0, lastDoc = null;
      const failed = [];
      $("pdf-open").disabled = true;
      try {
        for (const [index, file] of files.entries()) {
          notify(files.length > 1 ? `PDF ${index + 1} van ${files.length} openen: ${file.name}…` : `PDF openen: ${file.name}…`, "", null, 60000);
          try {
            const reference = await window.WorkplacePdf.importFile(file, null, (number, total) => {
              if (total > 5 && (number === 1 || number % 5 === 0)) notify(`${files.length > 1 ? `PDF ${index + 1} van ${files.length}: ` : ""}pagina ${number} van ${total} verwerken…`, "", null, 60000);
            });
            let doc;
            if (index === 0 && reusable) doc = original;
            else {
              doc = M.createDocument(kind, crypto.randomUUID());
              doc.folderId = folderId;
              data.documents.push(doc);
            }
            if (doc.title === "Nieuw schriftblad" || doc.title === "Nieuw whiteboard" || !doc.title) {
              doc.title = file.name.replace(/\.pdf$/i, "").slice(0, 120) || "PDF";
            }
            doc.pdf = reference;
            addToLibrary(reference, file.size, folderId);
            if (kind === "page") doc.pages = Math.min(400, Math.max(doc.pages || 1, reference.pages.length));
            if (!persist()) {
              if (doc !== original) data.documents = data.documents.filter(item => item.id !== doc.id); else delete doc.pdf;
              throw new Error("opslag vol");
            }
            added++;
            lastDoc = doc;
            window.WorkplacePdf.cloudUpload(reference.id).catch(error => console.warn("Werkplek: PDF-upload volgt later:", error.message));
          } catch (error) {
            failed.push(`${file.name}: ${error.message}`);
          }
        }
        if (lastDoc) { data.activeId = lastDoc.id; persist(); selectDocument(); }
        await refreshPdfLibrary();
        const soort = kind === "page" ? "schrift" : "whiteboard";
        if (failed.length) notify(`Niet gelukt: ${failed.join("; ")}`, "", null, 12000);
        else notify(`${added === 1 ? "PDF geopend" : `${added} PDF's geopend`} als ${soort} in ${folderTitle(folderId)}. Schrijf er gewoon op.`, "", null, 6000);
      } finally { $("pdf-open").disabled = false; }
    }
    // PDF-knop opent de PDF-bibliotheek (library.js).
    $("pdf-open")?.addEventListener("click", () => { if (window.WorkplaceLibrary) window.WorkplaceLibrary.open(); });
    window.WorkplacePdfOpen = openPdfs;
    $("pdf-original")?.addEventListener("click", async () => {
      try { if (active().pdf) await window.WorkplaceLibrary.read({ id: active().pdf.id, name: active().pdf.name }); }
      catch (error) { report(error); }
    });
    $("width")?.addEventListener("input", () => { $("width-value").textContent = $("width").value; });
    $("reset-diagnostics")?.addEventListener("click", () => {
      finish();
      diagnostics = emptyDiagnostics();
      updateDiagnostics();
    });
    $("focus")?.addEventListener("click", () => {
      finish();
      const on = document.body.classList.toggle("writing-focus");
      setFocusLabel(on);
      $("content-backup").open = false;
      render();
    });
    $("save-now")?.addEventListener("click", () => {
      finish();
      if (persist()) $("save-status").textContent = `Nu opgeslagen om ${new Date().toLocaleTimeString("nl-NL", { hour: "2-digit", minute: "2-digit" })}.`;
    });
    selectDocument();
    $("content-folder")?.addEventListener("change", () => {
      list($("content-folder").value === noFolderValue ? null : $("content-folder").value);
    });
    $("documents")?.addEventListener("change", () => {
      if (!$("documents").value) return;
      finish();
      data.activeId = $("documents").value;
      selectDocument();
      persist();
    });
    $("delete-document")?.addEventListener("click", () => {
      deleteActiveDocument().catch(report);
    });
    $("new-folder")?.addEventListener("click", () => {
      finish();
      const title = window.prompt("Naam van de nieuwe map:", "");
      if (title === null) return;
      const clean = title.trim();
      if (!clean || clean.length > 120) {
        report(new Error("Geef een mapnaam van 1 tot en met 120 tekens."));
        return;
      }
      const previousId = active().id;
      const folder = { id: crypto.randomUUID(), title: clean, createdAt: Date.now() };
      vergeetMapWeg(clean);
      data.folders.push(folder);
      const doc = M.createDocument("page", crypto.randomUUID());
      doc.folderId = folder.id;
      doc.title = `${clean} - notities`;
      data.documents.push(doc);
      data.activeId = doc.id;
      selectDocument();
      if (!persist()) {
        data.documents = data.documents.filter(item => item.id !== doc.id);
        data.folders = data.folders.filter(item => item.id !== folder.id);
        data.activeId = previousId;
        selectDocument();
        report(new Error("Nieuwe map niet opgeslagen. Download eerst een back-up."));
      }
    });
    for (const [button, kind] of [["new-page", "page"], ["new-board", "board"]]) {
      $(button).addEventListener("click", () => {
        finish();
        // Nieuw blad/bord komt in de map die je in "Map" hebt gekozen (ook als die nog leeg is).
        const chosen = $("content-folder").value;
        const folderId = chosen === noFolderValue ? null
          : (chosen && data.folders.some(folder => folder.id === chosen) ? chosen : active().folderId || null);
        const doc = M.createDocument(kind, crypto.randomUUID());
        doc.folderId = folderId;
        data.documents.push(doc);
        data.activeId = doc.id;
        selectDocument();
        persist();
      });
    }
    $("measurement-editor")?.addEventListener("input", event => {
      const field = event.target.dataset.measureField;
      if (!field || !isMeasurement()) return;
      active().formData[field] = event.target.type === "checkbox" ? event.target.checked : event.target.value;
      persist();
      refreshSafetyForm();
    });
    $("measurement-editor")?.addEventListener("change", event => {
      const field = event.target.dataset.measureField;
      if (!field || !isMeasurement()) return;
      active().formData[field] = event.target.type === "checkbox" ? event.target.checked : event.target.value;
      persist();
      refreshSafetyForm();
    });
    for (const field of ["title", "text"]) $(field).addEventListener("input", () => {
      active()[field] = $(field).value;
      if (field === "title") list(active().folderId || null);
      persist();
    });
    const drawingToolIds = ["pen", "marker-tool", "highlighter-tool", "text-tool", "move", "eraser", "scratch-eraser", "select-ink", "shape-tool"];
    const brushSettings = {
      pen: { color: "#173c39", width: 4 }, fineliner: { color: "#173c39", width: 2 },
      dashed: { color: "#173c39", width: 4 }, marker: { color: "#173c39", width: 10 },
      highlighter: { color: "#ffe066", width: 22 }
    };
    let currentBrush = $("brush").value;
    const syncToolButtons = () => {
      const brush = $("brush").value, shape = $("shape").value;
      $("pen").setAttribute("aria-pressed", String(tool === "pen" && !shape && !["marker", "highlighter"].includes(brush)));
      $("marker-tool").setAttribute("aria-pressed", String(tool === "pen" && !shape && brush === "marker"));
      $("highlighter-tool").setAttribute("aria-pressed", String(tool === "pen" && !shape && brush === "highlighter"));
      $("shape-tool").setAttribute("aria-pressed", String(tool === "pen" && !!shape));
      for (const id of ["move", "eraser", "scratch-eraser", "select-ink"]) $(id).setAttribute("aria-pressed", String(tool === id));
      $("text-tool").setAttribute("aria-pressed", String(tool === "text"));
      $("drawing-tools").dataset.tool = tool;
    };
    const syncColorSwatches = () => document.querySelectorAll("[data-color]").forEach(button =>
      button.setAttribute("aria-pressed", String(button.dataset.color.toLowerCase() === $("color").value.toLowerCase())));
    const rememberBrushSettings = () => {
      if (brushSettings[currentBrush]) brushSettings[currentBrush] = { color: $("color").value, width: Number($("width").value) };
    };
    const activateTool = name => {
      finish();
      tool = name;
      if (name !== "select-ink") clearSelection();
      syncToolButtons();
    };
    const activateBrush = name => {
      rememberBrushSettings();
      currentBrush = name;
      $("brush").value = name;
      $("shape").value = "";
      const settings = brushSettings[name] || brushSettings.pen;
      $("color").value = settings.color;
      $("width").value = String(settings.width);
      $("width-value").textContent = String(settings.width);
      syncColorSwatches();
      activateTool("pen");
    };
    $("pen")?.addEventListener("click", () => activateBrush("pen"));
    $("marker-tool")?.addEventListener("click", () => activateBrush("marker"));
    $("highlighter-tool")?.addEventListener("click", () => activateBrush("highlighter"));
    for (const name of ["move", "eraser", "scratch-eraser", "select-ink"]) $(name).addEventListener("click", () => activateTool(name));
    $("text-tool")?.addEventListener("click", () => {
      activateTool("text");
      notify("Tekst: tik op het blad waar je wilt typen. Tik op bestaande tekst om hem aan te passen.", "", null, 4000);
    });
    const textEditor = $("text-editor");
    textEditor.addEventListener("pointerdown", event => event.stopPropagation());
    textEditor.addEventListener("input", () => {
      textEditor.style.height = "auto";
      textEditor.style.height = `${textEditor.scrollHeight}px`;
    });
    textEditor.addEventListener("blur", () => closeTextEditor(true));
    // iOS opent het toetsenbord soms pas bij de "click" na het tikken.
    $("drawing")?.addEventListener("click", () => { if (textEdit && document.activeElement !== textEditor) textEditor.focus(); });
    textEditor.addEventListener("keydown", event => {
      if (event.key === "Escape") { event.preventDefault(); closeTextEditor(false); }
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); textEditor.blur(); }
    });
    $("shape-tool")?.addEventListener("click", () => {
      const palette = $("shape-palette");
      palette.hidden = !palette.hidden;
      $("shape-tool").setAttribute("aria-expanded", String(!palette.hidden));
    });
    $("shape-palette").querySelectorAll("[data-shape]").forEach(button => button.addEventListener("click", () => {
      $("shape").value = button.dataset.shape;
      $("shape-palette").hidden = true;
      $("shape-tool").setAttribute("aria-expanded", "false");
      activateTool("pen");
    }));
    document.querySelectorAll("[data-color]").forEach(button => button.addEventListener("click", () => {
      $("color").value = button.dataset.color;
      rememberBrushSettings();
      syncColorSwatches();
    }));
    $("color")?.addEventListener("input", () => { rememberBrushSettings(); syncColorSwatches(); });
    $("width")?.addEventListener("input", rememberBrushSettings);
    syncColorSwatches();
    $("selection-copy")?.addEventListener("click", () => copySelection(false));
    $("selection-cut")?.addEventListener("click", () => copySelection(true));
    $("selection-paste")?.addEventListener("click", pasteSelection);
    $("undo")?.addEventListener("click", () => {
      finish();
      selection = null;
      updateSelectionButtons();
      if (undo.length) {
        redo.push(snapshot());
        restore(undo.pop());
      } else if (active().strokes.length) {
        redo.push(snapshot());
        active().strokes = active().strokes.slice(0, -1);
      }
      persist();
      render();
    });
    $("redo")?.addEventListener("click", () => {
      finish();
      selection = null;
      updateSelectionButtons();
      if (redo.length) {
        undo.push(snapshot());
        restore(redo.pop());
      }
      persist();
      render();
    });
    for (const [id, factor] of [["zoom-in", 1.25], ["zoom-out", .8]]) $(id).addEventListener("click", () => {
      finish();
      const rect = $("drawing").getBoundingClientRect();
      active().view = M.zoom(active().view, factor, rect.width, rect.height);
      persist();
      render();
    });
    $("reset")?.addEventListener("click", () => {
      finish();
      active().view = { x: 0, y: 0, scale: 1 };
      persist();
      render();
    });
    $("finger")?.addEventListener("change", () => { finish(); });
    $("auto-scratch").checked = autoScratchEnabled();
    $("auto-scratch")?.addEventListener("change", () => {
      try { localStorage.setItem("remy-ipad-auto-scratch", $("auto-scratch").checked ? "1" : "0"); } catch (error) { /* voorkeur blijft alleen in dit venster */ }
    });
    $("clear-page")?.addEventListener("click", () => {
      finish();
      const doc = active();
      const page = Math.min((doc.pages || 1) - 1, Math.max(0, Math.floor((doc.view.y + 24) / 1144)));
      if (!window.confirm(doc.kind === "board" ? "Alle penstreken op dit whiteboard verwijderen? Ongedaan kan dit herstellen." : `Alle inkt op pagina ${page + 1} verwijderen? Andere pagina's en getypte tekst blijven bewaard.`)) return;
      const result = doc.kind === "board" ? { changed: !!doc.strokes.length, strokes: [] } : M.clearPage(doc.strokes, page);
      if (result.changed) { remember(doc.strokes.slice()); doc.strokes = result.strokes; persist(); render(); }
    });
    for (const [id, step] of [["previous-page", -1], ["next-page", 1], ["add-page", 0]]) $(id).addEventListener("click", () => {
      finish();
      const doc = active();
      if (doc.kind !== "page") return;
      const pages = doc.pages || 1;
      if (step === 0 && pages >= 200) { report(new Error("Maximaal 200 pagina's per schrift. Maak een nieuw schrift.")); return; }
      const current = Math.min(pages - 1, Math.max(0, Math.floor((doc.view.y + 24) / 1144)));
      if (step === 0) doc.pages = pages + 1;
      const page = step === 0 ? pages : Math.min(pages - 1, Math.max(0, current + step));
      doc.view.y = page * 1144;
      persist();
      render();
    });
    const canvas = $("drawing");
    const quickTools = $("quick-tools");
    const hideQuickTools = () => { quickTools.hidden = true; };
    const showQuickTools = (clientX, clientY) => {
      // v90: de streek wordt niet meer weggegooid. Schrijf je na het stilhouden gewoon verder,
      // dan gaat het menu weer dicht en loopt je lijn door. Alleen als je loslaat terwijl het
      // menu openstaat, telt dat stipje niet als inkt.
      if (gesture?.stroke) gesture.quickOpen = { x: clientX, y: clientY };
      quickPoint = M.point(clientX, clientY, $("drawing").getBoundingClientRect(), active().view);
      const rect = $("surface").getBoundingClientRect();
      quickTools.style.left = `${Math.max(10, Math.min(rect.width - 340, clientX - rect.left))}px`;
      quickTools.style.top = `${Math.max(10, Math.min(rect.height - 230, clientY - rect.top))}px`;
      $("quick-color").value = $("color").value;
      $("quick-width").value = $("width").value;
      quickTools.hidden = false;
    };
    quickTools.addEventListener("pointerdown", event => event.stopPropagation());
    quickTools.querySelectorAll("[data-quick-brush]").forEach(button => button.addEventListener("click", () => {
      activateBrush(button.dataset.quickBrush);
      hideQuickTools();
    }));
    let quickPoint = null;
    quickTools.querySelector("[data-quick-box]").addEventListener("click", () => {
      hideQuickTools();
      if (!quickPoint || isMeasurement()) return;
      // Taakvakje stempelen: een vierkantje waar je de taak achter schrijft.
      const size = 26, { x, y } = quickPoint;
      const points = [{ x, y: y - size / 2 }, { x: x + size, y: y + size / 2 }];
      const stroke = { color: $("color").value, width: Math.max(2, Math.min(4, Number($("width").value) || 3)), brush: "pen", shape: "rectangle", points,
        box: { id: crypto.randomUUID() } };
      remember(active().strokes.slice());
      active().strokes.push(stroke);
      persist();
      render();
      notify("Taakvakje geplaatst. Schrijf je taak erachter; na een paar tellen staat hij in WerkHub.");
    });
    quickTools.querySelectorAll("[data-quick-task]").forEach(button => button.addEventListener("click", () => {
      hideQuickTools();
      window.WorkplaceWerkhub?.taskFromInk(button.dataset.quickTask);
    }));
    const selectionMenu = $("selection-menu");
    selectionMenu.addEventListener("pointerdown", event => event.stopPropagation());
    $("dumpnotes-nieuw")?.addEventListener("click", nieuweDumpNotitie);
    selectionMenu.querySelector("[data-sel='copy']")?.addEventListener("click", () => copySelection(false));
    selectionMenu.querySelector("[data-sel='cut']")?.addEventListener("click", () => copySelection(true));
    selectionMenu.querySelector("[data-sel='tidy']")?.addEventListener("click", tidySelection);
    selectionMenu.querySelector("[data-sel='straighten']")?.addEventListener("click", () => straightenSelection(false));
    selectionMenu.querySelector("[data-sel='neat']")?.addEventListener("click", () => straightenSelection(true));
    quickTools.querySelector("[data-quick-neat]")?.addEventListener("click", () => {
      hideQuickTools();
      if (hasSelection()) { straightenSelection(true); return; }
      activateTool("select-ink");
      notify("🪄 Omcirkel wat je netter wilt hebben; daarna staat 🪄 Netter in het menuutje.");
    });
    $("text-tidy")?.addEventListener("click", tidyNotes);
    selectionMenu.querySelectorAll("[data-sel-task]").forEach(button => button.addEventListener("click", () => {
      // Zit er precies één taakvakje in de lasso, dan wordt de selectie de taak van dat vakje.
      if (window.WorkplaceSmart?.boxFromSelection()) return;
      window.WorkplaceWerkhub?.taskFromInk(button.dataset.selTask);
    }));
    quickTools.querySelector("[data-quick-tool='eraser']").addEventListener("click", () => {
      activateTool("eraser");
      hideQuickTools();
    });
    $("quick-color")?.addEventListener("input", () => { $("color").value = $("quick-color").value; rememberBrushSettings(); syncColorSwatches(); });
    // Stabilisator: één waarde, twee schuiven (werkbalk en lang-drukken-menu), onthouden per apparaat.
    const STEADY_KEY = "remy-ipad-steady";
    const setSteady = value => {
      const v = String(Math.max(0, Math.min(10, Number(value) || 0)));
      for (const id of ["steady", "quick-steady"]) if ($(id)) $(id).value = v;
      if ($("steady-value")) $("steady-value").textContent = v;
      try { localStorage.setItem(STEADY_KEY, v); } catch (error) { /* alleen gemak */ }
    };
    try { const saved = localStorage.getItem(STEADY_KEY); if (saved !== null) setSteady(saved); } catch (error) { /* standaard 3 */ }
    $("steady")?.addEventListener("input", () => setSteady($("steady").value));
    const setInk = on => {
      fountainInk = !!on;
      for (const id of ["fountain", "quick-fountain"]) if ($(id)) $(id).checked = fountainInk;
      try { localStorage.setItem(INK_KEY, fountainInk ? "vulpen" : "gewoon"); } catch (error) { /* alleen gemak */ }
      render();
    };
    for (const id of ["fountain", "quick-fountain"]) if ($(id)) $(id).checked = fountainInk;
    $("fountain")?.addEventListener("change", () => setInk($("fountain").checked));
    const setSnap = on => {
      snapShapes = !!on;
      for (const id of ["snap-shapes", "quick-snap"]) if ($(id)) $(id).checked = snapShapes;
      try { localStorage.setItem("remy-ipad-snap", snapShapes ? "1" : "0"); } catch (error) { /* alleen gemak */ }
    };
    setSnap(snapShapes);
    $("snap-shapes")?.addEventListener("change", () => setSnap($("snap-shapes").checked));
    $("quick-snap")?.addEventListener("change", () => setSnap($("quick-snap").checked));
    $("quick-fountain")?.addEventListener("change", () => setInk($("quick-fountain").checked));
    $("quick-steady")?.addEventListener("input", () => setSteady($("quick-steady").value));
    $("quick-width")?.addEventListener("input", () => {
      $("width").value = $("quick-width").value;
      $("width-value").textContent = $("width").value;
      rememberBrushSettings();
    });
    const touchPair = () => [...touches.values()].slice(0, 2);
    const startPinch = () => {
      const [a, b] = touchPair();
      if (gesture && gesture.type === "pen") return;
      if (gesture) {
        endDiagnostics(gesture, "tweevingerzoom");
        gesture = null;
        clear("drawing");
        livePoints = 0;
      }
      pinch = { a, b, view: { ...active().view } };
    };
    $("writing")?.addEventListener("selectstart", event => {
      if (event.target instanceof Element && !event.target.closest("input, textarea, select")) event.preventDefault();
    });
    if (!$("predict-ink")) {
      const predict = document.createElement("canvas");
      predict.id = "predict-ink";
      predict.setAttribute("aria-hidden", "true");
      canvas.before(predict);
    }
    canvas.addEventListener("touchstart", event => event.preventDefault(), { passive: false });
    canvas.addEventListener("touchmove", event => event.preventDefault(), { passive: false });
    canvas.addEventListener("contextmenu", event => event.preventDefault());
    // v90: setPointerCapture gooit een fout als iPadOS de pen al "kwijt" is (na Scribble of een
    // systeemgebaar). Zonder deze vangst brak het neerzetten halverwege af en schreef de pen niks.
    const capture = id => { try { canvas.setPointerCapture(id); } catch (error) { diagnostics.captureFailed = (diagnostics.captureFailed || 0) + 1; } };
    const onPointerDown = (event, rescued = false) => {
      event.preventDefault();
      hideQuickTools();
      const pageSelection = window.getSelection();
      if (pageSelection && !pageSelection.isCollapsed) pageSelection.removeAllRanges();
      if (document.activeElement instanceof HTMLElement && document.activeElement.matches("input, textarea, select")) document.activeElement.blur();
      const kind = ["pen", "touch", "mouse"].includes(event.pointerType) ? event.pointerType : "other";
      diagnostics[kind]++;
      diagnostics.last = kind;
      if (kind === "pen") {
        pinch = null;
        touches.clear();
        if ($("saved-drawing").style.transform) render(); // nooit schrijven op een meegeschaald voorbeeld
      }
      if (kind === "touch") {
        touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
        // Een tweede aanraking (handpalm) mag een lopende gumbeweging niet afbreken.
        const erasing = gesture && gesture.type === "touch" && (gesture.tool === "eraser" || gesture.tool === "scratch-eraser");
        if (touches.size >= 2 && !erasing && (!gesture || gesture.type !== "pen")) {
          capture(event.pointerId);
          startPinch();
          updateDiagnostics();
          return;
        }
      }
      if (gesture && event.pointerType === "pen" && gesture.type === "touch") {
        // A classified pen replaces an uncommitted touch stroke, not a stored note.
        const old = gesture;
        endDiagnostics(old, "vervangen door pen");
        gesture = null;
        if (old.tool === "move") {
          active().view = old.view;
          render();
        }
        if (canvas.hasPointerCapture(old.id)) canvas.releasePointerCapture(old.id);
        clear("drawing");
        livePoints = 0;
      }
      if (gesture && !rescued && (kind === "pen" || kind === "mouse") && gesture.type === event.pointerType && gesture.id !== event.pointerId) {
        // v90: een pen (of muis) kan maar op één plek tegelijk zijn. Staat er nog een streek "open",
        // dan heeft iPadOS het loslaten ingeslikt (Scribble, systeemgebaar). Vroeger negeerde de app
        // daarna elke nieuwe streek: "de pen schrijft niks". Nu wordt de oude netjes afgesloten.
        diagnostics.rescued = (diagnostics.rescued || 0) + 1;
        finish(null, "loslaten gemist");
        scribbleTip();
      }
      const button = rescued ? 0 : event.button;
      if (gesture || button !== 0 || kind === "other") {
        diagnostics.ignored++;
        updateDiagnostics();
        return;
      }
      updateDiagnostics();
      capture(event.pointerId);
      const point = M.point(event.clientX, event.clientY, canvas.getBoundingClientRect(), active().view);
      const now = performance.now();
      // Tekst-tool: tikken (vinger, pen of muis) opent het typen; slepen schuift het blad.
      const inputTool = tool === "text" ? "text-tap" : kind === "touch" && !$("finger").checked ? "move" : tool;
      gesture = { id: event.pointerId, type: event.pointerType, tool: inputTool, clientX: event.clientX, clientY: event.clientY, view: { ...active().view },
        metrics: { start: now, last: now, gap: 0, moves: 0, samples: 1 } };
      if (inputTool === "pen") {
        gesture.stroke = { color: $("color").value, width: Number($("width").value), brush: $("brush").value, points: [point] };
        // Pen en fineliner krijgen dikte per punt; begint iets dunner, zoals een echte pen die neerkomt.
        const steady = Number($("steady").value) || 0;
        if (!$("shape").value && steady > 0 && gesture.stroke.brush !== "highlighter") {
          // One-euro-filter: langzaam = meer gladgestreken, snel = vrijwel direct. Geen dode zone, dus korte streepjes blijven heel.
          gesture.steady = { x: point.x, y: point.y, dx: 0, dy: 0, t: event.timeStamp, minCutoff: 20 / steady, beta: .15 * active().view.scale };
        }
        if (fountainInk && !$("shape").value && ["pen", "fineliner"].includes(gesture.stroke.brush)) {
          point.w = .85;
          gesture.ink = { t: event.timeStamp, cx: event.clientX, cy: event.clientY };
        }
        if ($("shape").value) {
          gesture.stroke.shape = $("shape").value;
          gesture.stroke.points.push({ ...point });
        }
      }
      if (inputTool === "eraser" || inputTool === "scratch-eraser") {
        gesture.eraserRadius = Number($("eraser-size").value);
        gesture.before = active().strokes.slice();
        gesture.lastPoint = point;
        gesture.ring = { x: event.clientX, y: event.clientY };
        if (inputTool === "eraser") eraseAt(point);
        else scratchEraseAt(point);
      }
      if (inputTool === "select-ink") {
        const bounds = selectionBounds();
        const margin = 12 / active().view.scale;
        const grab = 22 / active().view.scale;
        const corners = bounds ? [[bounds.left, bounds.top, bounds.right, bounds.bottom], [bounds.right, bounds.top, bounds.left, bounds.bottom],
          [bounds.left, bounds.bottom, bounds.right, bounds.top], [bounds.right, bounds.bottom, bounds.left, bounds.top]] : [];
        const corner = corners.find(([cx, cy]) => Math.hypot(point.x - cx, point.y - cy) <= grab);
        if (corner) {
          // Hoekje vastpakken: vergroten/verkleinen vanaf de tegenoverliggende hoek, inkt wordt mee dikker/dunner.
          gesture.before = active().strokes;
          gesture.beforeBlocks = active().textBlocks || [];
          gesture.moveSelection = {
            strokes: selection.indexes.map(index => ({ index, points: active().strokes[index].points })),
            blocks: (selection.blocks || []).map(index => ({ index, x: gesture.beforeBlocks[index].x, y: gesture.beforeBlocks[index].y }))
          };
          gesture.resize = { anchor: { x: corner[2], y: corner[3] }, start: { x: corner[0], y: corner[1] } };
          gesture.moveStart = point;
        } else if (bounds && point.x >= bounds.left - margin && point.x <= bounds.right + margin && point.y >= bounds.top - margin && point.y <= bounds.bottom + margin) {
          // Verplaatsen: de oude streken blijven ongewijzigd bewaard (voor Ongedaan); alleen kopieen schuiven mee.
          gesture.before = active().strokes;
          gesture.beforeBlocks = active().textBlocks || [];
          gesture.moveSelection = {
            strokes: selection.indexes.map(index => ({ index, points: active().strokes[index].points })),
            blocks: (selection.blocks || []).map(index => ({ index, x: gesture.beforeBlocks[index].x, y: gesture.beforeBlocks[index].y }))
          };
          gesture.moveStart = point;
        } else {
          selection = { indexes: [], blocks: [], lasso: gesture.lassoPoints = [point] };
        }
      }
      if (inputTool === "pen" && !$("shape").value) {
        longPressOrigin = { x: event.clientX, y: event.clientY };
        clearTimeout(longPressTimer);
        longPressTimer = setTimeout(() => showQuickTools(event.clientX, event.clientY), 650);
      }
      livePoints = 0;
      drawLive();
    };
    canvas.addEventListener("pointerdown", event => onPointerDown(event));
    canvas.addEventListener("pointermove", event => {
      // v90: penbeweging mét contact maar zonder dat er een streek loopt = iPadOS heeft de
      // pointerdown ingeslikt (bekend Scribble-probleem in Safari). Begin de streek dan hier.
      if (!gesture && !pinch && event.pointerType === "pen" && (event.buttons & 1) && quickTools.hidden) {
        diagnostics.rescued = (diagnostics.rescued || 0) + 1;
        onPointerDown(event, true);
        scribbleTip();
        return;
      }
      if (event.pointerType === "touch" && touches.has(event.pointerId)) touches.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pinch && touches.size >= 2) {
        event.preventDefault();
        const [a, b] = touchPair();
        const rect = canvas.getBoundingClientRect();
        active().view = M.pinch(pinch.view, pinch.a, pinch.b, a, b, rect);
        if (frame === null) frame = requestAnimationFrame(() => { frame = null; previewView(); });
        return;
      }
      if (!gesture || gesture.id !== event.pointerId) return;
      event.preventDefault();
      if (longPressOrigin && Math.hypot(event.clientX - longPressOrigin.x, event.clientY - longPressOrigin.y) > 8) {
        clearTimeout(longPressTimer);
        longPressTimer = null;
        longPressOrigin = null;
      }
      if (gesture.quickOpen && Math.hypot(event.clientX - gesture.quickOpen.x, event.clientY - gesture.quickOpen.y) > 12) {
        // Toch verder geschreven na het stilhouden: menu dicht, lijn loopt door.
        gesture.quickOpen = null;
        hideQuickTools();
      }
      const now = performance.now();
      gesture.metrics.moves++;
      gesture.metrics.gap = Math.max(gesture.metrics.gap, now - gesture.metrics.last);
      gesture.metrics.last = now;
      if (gesture.stroke) {
        if (gesture.stroke.shape) {
          gesture.metrics.samples++;
          const moved = gesture.snapped ? snappedPoint(event) : M.point(event.clientX, event.clientY, canvas.getBoundingClientRect(), active().view);
          if (!moved) return;
          gesture.stroke.points[1] = moved;
          clear("drawing");
          livePoints = 0;
          drawStroke(worldContext("drawing"), gesture.stroke);
          return;
        }
        const events = event.getCoalescedEvents ? event.getCoalescedEvents() : [event];
        addSamples(events.length ? events : [event]);
        const lastSample = events[events.length - 1];
        if (lastSample && (lastSample.clientX !== event.clientX || lastSample.clientY !== event.clientY)) addSamples([event]);
        drawLive();
        drawPrediction(event);
        // Pen stilhouden aan het eind (± een halve seconde): vorm herkennen. Kleine trillingen tellen niet als bewegen.
        if (snapShapes && gesture.stroke.brush !== "highlighter") {
          const hold = gesture.hold;
          if (!hold || Math.hypot(event.clientX - hold.x, event.clientY - hold.y) > 4) {
            clearTimeout(gesture.holdTimer);
            gesture.hold = { x: event.clientX, y: event.clientY };
            const current = gesture;
            gesture.holdTimer = setTimeout(() => snapShape(current), 450);
          }
        }
      } else if (gesture.tool === "eraser") {
        const events = event.getCoalescedEvents ? event.getCoalescedEvents() : [];
        for (const sample of [...events, event]) {
          gesture.metrics.samples++;
          eraseAt(M.point(sample.clientX, sample.clientY, canvas.getBoundingClientRect(), active().view));
        }
        gesture.ring = { x: event.clientX, y: event.clientY };
        clear("drawing");
        drawLive();
      } else if (gesture.tool === "scratch-eraser") {
        const point = M.point(event.clientX, event.clientY, canvas.getBoundingClientRect(), active().view);
        scratchEraseAt(point);
        gesture.ring = { x: event.clientX, y: event.clientY };
        clear("drawing");
        drawLive();
      } else if (gesture.tool === "select-ink") {
        const point = M.point(event.clientX, event.clientY, canvas.getBoundingClientRect(), active().view);
        if (gesture.moveSelection && gesture.resize) {
          const { anchor, start } = gesture.resize;
          const sx = start.x - anchor.x, sy = start.y - anchor.y;
          const along = ((point.x - anchor.x) * sx + (point.y - anchor.y) * sy) / Math.max(1e-6, sx * sx + sy * sy);
          const k = Math.max(.15, Math.min(8, along));
          if (Math.abs(k - 1) > .001) gesture.moved = true;
          const strokes = gesture.before.slice();
          for (const item of gesture.moveSelection.strokes) {
            const original = gesture.before[item.index];
            strokes[item.index] = { ...original, width: Math.max(.5, Math.min(40, original.width * k)),
              points: item.points.map(value => ({ ...value, x: anchor.x + (value.x - anchor.x) * k, y: anchor.y + (value.y - anchor.y) * k })) };
          }
          active().strokes = strokes;
          if (gesture.moveSelection.blocks.length) {
            const moving = new Map(gesture.moveSelection.blocks.map(item => [item.index, item]));
            active().textBlocks = gesture.beforeBlocks.map((block, index) => moving.has(index)
              ? { ...block, x: anchor.x + (moving.get(index).x - anchor.x) * k, y: anchor.y + (moving.get(index).y - anchor.y) * k } : block);
          }
          scheduleRender();
        } else if (gesture.moveSelection) {
          const dx = point.x - gesture.moveStart.x, dy = point.y - gesture.moveStart.y;
          if (dx || dy) gesture.moved = true;
          const strokes = gesture.before.slice();
          for (const item of gesture.moveSelection.strokes) {
            strokes[item.index] = { ...gesture.before[item.index], points: item.points.map(value => ({ ...value, x: value.x + dx, y: value.y + dy })) };
          }
          active().strokes = strokes;
          if (gesture.moveSelection.blocks.length) {
            const moving = new Map(gesture.moveSelection.blocks.map(item => [item.index, item]));
            active().textBlocks = gesture.beforeBlocks.map((block, index) => moving.has(index) ? { ...block, x: moving.get(index).x + dx, y: moving.get(index).y + dy } : block);
          }
          scheduleRender();
        } else {
          const previous = gesture.lassoPoints[gesture.lassoPoints.length - 1];
          if (Math.hypot(point.x - previous.x, point.y - previous.y) >= 2 / active().view.scale) gesture.lassoPoints.push(point);
          selection.lasso = gesture.lassoPoints;
          clear("drawing");
          drawSelectionOverlay();
        }
      } else {
        gesture.metrics.samples++;
        active().view.x = gesture.view.x - (event.clientX - gesture.clientX) / gesture.view.scale;
        active().view.y = gesture.view.y - (event.clientY - gesture.clientY) / gesture.view.scale;
        if (frame === null) frame = requestAnimationFrame(() => { frame = null; previewView(); });
      }
    });
    canvas.addEventListener("wheel", event => {
      event.preventDefault();
      if (gesture) return;
      const rect = canvas.getBoundingClientRect();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rect.height : 1;
      active().view.x += event.deltaX * unit / active().view.scale;
      active().view.y += event.deltaY * unit / active().view.scale;
      persist();
      render();
    }, { passive: false });
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) canvas.addEventListener(name, event => {
      clearTimeout(longPressTimer);
      longPressTimer = null;
      longPressOrigin = null;
      if (event.pointerType === "touch") {
        touches.delete(event.pointerId);
        if (pinch) {
          if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
          if (touches.size < 2) { pinch = null; touches.clear(); render(); persistSoon(); }
          return;
        }
      }
      finish(event);
    });
    new ResizeObserver(() => {
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height || (rect.width === renderedWidth && rect.height === renderedHeight)) return;
      finish(null, "formaatwijziging");
      render();
    }).observe(canvas);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") {
        finish(null, "pagina verborgen");
        persist();
      }
    });
    window.addEventListener("pagehide", () => {
      finish(null, "pagina verlaten");
      persist();
    });
    let importMode = "merge";
    const readBackupFile = file => new Promise((resolve, reject) => {
      if (!file) return reject(new Error("Geen bestand gekozen."));
      if (file.size > 150 * 1024 * 1024) return reject(new Error("Dit bestand is te groot voor een Werkplek-back-up."));
      const reader = new FileReader();
      reader.onload = () => { try { resolve(JSON.parse(reader.result)); } catch (error) { reject(new Error("Dit is geen geldige Werkplek-back-up (geen JSON).")); } };
      reader.onerror = () => reject(new Error("Bestand lezen mislukt."));
      reader.readAsText(file);
    });
    $("import-merge")?.addEventListener("click", () => { importMode = "merge"; $("import-file").value = ""; $("import-file").click(); });
    $("import-replace")?.addEventListener("click", () => { importMode = "replace"; $("import-file").value = ""; $("import-file").click(); });
    $("import-file")?.addEventListener("change", async () => {
      const file = $("import-file").files[0];
      if (!file) return;
      try {
        const backup = await readBackupFile(file);
        if (importMode === "replace") {
          if (!window.confirm(`Alles vervangen door ${file.name}? Wat nu op deze iPad staat en niet in de back-up zit, is daarna weg.`)) return;
          $("save-status").textContent = "Back-up terugzetten...";
          await window.WorkplaceWriting.restoreBackup(backup);
          return;
        }
        $("save-status").textContent = "Back-up openen...";
        const result = await window.WorkplaceWriting.mergeBackup(backup);
        $("save-status").textContent = `Back-up geopend: ${result.added} nieuw, ${result.replaced} bijgewerkt. Niets anders is weggehaald.`;
      } catch (error) { report(error); }
    });
    $("export")?.addEventListener("click", async () => {
      finish();
      $("export").disabled = true;
      try {
        const snapshot = JSON.parse(JSON.stringify(data));
        const backup = await window.WorkplacePdf.backup(snapshot);
        window.WorkplacePdf.download(new Blob([JSON.stringify(backup)], { type: "application/json" }),
          `werkplek-backup-${new Date().toISOString().slice(0, 10)}.json`);
        $("save-status").textContent = "Lokale back-up gedownload.";
      } catch (error) { report(error); }
      finally { $("export").disabled = false; }
    });
  }
  })().catch(report);

  // Stabilisator ("Rustig"): one-euro-filter. Bij langzaam tekenen wordt trillen weggefilterd,
  // bij snel schrijven gaat de lijn direct mee. Er wordt nooit een stuk lijn ingeslikt.
  function steadyStep(s, raw, time) {
    const dt = Math.min(.05, Math.max(1 / 480, ((time || 0) - s.t) / 1000 || 1 / 240));
    s.t = time || s.t + dt * 1000;
    const alpha = cutoff => { const tau = 1 / (2 * Math.PI * cutoff); return 1 / (1 + tau / dt); };
    const ad = alpha(1.5);
    s.dx += ad * ((raw.x - s.x) / dt - s.dx);
    s.dy += ad * ((raw.y - s.y) / dt - s.dy);
    const a = alpha(s.minCutoff + s.beta * Math.hypot(s.dx, s.dy));
    s.x += a * (raw.x - s.x);
    s.y += a * (raw.y - s.y);
    return { x: s.x, y: s.y };
  }

  // Bij loslaten: laat het gefilterde punt in een vloeiende boog bijtrekken naar waar de pen echt was.
  function steadySettle(s, tip, points) {
    const last = points[points.length - 1];
    for (let i = 0; i < 40 && Math.hypot(tip.x - s.x, tip.y - s.y) > .3; i++) {
      const p = steadyStep(s, tip, s.t + 1000 / 240);
      points.push(last.w === undefined ? { x: p.x, y: p.y } : { x: p.x, y: p.y, w: last.w });
    }
  }

  // Vorm herkennen tijdens het vasthouden. Daarna mag je nog slepen om de vorm groter/kleiner te maken
  // (dat doet de bestaande vormen-code), bij loslaten ligt hij vast. Ongedaan zet je eigen lijn niet terug,
  // maar haalt de hele vorm weg, net als bij een gewone streek.
  let snapShapes = (() => { try { return localStorage.getItem("remy-ipad-snap") !== "0"; } catch (error) { return true; } })();
  function snapShape(owner) {
    if (!gesture || gesture !== owner || !gesture.stroke || gesture.stroke.shape) return;
    const found = M.recognizeShape(gesture.stroke.points);
    if (!found) return;
    clearPrediction();
    gesture.stroke.shape = found.shape;
    gesture.stroke.points = [found.a, found.b];
    const dx = Math.abs(found.b.x - found.a.x), dy = Math.abs(found.b.y - found.a.y);
    gesture.snapped = found.shape === "line" ? (dy === 0 ? "h" : dx === 0 ? "v" : "free") : Math.abs(dx - dy) < .5 ? "square" : "free";
    clearTimeout(longPressTimer);
    longPressTimer = null;
    longPressOrigin = null;
    clear("drawing");
    livePoints = 0;
    drawStroke(worldContext("drawing"), gesture.stroke);
    if (navigator.vibrate) try { navigator.vibrate(8); } catch (error) { /* geen trilling */ }
  }

  // Na het herkennen: slepen past de grootte aan, maar recht blijft recht en vierkant blijft vierkant.
  // Binnen 10 px van waar je stilhield gebeurt niks (trillen bij loslaten).
  function snappedPoint(event) {
    const g = gesture, a = g.stroke.points[0];
    if (g.hold && Math.hypot(event.clientX - g.hold.x, event.clientY - g.hold.y) < 10) return null;
    const p = M.point(event.clientX, event.clientY, $("drawing").getBoundingClientRect(), active().view);
    if (g.snapped === "h") p.y = a.y;
    else if (g.snapped === "v") p.x = a.x;
    else if (g.snapped === "square") {
      const size = Math.max(Math.abs(p.x - a.x), Math.abs(p.y - a.y));
      p.x = a.x + Math.sign(p.x - a.x || 1) * size;
      p.y = a.y + Math.sign(p.y - a.y || 1) * size;
    }
    return p;
  }

  function addSamples(events) {
    const rect = $("drawing").getBoundingClientRect();
    for (const sample of events) {
      gesture.metrics.samples++;
      const point = M.point(sample.clientX, sample.clientY, rect, active().view);
      const last = gesture.stroke.points[gesture.stroke.points.length - 1];
      if (gesture.steady) {
        const smooth = steadyStep(gesture.steady, point, sample.timeStamp);
        point.x = smooth.x;
        point.y = smooth.y;
      }
      if (point.x === last.x && point.y === last.y) continue;
      if (gesture.ink) {
        point.w = inkWidth(last.w || 1, sample, gesture.ink);
        gesture.ink = { t: sample.timeStamp, cx: sample.clientX, cy: sample.clientY };
      }
      gesture.stroke.points.push(point);
    }
  }

  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    const offlineErrorKey = "remy-ipad-offline-error-v14";
    if (localStorage.getItem(offlineErrorKey) === "1") {
      $("update-status").hidden = false;
      $("update-status").textContent = "Offline opslag kon niet volledig worden ingesteld. De online app blijft werken; herlaad later online voordat je zonder internet werkt.";
    }
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      $("update-status").hidden = false;
    });
    navigator.serviceWorker.addEventListener("message", event => {
      if (event.data?.type === "offline-ready") {
        localStorage.removeItem(offlineErrorKey);
        return;
      }
      if (event.data?.type === "offline-error") {
        localStorage.setItem(offlineErrorKey, "1");
        $("update-status").hidden = false;
        $("update-status").textContent = "Offline opslag kon niet volledig worden ingesteld. De online app blijft werken; herlaad later online voordat je zonder internet werkt.";
      }
    });
    navigator.serviceWorker.register("./sw.js").catch(error => {
      report(new Error(`Offline openen is niet ingesteld: ${error.message}`));
    });
  }
})();
