// Notitieblad (v95) met nepdatabase en nep-AI. Draai vanuit de repo-map: node <dit bestand>
// Heeft playwright-core en Chrome nodig. FOTO=map maakt schermfoto's.
import http from "node:http"; import fs from "node:fs"; import path from "node:path"; import { createRequire } from "node:module";
const { chromium } = createRequire(process.env.PW || import.meta.url)("playwright-core");
const APP = process.cwd(), FOTO = process.env.FOTO;
const soort = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" };
const server = http.createServer((q, r) => { let f = path.join(APP, decodeURIComponent(q.url.split("?")[0])); if (f.endsWith(path.sep)) f += "index.html";
  fs.readFile(f, (e, b) => { r.writeHead(e ? 404 : 200, { "content-type": soort[path.extname(f)] || "application/octet-stream" }); r.end(b); }); }).listen(0); await new Promise(k => server.once("listening", k)); const POORT = server.address().port;
let goed = 0, fout = 0; const eis = (ok, wat) => { ok ? goed++ : fout++; if (!ok) console.log("  FOUT", wat); };
process.on("uncaughtException", e => { console.log(`${process.env.DEEL}: KAPOT`, e.message.split("\n").slice(0, 14).join(" ")); process.exit(1); });
const browser = await chromium.launch({ channel: "chrome" });
const morgen = (() => { const d = new Date(Date.now() + 864e5); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })();
const jwt = "e30." + Buffer.from(JSON.stringify({ sub: "test", exp: 4102444800 })).toString("base64url") + ".x";
async function open(breed, { mag = true } = {}) {
  const st = { ai: [], taken: [], wis: [], faalAI: 0, faalTaak: 0, rommel: false, fouten: [] };
  const ctx = await browser.newContext({ viewport: { width: breed, height: breed < 600 ? 844 : 1100 }, serviceWorkers: "block" });
  const p = await ctx.newPage(); p.setDefaultTimeout(5000);
  p.on("pageerror", e => st.fouten.push(e.message));
  await p.route(/^https:\/\//, async r => {
    const q = r.request(), u = q.url(); let status = 200, body = [];
    if (u.includes("/functions/v1/werkplek-ai")) {
      const b = q.postDataJSON();
      if (st.faalAI > 0) { st.faalAI--; status = 500; body = {}; }
      else if (b.image) { const png = Buffer.from(b.image.data, "base64"); st.ai.push({ beeld: true, w: png.readUInt32BE(16), h: png.readUInt32BE(20), prompt: b.prompt }); body = { answer: st.ai.filter(a => a.beeld).length === 1 ? "Notities LWS\nsonde 3 geeft 7,2" : "morgen 10:00 sonde ijken" }; }
      else { st.ai.push({ prompt: b.prompt }); body = { answer: st.rommel ? "Sorry, dat lukt niet." : '```json\n' + JSON.stringify({ titel: "Notities LWS", samenvatting: "- Sonde 3 geeft 7,2", taken: [{ titel: "Sonde 3 ijken", datum: morgen, tijd: "10:00", soort: "gepland" }, { titel: "Kinney bellen", datum: "2026-02-31", tijd: "9", soort: "doen" }] }) + '\n```' }; }
    } else if (u.includes("/rest/v1/work_tasks") && q.method() === "POST") {
      if (st.faalTaak > 0) { st.faalTaak--; status = 500; body = { message: "stuk" }; } else for (const t of q.postDataJSON()) if (!st.taken.some(x => x.id === t.id)) st.taken.push(t);
    } else if (u.includes("/rest/v1/work_tasks") && q.method() === "GET" && u.includes("id=in.")) { body = st.taken.filter(t => u.includes(t.id)).map(t => ({ id: t.id, titel: t.titel }));
    } else if (u.includes("/rest/v1/work_tasks") && q.method() === "DELETE") { const id = u.match(/id=eq\.([^&]+)/)[1]; st.wis.push(id); st.taken = st.taken.filter(t => t.id !== id); }
    // De Werkplek leest zijn databaseadres uit de pagina van WerkHub: geef die echt terug.
    if (/github\.io\/solo-leveling\/(index\.html)?($|[?#])/.test(u)) return r.fulfill({ status: 200, contentType: "text/html", headers: { "access-control-allow-origin": "*" }, body: fs.readFileSync(process.env.WERKHUB || path.join(APP, "../WerkHub-taken/index.html"), "utf8") });
    await r.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(body) });
  });
  await p.addInitScript(([jwt, mag]) => { try { const tot = Math.floor(Date.now() / 1000) + 3600;
    localStorage.setItem("werkhub_auth", JSON.stringify({ access_token: jwt, refresh_token: "r", expires_at: tot, user: { id: "test" } }));
    sessionStorage.setItem("remy-ipad-workplace-unlocked", "1"); localStorage.setItem("remy-ipad-slot-v2", JSON.stringify({ salt: "aa", hash: "bb", iter: 1, at: 1 }));
    if (mag && !localStorage.getItem("remy-ipad-ai-notes-consent")) localStorage.setItem("remy-ipad-ai-notes-consent", "1"); } catch (e) { /* */ } }, [jwt, mag]);
  await p.goto(`http://localhost:${POORT}/`); await p.waitForFunction(() => window.WorkplaceWriting?.velOpen); await p.waitForTimeout(600);
  return { p, st, ctx };
}
// Regels nepschrift: letters van 20 hoog, regels om de 44.
const teken = (p, regels) => p.evaluate(regels => { const d = window.WorkplaceWriting.activeDocument();
  for (let r = 0; r < regels; r++) for (let i = 0; i < 24; i++) { const x = 40 + i * 34, y = 60 + r * 44; d.strokes.push({ color: "#173c39", width: 3, points: [{ x, y }, { x: x + 8, y: y + 20 }, { x: x + 16, y }, { x: x + 20, y: y + 18 }] }); }
  window.WorkplaceWriting.changed(); }, regels);
