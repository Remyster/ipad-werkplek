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
  await p.evaluate(() => { const n = Date.now; Date.now = () => n() + 16 * 60000; window.WorkplaceVel.kijkStil(); }); await p.waitForTimeout(1500); eis(st.taken.length === 2, "na kwartier stil vanzelf klaar");
  await p.click('[data-tab="writing"]'); eis(await p.isVisible("#folder-buttons") && await p.isVisible("#documents"), "Werkmap werkt nog"); await p.click('[data-folder-key="lws"]'); eis(await p.isVisible("#measurement-editor"), "meetlijst LWS opent"); await klaar(o, "stil"); }
console.log(`${DEEL || "alles"}: ${goed} goed, ${fout} fout`); await browser.close(); server.close(); process.exit(fout ? 1 : 0);
