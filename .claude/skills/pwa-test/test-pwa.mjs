#!/usr/bin/env node
// Vaste test voor Remy's web-apps. Zie SKILL.md.
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { basename, dirname, resolve } from "node:path";
import { readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const arg = (n, d) => { const a = process.argv.find(x => x.startsWith(`--${n}=`)); return a ? a.slice(n.length + 3) : d; };
const alle = n => process.argv.filter(x => x.startsWith(`--${n}=`)).map(x => x.slice(n.length + 3));
const repo = process.cwd(), naam = basename(repo), POORT = 8837;
const pagina = arg("pagina", "index.html");
const breedtes = arg("breed", "390,820,1280").split(",").map(Number);
const wacht = Number(arg("wacht", 1500));
const kliks = alle("klik"), foto = process.argv.includes("--foto");
const nepdata = Object.fromEntries(alle("data").map(d => { const [t, p] = d.split(":"); return [t, readFileSync(p, "utf8")]; }));

async function serverDraait() { try { await fetch(`http://localhost:${POORT}/`); return true; } catch { return false; } }
if (!(await serverDraait())) {
  spawn("python3", ["-m", "http.server", String(POORT)], { cwd: dirname(repo), detached: true, stdio: "ignore" }).unref();
  for (let i = 0; i < 20 && !(await serverDraait()); i++) await new Promise(r => setTimeout(r, 250));
}

const jwt = "e30." + Buffer.from(JSON.stringify({ sub: "test-gebruiker", exp: 4102444800 })).toString("base64url") + ".x";
const browser = await chromium.launch();
let problemen = 0;
for (const breed of breedtes) {
  const ctx = await browser.newContext({ viewport: { width: breed, height: breed < 600 ? 844 : 1000 } });
  const p = await ctx.newPage();
  const fouten = [];
  p.on("pageerror", e => fouten.push("paginafout: " + e.message));
  p.on("console", m => { if (m.type() === "error" && !/Failed to load resource/.test(m.text())) fouten.push("console: " + m.text()); });
  await p.route(/^https:\/\//, r => {
    const u = new URL(r.request().url());
    const tabel = (u.pathname.match(/\/rest\/v1\/([^/?]+)/) || [])[1];
    r.fulfill({ status: 200, contentType: "application/json", body: (tabel && nepdata[tabel]) || "[]" });
  });
  await p.addInitScript(([jwt]) => {
    try {
      const tot = Date.now() + 3600e3, user = { id: "test-gebruiker", email: "test@voorbeeld.nl" };
      localStorage.setItem("hub_sessie_v1", JSON.stringify({ B: { access_token: jwt, refresh_token: "r", verloopt: tot, user } }));
      localStorage.setItem("werkhub_auth", JSON.stringify({ access_token: jwt, refresh_token: "r", expires_at: Math.floor(tot / 1000), user }));
      sessionStorage.setItem("remy-ipad-workplace-unlocked", "1");
      localStorage.setItem("remy-ipad-slot-v2", JSON.stringify({ salt: "aa", hash: "bb", iter: 1, at: 1 }));
    } catch (e) { /* */ }
  }, [jwt]);
  await p.goto(`http://localhost:${POORT}/${naam}/${pagina}`);
  await p.waitForTimeout(wacht);
  for (const k of kliks) { try { await p.click(k, { timeout: 3000 }); await p.waitForTimeout(500); } catch (e) { fouten.push(`klik ${k} lukte niet`); } }
  const scroll = await p.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  if (scroll > 1) fouten.push(`horizontaal scrollen: ${scroll}px te breed`);
  if (foto) {
    const map = resolve(process.env.CLAUDE_SCRATCHPAD || tmpdir(), "pwa-test"); mkdirSync(map, { recursive: true });
    const f = `${map}/${naam}-${breed}.png`; await p.screenshot({ path: f, fullPage: true }); console.log("📸", f);
  }
  console.log(`${breed}px: ${fouten.length ? "❌\n  " + fouten.join("\n  ") : "✓ geen fouten"}`);
  problemen += fouten.length;
  await ctx.close();
}
await browser.close();
console.log(problemen ? `\n${problemen} probleem/problemen. Niet getest: echte database, echte login, echt toestel.` : "\nAlles goed. Niet getest: echte database, echte login, echt toestel.");
process.exit(problemen ? 1 : 0);