const tot = (p, f, a) => p.waitForFunction(f, a, { timeout: 9000 }).then(() => true, () => false);
const foto = (p, n) => FOTO ? p.screenshot({ path: `${FOTO}/${n}.png` }) : null;
const klaar = async (o, n) => { eis(!o.st.fouten.length, `${n}: paginafout ${o.st.fouten[0]}`); await o.ctx.close(); };

const DEEL = process.env.DEEL, doe = d => !DEEL || DEEL === d;
for (const breed of [390, 820, 1180]) if (doe(String(breed))) { const o = await open(breed); const { p, st } = o;
  await p.click("#vel-tab"); eis(await p.isVisible("#vel-klaar") && await p.isVisible("#drawing") && !await p.isVisible("#folder-buttons") && !await p.isVisible("#documents"), `${breed}: alleen het blad`);
  eis(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${breed}: niet opzij scrollen`);
  await p.click("#vel-klaar"); eis(/leeg/.test(await p.textContent("#vel-status")), `${breed}: leeg blad`);
  await teken(p, breed === 820 ? 60 : 8); await foto(p, `blad-${breed}`);
  const oud = await p.evaluate(() => window.WorkplaceWriting.velOpen().id);
  await p.click("#vel-klaar"); eis(await p.evaluate(oud => { const v = window.WorkplaceWriting.velOpen(); return v.id !== oud && v.streken === 0; }, oud), `${breed}: meteen nieuw leeg blad`);
  eis(await tot(p, id => window.WorkplaceWriting.velInfo(id)?.stand === "klaar", oud), `${breed}: verwerkt (${await p.textContent("#vel-status")})`);
  const beelden = st.ai.filter(a => a.beeld);
  if (breed === 820) { eis(beelden.length >= 3 && beelden.every(b => b.w <= 1600 && b.h <= 1600 && b.w >= 1300), `lang blad in stroken op leesgrootte ${JSON.stringify(beelden.map(b => [b.w, b.h]))}`); eis(/vervolg/.test(beelden[1].prompt), "strook kent de vorige regels"); }
  eis(st.taken.length === 2 && st.taken[0].deadline === morgen && st.taken[0].begin_tijd === "10:00" && st.taken[0].prioriteit === "belangrijk", `${breed}: taak met datum en tijd`);
  eis(st.taken[1]?.deadline === null && st.taken[1]?.begin_tijd === null && st.taken[1]?.prioriteit === "urgent", `${breed}: onzindatum valt weg`);
  eis(await p.textContent('#toast button') === 'Bekijk', `${breed}: melding met Bekijk`); await p.click('[data-tab="dumpnotes"]'); eis(/Notities LWS/.test(await p.textContent("#dumpnotes-lijst li:first-child")) && /2 taken/.test(await p.textContent("#dumpnotes-lijst li:first-child")), `${breed}: bovenaan bij Notities`);
  await foto(p, `lijst-${breed}`); await p.click("#dumpnotes-lijst li:first-child button"); const t = await p.inputValue("#dumpnote-tekst"); eis(/SAMENVATTING\n- Sonde 3/.test(t) && /UITGESCHREVEN\nNotities LWS/.test(t), `${breed}: samenvatting en tekst`); await foto(p, `notitie-${breed}`);
  await p.click(".vel-taken p:nth-child(2) button"); await p.waitForTimeout(300); eis(st.wis.length === 1 && st.taken.length === 1, `${breed}: taak weghalen`);
  eis((await p.evaluate(id => window.WorkplaceWriting.documentSnapshot(id), oud)).includes('"strokes":[{'), `${breed}: handschrift blijft`); await klaar(o, breed); }

if (doe("storing")) { const o = await open(820); const { p, st } = o; await p.click("#vel-tab"); await teken(p, 3); const id = await p.evaluate(() => window.WorkplaceWriting.velOpen().id);
  st.faalAI = 1; await p.click("#vel-klaar"); await tot(p, () => /lukte nog niet/.test(document.getElementById("vel-status").textContent)); eis((await p.evaluate(id => window.WorkplaceWriting.velInfo(id).stand, id)) === "wacht", "AI stuk: wacht, niets weg");
  await p.waitForTimeout(1500); await p.reload(); await p.waitForFunction(() => window.WorkplaceWriting?.velOpen); await p.waitForTimeout(500); eis((await p.evaluate(id => window.WorkplaceWriting.velInfo(id)?.stand, id)) === "wacht", "na herladen nog in de wacht");
  st.faalTaak = 1; await p.evaluate(id => window.WorkplaceVel.opnieuw(id), id); eis(await tot(p, id => window.WorkplaceWriting.velInfo(id).stand === "taken", id), "gelezen, taken wachten"); await p.waitForTimeout(400);
  const gelezen = st.ai.length; await p.evaluate(id => window.WorkplaceVel.opnieuw(id), id); eis(await tot(p, id => window.WorkplaceWriting.velInfo(id).stand === "klaar", id) && st.taken.length === 2 && st.ai.length === gelezen, "taken alsnog, zonder dubbel en zonder opnieuw lezen"); await klaar(o, "storing"); }

if (doe("rommel")) { const o = await open(820); const { p, st } = o; st.rommel = true; await p.click("#vel-tab"); await teken(p, 3); const id = await p.evaluate(() => window.WorkplaceWriting.velOpen().id); await p.click("#vel-klaar"); eis(await tot(p, id => window.WorkplaceWriting.velInfo(id)?.stand === "klaar", id) && !st.taken.length && /sonde 3/.test(await p.evaluate(id => window.WorkplaceWriting.velInfo(id).tekst, id)), "onzin van AI: tekst wel, geen taken"); await klaar(o, "rommel"); }

if (doe("toestemming")) { const o = await open(820, { mag: false }); const { p, st } = o; await p.click("#vel-tab"); await teken(p, 3); await p.click("#vel-klaar"); eis(await p.isVisible("#vel-mag") && !st.ai.length && await p.evaluate(() => window.WorkplaceWriting.velOpen().streken > 0), "zonder toestemming niets naar AI"); await p.check("#vel-mag"); await p.click("#vel-klaar"); await p.waitForTimeout(1500); eis(st.taken.length === 2, "na toestemming wel"); await klaar(o, "toestemming"); }

if (doe("stil")) { const o = await open(820); const { p, st } = o; await p.click("#vel-tab"); await teken(p, 3); await p.evaluate(() => { window.WorkplaceVel.kijkStil(); }); await p.waitForTimeout(300); eis(!st.ai.length, "niet meteen vanzelf");
  await p.evaluate(() => { const n = Date.now; Date.now = () => n() + 16 * 60000; window.__n = n; document.dispatchEvent(new Event("visibilitychange")); window.WorkplaceVel.kijkStil(); }); await p.waitForTimeout(400); eis(!st.ai.length && /Schrijf gewoon verder/.test(await p.textContent("#vel-status")), "#74 net terug: eerst 2 minuten de tijd");
  await p.evaluate(() => { Date.now = () => window.__n() + 19 * 60000; window.WorkplaceVel.kijkStil(); }); await p.waitForTimeout(1500); eis(st.taken.length === 2, "na kwartier stil vanzelf klaar");
  await p.click('[data-tab="writing"]'); eis(await p.isVisible("#folder-buttons") && await p.isVisible("#documents"), "Werkmap werkt nog"); await p.click('[data-folder-key="lws"]'); eis(await p.isVisible("#measurement-editor"), "meetlijst LWS opent"); await klaar(o, "stil"); }

if (doe("open")) { const o = await open(820); const { p, st } = o; const W = f => p.evaluate(f); // #71
  await p.click("#vel-tab"); await teken(p, 3); const id = await W(() => window.WorkplaceWriting.velOpen().id); st.faalAI = 1; await p.click("#vel-klaar"); await tot(p, () => /lukte nog niet/.test(document.getElementById("vel-status").textContent));
  await p.evaluate(id => window.WorkplaceWriting.openNotitie(id), id); await p.click("#dumpnote-tekst"); await p.keyboard.type("Zelf erbij"); await p.evaluate(id => window.WorkplaceVel.opnieuw(id), id); await tot(p, id => window.WorkplaceWriting.velInfo(id).stand === "klaar", id);
  let v = await p.inputValue("#dumpnote-tekst"); eis(/^Zelf erbij/.test(v) && /SAMENVATTING/.test(v), "#71 open vak krijgt de samenvatting erbij"); eis(await p.locator(".vel-taken p").count() === 2, "#71 taken staan er meteen bij");
  await p.keyboard.type("!"); await p.click(".dumpnote-klaar"); const t = await p.evaluate(id => window.WorkplaceWriting.velInfo(id).tekst, id); eis(/^Zelf erbij!/.test(t) && /SAMENVATTING/.test(t) && /UITGESCHREVEN/.test(t), "#71 Klaar wist niets " + t.slice(0, 40));
  await p.evaluate(id => window.WorkplaceWriting.openNotitie(id), id); await p.locator(".vel-taken p button").first().click(); await p.waitForTimeout(400); eis(st.taken.length === 1, "taak weggehaald");
  await p.locator(".vel-taken > button").click(); await p.waitForTimeout(200); await tot(p, id => window.WorkplaceWriting.velInfo(id).stand === "klaar", id); const t2 = await p.evaluate(id => window.WorkplaceWriting.velInfo(id), id);
  eis((t2.tekst.match(/SAMENVATTING/g) || []).length === 1 && /^Zelf erbij!/.test(t2.tekst), "opnieuw lezen vervangt de oude samenvatting"); eis(st.taken.length === 1 && t2.taken.length === 1, "opnieuw lezen: geen dubbele, weggehaalde taak blijft weg " + st.taken.length); await klaar(o, "open"); }

if (doe("twee")) { const a = await open(820), b = await open(820); // #72 en #73
  await a.p.click("#vel-tab"); await teken(a.p, 3); const id = await a.p.evaluate(() => window.WorkplaceWriting.velOpen().id); await a.p.evaluate(() => { window.WorkplaceVel.kijkStil(); });
  const rij = async (van, i) => van.p.evaluate(i => { const d = window.WorkplaceWriting.syncDocs().find(d => d.id === i); return { id: d.id, kind: d.kind, title: d.title, folder_title: d.folder_title, data: JSON.parse(d.json), deleted: false }; }, i);
  const r1 = await rij(a, id); await b.p.click("#vel-tab"); const eigen = await b.p.evaluate(() => window.WorkplaceWriting.velOpen().id); await teken(b.p, 1); await b.p.evaluate(r => window.WorkplaceWriting.applyRemote([r]), r1);
  eis(await b.p.evaluate(() => window.WorkplaceWriting.velOpen().id) === eigen, "#73 eerst het zichtbare blad");
  const later = o => o.p.evaluate(() => { window.WorkplaceVel.kijkStil(); const n = Date.now; Date.now = () => n() + 20 * 60000; window.WorkplaceVel.kijkStil(); });
  await later(b); await b.p.waitForTimeout(1500); eis(await b.p.evaluate(i => window.WorkplaceWriting.velInfo(i).stand, id) === "open", "#72 ander apparaat rondt jouw blad niet vanzelf af"); eis(await b.p.evaluate(i => window.WorkplaceWriting.velInfo(i).stand, eigen) === "klaar", "#73 eigen blad wel");
  eis(await b.p.evaluate(() => window.WorkplaceWriting.velOpen().streken) === 0, "#73 daarna een leeg blad, niet dat van het andere apparaat");
  // Toch allebei hetzelfde blad met de hand afronden: dezelfde nummers, dus geen dubbele taken.
  b.st.taken.length = 0; await b.p.evaluate(i => { window.WorkplaceWriting.openDocument(i); document.body.classList.add("vel-modus"); window.WorkplaceVel.klaar(); }, id); await tot(b.p, i => window.WorkplaceWriting.velInfo(i)?.stand === "klaar", id);
  await a.p.click("#vel-klaar"); await tot(a.p, i => window.WorkplaceWriting.velInfo(i)?.stand === "klaar", id);
  eis(a.st.taken.length === 2 && a.st.taken.map(t => t.id).join() === b.st.taken.map(t => t.id).join(), "#72 zelfde taaknummers op twee apparaten " + a.st.taken.length + "/" + b.st.taken.length); await klaar(a, "twee a"); await klaar(b, "twee b"); }

if (doe("botsing")) { const o = await open(820); const { p, st } = o; await p.click("#vel-tab"); await teken(p, 3); const id = await p.evaluate(() => window.WorkplaceWriting.velOpen().id);
  const nr = n => p.evaluate(async t => { const h = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t))).slice(0, 16); h[6] = (h[6] & 15) | 64; h[8] = (h[8] & 63) | 128; const x = Array.from(h, b => b.toString(16).padStart(2, "0")).join(""); return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`; }, `${id}:${n}`);
  st.taken.push({ id: await nr(1), titel: "Sonde 3 nog ijken" }, { id: await nr(2), titel: "Pomp smeren" }); await p.click("#vel-klaar"); await tot(p, i => window.WorkplaceWriting.velInfo(i)?.stand === "klaar", id);
  eis(st.taken.length === 3 && st.taken.some(t => t.titel === "Kinney bellen") && st.taken.filter(t => /onde 3/.test(t.titel)).length === 1, "andere taak op hetzelfde nummer valt niet weg " + st.taken.map(t => t.titel)); await klaar(o, "botsing"); }

