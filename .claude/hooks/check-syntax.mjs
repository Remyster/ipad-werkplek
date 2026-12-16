#!/usr/bin/env node
// Hook (PostToolUse op Edit/Write): checkt na elke wijziging of de code nog te lezen is.
// .js/.mjs → node --check. .html → elk inline <script> los gecheckt, plus elk JSON-LD-blok
// door JSON.parse. Gaat er iets mis, dan exit 2: Claude krijgt de fout te zien en moet hem fixen.
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, extname } from "node:path";

let invoer = {};
try { invoer = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch { process.exit(0); }
const pad = invoer.tool_input?.file_path || invoer.tool_input?.path;
if (!pad) process.exit(0);
const ext = extname(pad).toLowerCase();
if (![".js", ".mjs", ".html", ".htm"].includes(ext)) process.exit(0);

const fouten = [];
const check = (code, naam, module) => {
  const map = mkdtempSync(join(tmpdir(), "chk-"));
  const f = join(map, module ? "b.mjs" : "b.js");
  try { writeFileSync(f, code); execFileSync(process.execPath, ["--check", f], { stdio: "pipe" }); }
  catch (e) { fouten.push(`${naam}: ${String(e.stderr || e.message).replace(f, naam).split("\n").slice(0, 6).join("\n")}`); }
  finally { rmSync(map, { recursive: true, force: true }); }
};

let tekst;
try { tekst = readFileSync(pad, "utf8"); } catch { process.exit(0); }

if (ext === ".js" || ext === ".mjs") {
  check(tekst, pad, ext === ".mjs" || /^\s*(import|export)\s/m.test(tekst));
} else {
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m, n = 0;
  while ((m = re.exec(tekst))) {
    n++;
    const attrs = m[1], code = m[2];
    const regel = tekst.slice(0, m.index).split("\n").length;
    if (/\bsrc\s*=/.test(attrs) || !code.trim()) continue;
    const type = (attrs.match(/\btype\s*=\s*["']?([^"'\s>]+)/i) || [])[1]?.toLowerCase();
    if (type === "application/ld+json") {
      try { JSON.parse(code); } catch (e) { fouten.push(`JSON-LD op regel ${regel}: ${e.message}`); }
    } else if (!type || /javascript|module/.test(type)) {
      check(code, `${pad} script-blok ${n} (regel ${regel})`, type === "module");
    }
  }
}

if (fouten.length) {
  process.stderr.write(`⚠ Syntaxfout na deze wijziging, eerst oplossen:\n${fouten.join("\n\n")}\n`);
  process.exit(2);
}