// v96: zoeken in Notities
const vul = (p, veel = 0) => p.evaluate(veel => { const W = window.WorkplaceWriting, dag = 864e5, nu = Date.now();
  const rij = (id, title, text, gemaakt, meer = {}) => ({ id, kind: "page", title, folder_title: "📥 Uit de Dump", deleted: false, data: { id, kind: "page", title, text, strokes: [], pages: 1, view: { x: 0, y: 0, scale: 1 }, ...(gemaakt ? { gemaakt } : {}), ...meer } });
  const rijen = [rij("n1", "Oude notitie", "Nieuwe pomp geplaatst bij LWS <img src=x onerror=window.stuk=1>", nu - 400 * dag), rij("n2", "Ronde", "x ".repeat(400) + "sonde geeft 7,2 mg", nu - 60 * dag),
    rij("n3", "Lab", "Kopje", nu - 1000, { transcript: "Monstemame bij café Zoutkeetsgracht" }), rij("n4", "Zonder datum", "", 0, { textBlocks: [{ x: 1, y: 1, text: "Uit WerkHub: klep" }] })];
  for (let i = 0; i < veel; i++) rijen.push(rij("v" + i, "Vulling " + i, ("tekst over waterstand en leidingen " + i + " ").repeat(60), nu - i * 36e5));
  return JSON.stringify(W.applyRemote(rijen)); }, veel);
const zoekt = async (p, v) => { await p.fill("#notitie-zoek", v); await p.waitForTimeout(220); return p.$$eval("#dumpnotes-lijst .dumpnote b", l => l.map(x => x.textContent)); };
for (const b of [320, 390, 820]) if (doe("zoek" + b)) { const o = await open(b); const { p } = o; await vul(p); await p.click('[data-tab="dumpnotes"]'); await p.waitForTimeout(200);
  const alle = await p.$$eval("#dumpnotes-lijst .dumpnote b", l => l.map(x => x.textContent)); eis(alle.length === 4 && alle.at(-1) === "Oude notitie" && alle[0] === "Zonder datum", "nieuwste eerst " + alle);
  eis((await zoekt(p, "LWS pomp")).join() === "Oude notitie", "woorden in andere volgorde"); eis((await p.$$eval("#dumpnotes-lijst mark", l => l.map(m => m.textContent))).sort().join() === "LWS,pomp", "treffers gekleurd"); eis(!await p.evaluate(() => window.stuk), "notitietekst nooit als code"); await foto(p, "zoek" + b);
  eis((await zoekt(p, "7,2")).join() === "Ronde" && (await zoekt(p, "7.2")).join() === "Ronde", "getal met komma of punt"); eis((await p.textContent("#dumpnotes-lijst")).includes("sonde geeft"), "stukje rond de treffer"); eis(!(await zoekt(p, "7,3")).length, "ander getal niet");
  eis((await zoekt(p, "monstername")).join() === "Lab" && (await p.textContent("#dumpnotes-lijst")).includes("Lijkt erop"), "leesfout in handschrift"); await foto(p, "zoekbijna" + b); eis((await zoekt(p, "CAFE")).join() === "Lab", "accent en hoofdletter"); eis((await zoekt(p, "klep")).join() === "Zonder datum", "tekst uit WerkHub");
  eis(!(await zoekt(p, "pomp zwembad")).length && (await p.textContent("#dumpnotes-lijst")).includes("Niets gevonden"), "alle woorden nodig"); eis((await zoekt(p, "...")).length === 4, "alleen leestekens toont alles");
  await zoekt(p, ""); await p.click('[data-periode="maand"]'); await p.waitForTimeout(150); eis((await p.$$("#dumpnotes-lijst .dumpnote")).length === 2, "deze maand"); await zoekt(p, "pomp"); eis((await p.textContent("#dumpnotes-lijst")).includes("Tik op Alles"), "uitleg bij periode"); await p.click('[data-periode="alles"]'); await p.waitForTimeout(150);
  await p.click("#dumpnotes-lijst button.dumpnote"); await p.waitForSelector("#dumpnote-tekst"); eis(!await p.evaluate(() => document.activeElement?.id === "dumpnote-tekst"), "openen uit zoeken: geen toetsenbord"); await p.fill("#dumpnote-tekst", "Aangepast en kabel erbij"); eis((await zoekt(p, "kabel")).join() === "Oude notitie", "typen en daarna zoeken bewaart");
  await p.click("#dumpnotes-nieuw"); await p.waitForTimeout(150); eis(await p.inputValue("#notitie-zoek") === "" && await p.isVisible("#dumpnote-tekst"), "nieuwe notitie wist zoeken"); await p.click(".dumpnote-klaar"); await p.waitForTimeout(100); eis((await p.textContent("#dumpnotes-lijst li:nth-child(2)")).includes("Vandaag"), "nieuwe notitie met datum, onder die zonder datum");
  eis(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "past op " + b); await klaar(o, "zoek" + b); }
if (doe("zoekgetal")) { const o = await open(390); const { p } = o; await vul(p); await p.click('[data-tab="dumpnotes"]');
  const r = await p.evaluate(() => { const z = (t, v) => !!window.WorkplaceZoek.zoek([t], v); return [z("sonde 17,2", "7,2"), z("sonde 7,25", "7,2"), z("pomp 13", "pomp 3"), z("pomp 3,5", "3"), z("pomp 31", "3"), z("waarde 0.7", "7"), z("sonde 7,2.", "7.2"), z("(7,2)", "7,2"), z("pomp 3, klep", "pomp 3"), z("P13 lekt", "13"), z("op 30.12.2026", "2026"), z("op 30-12-2026", "30-12"), z("17,2 en 7,2", "7,2")]; });
  eis(r.join() === "false,false,false,false,false,false,true,true,true,true,true,true,true", "#94 getallen precies " + r);
  await p.fill("#notitie-zoek", "pomp"); await p.click("#dumpnotes-nieuw"); await p.waitForTimeout(300); eis(await p.isVisible("#dumpnote-tekst"), "#95 nieuwe notitie blijft open"); await p.click(".dumpnote-klaar"); await p.waitForTimeout(100);
  await p.evaluate(() => { const v = document.getElementById("notitie-zoek"); v.value = "pomp"; v.dispatchEvent(new Event("input")); document.querySelector("#dumpnotes-lijst button.dumpnote").click(); }); await p.waitForTimeout(300); eis(await p.isVisible("#dumpnote-tekst"), "#95 geopende notitie blijft open"); await klaar(o, "zoekgetal"); }
if (doe("zoekveel")) { const o = await open(820); const { p } = o; await vul(p, 500); await p.click('[data-tab="dumpnotes"]'); await p.waitForTimeout(300); const ms = []; await p.evaluate(() => { document.getElementById("notitie-zoek").value = ""; }); for (const v of ["pomp", "monstername", "leidnigen waterstand"]) ms.push(await p.evaluate(v => { document.getElementById("notitie-zoek").value = v; const t = performance.now(); window.WorkplaceWriting.zoekNotities(); return Math.round(performance.now() - t); }, v)); console.log("500 notities, ms per zoekopdracht:", ms.join(", ")); eis(Math.max(...ms) < 600, "snel genoeg"); await klaar(o, "zoekveel"); }
console.log(`${DEEL || "alles"}: ${goed} goed, ${fout} fout`); await browser.close(); server.close(); process.exit(fout ? 1 : 0);
